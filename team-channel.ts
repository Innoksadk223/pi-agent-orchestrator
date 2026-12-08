/**
 * 团队共享聊天板（群聊）的纯数据层：一条所有成员与 Leader 共用的帖子流。
 *
 * 取代原先「只有收件人看得到的私信队列」(v3 快照的 `memberMessages`)：帖子带 seq、
 * 提及与作者，读取方自己决定看哪一段，注入时按引用块渲染（见 quotedChannelText）。
 *
 * 纯模块：除 channel-protocol / note-guard 外不 import 任何东西，也不碰 runtime ——
 * runtime 会 import 它，反向依赖会成环。appendChannelPost 在写入侧即执行 guardNote
 * 并截断到 MAX_POST_CHARS，落盘的是清洗后的安全正文，读取/渲染侧不再重复洗文本。
 */
import { MAX_POST_TEXT_CHARS, MAX_READ_POSTS as PROTOCOL_MAX_READ_POSTS } from "./channel-protocol.ts";
import { guardNote } from "./note-guard.ts";

/** 一条帖子所属回合的用量：由 runtime 在回合收束时回填，聊天板只负责携带。 */
export interface ChannelUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface ChannelPost {
	/** 全团队单调递增，跨裁剪仍继续加：读取方靠它判断「上次读到哪」。 */
	seq: number;
	/** `p<seq>`，同一团队内稳定可引用。 */
	id: string;
	from: string;
	text: string;
	mentions: string[];
	at: string;
	kind: "post" | "answer";
	turn?: string;
	usage?: ChannelUsage;
}

/** appendChannelPost / migrateLegacyMessages 只要求 team 上有 channel 这一处。 */
export interface ChannelTeamView {
	channel?: ChannelPost[];
}

export interface ChannelPostInput {
	from: string;
	text: string;
	mentions: readonly string[];
	at: string;
	kind?: "post" | "answer";
	turn?: string;
	usage?: ChannelUsage;
}

/** v3 旧快照 `memberMessages` 迁移需要的那几个字段。 */
export interface LegacyMessage {
	text: string;
	createdAt?: string;
	to?: string;
	fromPeer?: string;
	fromId?: string;
	kind?: string;
}

export interface LegacyMessageTeamView extends ChannelTeamView {
	memberMessages?: LegacyMessage[];
	members?: Record<string, unknown>;
}

/** 单条正文上限：与 channel-protocol.ts 同源，避免 schema 与裁剪上限漂移。 */
export const MAX_POST_CHARS = MAX_POST_TEXT_CHARS;
/** 聊天板保留的帖子数：按 seq 丢弃最老的，够回溯一次任务的全部往来。 */
export const MAX_CHANNEL_POSTS = 240;
/** 一次派发最多注入多少条未读帖子：再多就把提示词吃满。 */
export const MAX_CHANNEL_INJECT_POSTS = 12;
/** 读取接口一次最多返回多少条（与 channel-protocol.ts 同源）。 */
export const MAX_READ_POSTS = PROTOCOL_MAX_READ_POSTS;
export const CHANNEL_LEADER = "leader";
export const CHANNEL_ALL = "all";

const UNKNOWN_AUTHOR = "unknown";
const MENTION_HEAD = "@";
/** token 首字符不收分隔符：避免 `@-foo`、`@.bar` 这类写法被当成提及。 */
const MENTION_TOKEN = "[a-zA-Z0-9][a-zA-Z0-9._-]*";
const ALNUM = /[a-zA-Z0-9]/;

/**
 * 从正文里挑出真正指向队内成员的提及。
 *
 * 只认合法 id：roster 里的成员（区分大小写）、恒有效的 leader、以及 allowAll 时的 all。
 * 邮箱写法（a@b.com）里那个 @ 属于地址而不是提及，按「前一个字符是字母数字就跳过」排除；
 * `@a@b` 里的第二个 @ 前面是字母，同样被跳过，所以地址不会被拆出半截 id。
 * token 紧跟英文句点/连接符（如 `@coder-a.`）时，若整段不在名册则裁掉尾部 `.`/`-`/`_` 再匹配。
 */
export function parseMentions(text: string, roster: readonly string[], allowAll: boolean): string[] {
	const allowed = new Set(roster);
	const token = new RegExp(`^${MENTION_TOKEN}`);
	const isValid = (candidate: string): boolean =>
		candidate === CHANNEL_LEADER || (candidate === CHANNEL_ALL ? allowAll : allowed.has(candidate));
	const picked: string[] = [];
	const seen = new Set<string>();
	for (let at = text.indexOf(MENTION_HEAD); at >= 0; at = text.indexOf(MENTION_HEAD, at + 1)) {
		const before = at > 0 ? text[at - 1] : "";
		if (before && ALNUM.test(before)) continue;
		const match = token.exec(text.slice(at + 1));
		if (!match) continue;
		let id = match[0];
		if (!isValid(id)) {
			const trimmed = id.replace(/[._-]+$/u, "");
			if (!trimmed || !isValid(trimmed)) continue;
			id = trimmed;
		}
		if (seen.has(id)) continue;
		seen.add(id);
		picked.push(id);
	}
	return picked;
}

/** 提及去重但保留原始写法：合法性由调用方（parseMentions）决定，这里不改内容。 */
function dedupeMentions(mentions: readonly string[]): string[] {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const id of mentions) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		kept.push(id);
	}
	return kept;
}

/**
 * 往聊天板追加一条帖子，返回新建的那条（空正文返回 undefined，不发空帖）。
 *
 * 正文先 trim，再走 note-guard 折断伪造的 harness 注记，最后截到 MAX_POST_CHARS：
 * 帖子会被注入所有人的提示词，外来正文只有经过这一步才允许落在 channel 里。
 * seq 由既有帖子的末位推导，裁剪只丢头部，所以 seq 始终单调。
 */
export function appendChannelPost(team: ChannelTeamView, input: ChannelPostInput): ChannelPost | undefined {
	const text = guardNote(input.text.trim()).slice(0, MAX_POST_CHARS);
	// guardNote 会剥掉不可见字符：只有零宽字符的正文到这里已经成空串，同样按空帖处理。
	if (!text) return undefined;
	const posts = (team.channel ??= []);
	const seq = (posts[posts.length - 1]?.seq ?? 0) + 1;
	const post: ChannelPost = {
		seq,
		id: `p${seq}`,
		from: input.from,
		text,
		mentions: dedupeMentions(input.mentions),
		at: input.at,
		kind: input.kind ?? "post",
		...(input.turn === undefined ? {} : { turn: input.turn }),
		...(input.usage === undefined ? {} : { usage: input.usage }),
	};
	posts.push(post);
	if (posts.length > MAX_CHANNEL_POSTS) posts.splice(0, posts.length - MAX_CHANNEL_POSTS);
	return post;
}

/**
 * 取 seq 之后的帖子，最多 limit 条。
 *
 * limit 先夹到 1..MAX_READ_POSTS，越界与 NaN 都按合法值处理：调用方的数字来自工具参数，
 * 不能让它把整块聊天板灌进提示词。条数溢出时给最新的那批（尾部），因为读的人要看的是
 * 「刚刚发生了什么」，久等的中间段没有行动价值。
 */
export function channelPostsSince(posts: readonly ChannelPost[], seq: number, limit: number): ChannelPost[] {
	const requested = Number.isFinite(limit) ? Math.floor(limit) : MAX_READ_POSTS;
	const size = Math.min(MAX_READ_POSTS, Math.max(1, requested));
	return posts.filter((post) => post.seq > seq).slice(-size);
}

/**
 * 纯致谢/回执的词表：去掉提及、标点与表情之后，整帖只剩这些词就是回礼帖。
 * 按词逐个剥（收到/谢谢你/辛苦了 都是可拼的组合），词表顺序不影响结果。
 */
const COURTESY_WORDS = [
	"谢谢你", "谢谢", "多谢", "感谢", "辛苦了", "辛苦", "收到", "明白", "了解", "知道",
	"好的", "好吧", "没问题", "可以", "是的", "对的", "行", "好", "嗯", "了", "的", "啊", "呀",
	"thankyou", "thanks", "thank", "okay", "okey", "ok", "thx", "ack", "gotit", "roger", "noted",
	"cool", "nice", "great", "perfect",
];

/**
 * 一条帖是不是纯回礼（致谢/回执）。是就不唤醒任何人：一句「收到，谢谢」叫醒对方、
 * 对方再回一句「不客气」，两个回合什么信息也没增加，只烧 token。帖子照旧落在板上，
 * 接收方下次显式派发时按游标补读，信息不会丢。
 * 判据从严：去干浮之后还剩别的字（带问题、带要求、带结论）就不是回礼帖。
 */
export function isCourtesyPost(text: string): boolean {
	const stripped = text
		.replace(new RegExp(`${MENTION_HEAD}${MENTION_TOKEN}`, "gu"), " ")
		.replace(/[\s\p{P}\p{S}]+/gu, "")
		.toLowerCase();
	if (stripped.length === 0) return true;
	if (stripped.length > 24) return false;
	let rest = stripped;
	for (let guard = 0; guard < 12 && rest.length > 0; guard++) {
		const word = COURTESY_WORDS.find((candidate) => rest.startsWith(candidate));
		if (!word) return false;
		rest = rest.slice(word.length);
	}
	return rest.length === 0;
}

/** 统一换行：帖子正文可能来自 CRLF 环境的文件片段，渲染时按逻辑行处理。 */
function normalizeNewlines(text: string): string {
	return text.replace(/\r\n?/gu, "\n");
}

/**
 * 渲染成提示词里的一行一帖：
 *
 *     #12 coder-b → @reviewer: 正文
 *
 * 提及段只在与正文之间留一个冒号，没有提及就没有箭头段；作者是自己时缀上（你），
 * 让读者一眼分清哪句是自己说的。多行正文的后续行缩进两格延续同一帖。
 * 刻意不加 ">"：引用块由注入处按需包（quotedChannelText）。
 */
export function renderChannelPosts(posts: readonly ChannelPost[], selfId?: string): string {
	return posts
		.map((post) => {
			const author = selfId && post.from === selfId ? `${post.from}（你）` : post.from;
			const targets = post.mentions.length === 0 ? "" : ` → ${post.mentions.map((id) => `@${id}`).join(" ")}`;
			const [head = "", ...rest] = normalizeNewlines(post.text).split("\n");
			const lines = [`#${post.seq} ${author}${targets}: ${head}`];
			for (const line of rest) lines.push(line.trim() === "" ? "" : `  ${line}`);
			return lines.join("\n");
		})
		.join("\n");
}

/** 聊天板正文按引用块注入：逐行加 "> "，空正文返回空串（调用处不要留孤立的引用标记）。 */
export function quotedChannelText(text: string): string {
	const body = normalizeNewlines(text);
	if (!body) return "";
	return body
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");
}

/**
 * 旧版私信队列 → 聊天板，迁移后删掉 team.memberMessages。
 *
 * 迁移只做一次：字段被 delete 掉，第二次进来直接返回，所以恢复旧快照不会把历史灌两遍。
 * 按 createdAt 排序（缺时间的按当前时间，稳定地排在后面），因为旧队列的顺序只保证
 * 入队先后，不保证时间；seq 由 appendChannelPost 接着已是 channel 的末位继续。
 * 旧消息都是对某人的回答，kind 固定 "answer"，收件人转成提及（发给 leader 不算提及）。
 */
export function migrateLegacyMessages(team: LegacyMessageTeamView): void {
	const legacy = team.memberMessages;
	if (!Array.isArray(legacy)) return;
	const now = new Date().toISOString();
	const ordered = legacy
		.map((message, index) => ({ message, index, at: message.createdAt ?? now }))
		.sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : left.index - right.index));
	for (const { message, at } of ordered) {
		const to = message.to;
		appendChannelPost(team, {
			from: message.fromPeer ?? message.fromId ?? UNKNOWN_AUTHOR,
			text: message.text,
			mentions: to && to !== CHANNEL_LEADER ? [to] : [],
			at,
			kind: "answer",
		});
	}
	delete team.memberMessages;
}
