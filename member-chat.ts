import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	CHANNEL_MARKER_ENV,
	CHANNEL_REQUEST_TIMEOUT_MS,
	CONSULT_TURN_NOTICE,
	CHANNEL_TOOL_NAME,
	CHANNEL_TOKEN_ENV,
	CHANNEL_TOKEN_HEADER,
	CHANNEL_URL_ENV,
	DEFAULT_READ_POSTS,
	MAX_POST_TEXT_CHARS,
	MAX_READ_POSTS,
	READONLY_MARKER,
} from "./channel-protocol.ts";

/**
 * 只读回合允许的工具：只能查看。其余工具（含 bash、edit、write、team_chat 与任何
 * 未知/自定义工具）按 fail-safe 拦截——只靠提示词禁止写入不算通过。
 */
const READONLY_TOOLS = new Set(["read", "grep", "find", "ls", "ffgrep", "fffind", "glob"]);

/**
 * 判定本轮是不是 harness 拼出的只读咨询回合。
 *
 * 只认提示词首行（跳过前导空行）：整行只有标记，或以「标记 + harness 说明」开头。
 * 任务材料、证据、reviewer fix_prompt、聊天板正文里引用这个标记——即使出现在某行
 * 行首、只要后面还跟着别的文字——都不足以翻转回合类型；用裸 includes 判定时，
 * 任何人引用一次标记就会把接收者的执行回合锁成只读。
 */
export function isReadOnlyTurn(prompt: string, marker: string): boolean {
	if (!marker) return false;
	const firstLine = prompt
		.split(/\r?\n/u)
		.find((line) => line.trim() !== "")
		?.trim();
	if (!firstLine) return false;
	return firstLine === marker || firstLine.startsWith(`${marker} ${CONSULT_TURN_NOTICE}`);
}

const ChannelParams = Type.Object(
	{
		action: StringEnum(["post", "read", "members"] as const),
		text: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_POST_TEXT_CHARS,
				description: "post: 发言正文；正文里的 @成员id 会唤醒对方（@all 只有 Leader 能用）。",
			}),
		),
		since: Type.Optional(
			Type.Integer({ minimum: 0, description: "read: 只取 seq 大于该值的帖子（上次读到的 seq）。" }),
		),
		limit: Type.Optional(
			Type.Integer({ minimum: 1, maximum: MAX_READ_POSTS, description: `read: 最多取几条，默认 ${DEFAULT_READ_POSTS}。` }),
		),
	},
	{ additionalProperties: false },
);

const TOOL_DESCRIPTION =
	"团队共享聊天板（群聊）：post 发言、read 读板、members 列成员。交活只写进 <report>，不在板上发交活帖；队友间的信息、口径、分歧直接 post 并 @成员id 自行对齐，不让 Leader 传话（@all 只给 Leader）；read 用 since 往后读，limit 默认 20。必发的三种：缺的信息在队友手里；改动牵动队友；须 Leader 拍板或请用户决定时才 @leader。已落盘的东西直接 read，不要问。只读回合直接答，不调本工具。";

/**
 * 成员侧共享聊天板入口。只在受控 child 中通过显式 `--extension` 加载（`--no-extensions`
 * 仍会加载显式路径），凭环境变量注入的本机地址与成员令牌工作；父进程没有提供通道时
 * （例如被当成普通扩展加载）本扩展不注册任何能力。
 */
export default function memberChat(pi: ExtensionAPI): void {
	const url = process.env[CHANNEL_URL_ENV];
	const token = process.env[CHANNEL_TOKEN_ENV];
	if (!url || !token) return;
	const marker = process.env[CHANNEL_MARKER_ENV] ?? READONLY_MARKER;
	// 只读咨询回合：只由 harness 拼的回合头决定（不是任何一处标记引用），随每个新回合重置。
	let readOnlyTurn = false;

	const post = async (payload: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
		const timeout = AbortSignal.timeout(CHANNEL_REQUEST_TIMEOUT_MS);
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", [CHANNEL_TOKEN_HEADER]: token },
			body: JSON.stringify(payload),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const body = (await response.json().catch(() => undefined)) as { error?: string; text?: string } | undefined;
		if (!response.ok) throw new Error(body?.error ?? `Channel request failed with HTTP ${response.status}.`);
		return typeof body?.text === "string" ? body.text : "已处理。";
	};

	pi.on("before_agent_start", (event) => {
		readOnlyTurn = "prompt" in event && isReadOnlyTurn(event.prompt, marker);
		// 成员身份块默认由 --append-system-prompt 注入，位置在 docs 与 project_context/skills 之间。
		// 把它移到最后的自定义分节，让 preamble→tools→rules→docs→AGENTS.md→skills 成为
		// 跨成员共享的缓存前缀，只有 Team/Member/Role 在尾部按成员分化。
		const options = event.systemPromptOptions;
		if (!options?.appendSystemPrompt) return;
		const identity = options.appendSystemPrompt;
		options.appendSystemPrompt = "";
		options.sections = { ...options.sections, member_identity: identity };
	});
	pi.on("agent_settled", () => {
		readOnlyTurn = false;
	});
	pi.on("tool_call", (event) => {
		if (!readOnlyTurn) return undefined;
		if (READONLY_TOOLS.has(event.toolName)) return undefined;
		return {
			block: true,
			reason: `本轮是只读回合（Leader 咨询）：${event.toolName} 不可用，只能查看文件后直接回答。`,
		};
	});

	pi.registerTool({
		name: CHANNEL_TOOL_NAME,
		label: "Team Chat",
		description: TOOL_DESCRIPTION,
		promptSnippet: "Post on the shared team channel",
		parameters: ChannelParams,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal) {
			const text = await post(
				{
					action: params.action,
					...(params.text === undefined ? {} : { text: params.text }),
					...(params.since === undefined ? {} : { since: params.since }),
					...(params.limit === undefined ? {} : { limit: params.limit }),
				},
				signal,
			);
			return {
				content: [{ type: "text" as const, text }],
				details: undefined,
			};
		},
	});
}
