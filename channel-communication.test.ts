import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { RpcClientLike, RpcStats } from "./compat.ts";
import { CHANNEL_EXTENSION_ENV, CHANNEL_TOKEN_HEADER } from "./channel-protocol.ts";
import type { CompatibilityPort, PlanInput, RuntimeContext, TeamState } from "./runtime.ts";
import { mergeWorkspaceWarning, STATE_ENTRY_TYPE, TeamRuntime } from "./runtime.ts";

const NOW = "2026-08-01T00:00:00.000Z";

const PLAN: PlanInput = {
	members: [
		{ id: "coder-a", kind: "coder", role: "实现 A", instructions: "实现 A 任务。" },
		{ id: "coder-b", kind: "coder", role: "实现 B", instructions: "实现 B 任务。" },
		{ id: "reviewer", kind: "reviewer", role: "只读评审", instructions: "只读评审。", tools: ["read"] },
	],
	reviewerId: "reviewer",
	tasks: [
		{ id: "task-a", memberId: "coder-a", objective: "实现 A。", ownedPaths: ["src/a"], acceptance: ["A 完成"] },
		{ id: "task-b", memberId: "coder-b", objective: "实现 B。", ownedPaths: ["src/b"], acceptance: ["B 完成"] },
	],
	acceptance: ["整体验收"],
};

function stats(assistantMessages = 0): RpcStats {
	return {
		assistantMessages,
		tokens: { input: assistantMessages * 10, output: assistantMessages * 5, cacheRead: 0, cacheWrite: 0 },
		cost: 0,
	};
}

function executionReport(taskId: string): string {
	return `Execution body.\n${JSON.stringify({ agent_team_report: { type: "execution", taskId, status: "SUBMITTED", summary: "execution summary", evidence: [], requests: [] } })}`;
}

class FakeClient implements RpcClientLike {
	promptCalls: string[] = [];
	steerCalls: string[] = [];
	listeners = new Set<(event: any) => void>();
	stateThinkingLevel = "medium";
	readonly memberId: string;
	readonly sessionId: string;
	readonly stateModel: string;
	readonly compatibility: FakeCompatibility;
	private outputs: string[];
	private turns = 0;
	private lastText: string | null = null;
	private idleBlocked = false;

	constructor(memberId: string, sessionId: string, stateModel: string, outputs: string[], compatibility: FakeCompatibility) {
		this.memberId = memberId;
		this.sessionId = sessionId;
		this.stateModel = stateModel;
		this.compatibility = compatibility;
		this.outputs = [...outputs];
	}

	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	onEvent(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async prompt(message: string, options?: { preflightResult?: (success: boolean) => void }): Promise<void> {
		this.promptCalls.push(message);
		options?.preflightResult?.(true);
		// 模拟成员在回合内写盘：越界检测必须发生在 workspaceBefore 之后。
		this.compatibility.duringPrompt?.(this.memberId, message);
		this.turns++;
		const text = this.outputs.length > 1 ? this.outputs.shift()! : (this.outputs[0] ?? "peer answer body");
		this.lastText = text;
		const slash = this.stateModel.indexOf("/");
		this.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text }],
				provider: this.stateModel.slice(0, slash),
				model: this.stateModel.slice(slash + 1),
				stopReason: "stop",
			},
		});
		if (!this.idleBlocked) this.emit({ type: "agent_settled" });
	}
	async waitForIdle(): Promise<void> {}
	async abort(): Promise<void> {
		this.emit({ type: "agent_settled" });
	}
	async steer(message: string): Promise<void> {
		this.steerCalls.push(message);
	}
	async setModel(): Promise<unknown> {
		return {};
	}
	async setThinkingLevel(): Promise<void> {}
	async getState(): Promise<{ sessionId: string; sessionName?: string; model?: string; thinkingLevel?: string }> {
		return { sessionId: this.sessionId, sessionName: `team:default/${this.sessionId}`, model: this.stateModel, thinkingLevel: this.stateThinkingLevel };
	}
	async setSessionName(): Promise<void> {}
	async getSessionStats(): Promise<RpcStats> {
		return stats(this.turns);
	}
	async getLastAssistantText(): Promise<string | null> {
		return this.turns > 0 ? this.lastText : null;
	}
	async compact(): Promise<any> {
		return { summary: "", firstKeptEntryId: "", tokensBefore: 0, estimatedTokensAfter: 0 };
	}
	async setAutoCompaction(): Promise<void> {}
	emit(event: any): void {
		for (const listener of this.listeners) listener(event);
	}
	/** 挂住本轮结算（成员保持 RUNNING），释放用 completeIdle()。 */
	blockUntilIdle(): void {
		this.idleBlocked = true;
	}
	completeIdle(): void {
		this.idleBlocked = false;
		this.emit({ type: "agent_settled" });
	}
}

class FakeCompatibility implements CompatibilityPort {
	clients = new Map<string, FakeClient>();
	membersSeen: any[] = [];
	outputsByMember: Record<string, string[]> = {};
	duringPrompt?: (memberId: string, prompt: string) => void;
	private blockOnCreate = new Set<string>();

	async featureCheck(): Promise<any> {
		return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
	}
	async ensureCompatible(): Promise<any> {
		return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
	}
	async doctor(): Promise<any> {
		return { ok: true, code: "DOCTOR_OK", message: "ok", doctorRequired: false };
	}
	async createMemberClient(member: any): Promise<any> {
		this.membersSeen.push(structuredClone({ ...member }));
		const client = new FakeClient(
			member.id,
			member.sessionId ?? `session-${member.id}`,
			`${member.model.provider}/${member.model.id}`,
			this.outputsByMember[member.id] ?? [],
			this,
		);
		if (this.blockOnCreate.delete(member.id)) client.blockUntilIdle();
		this.clients.set(member.id, client);
		return { client, cleanupPrompt: async () => undefined };
	}
	blockNext(memberId: string): void {
		this.blockOnCreate.add(memberId);
	}
	client(memberId: string): FakeClient {
		const client = this.clients.get(memberId);
		if (!client) throw new Error(`No client was created for ${memberId}.`);
		return client;
	}
}

// 成员侧互通扩展必须按绝对路径解析，runtime 才会签发令牌并启动本机入口。
function withPeerExtension<T>(run: () => Promise<T>): Promise<T> {
	const previous = process.env[CHANNEL_EXTENSION_ENV];
	process.env[CHANNEL_EXTENSION_ENV] = new URL("./member-chat.ts", import.meta.url).pathname;
	return run().finally(() => {
		if (previous === undefined) delete process.env[CHANNEL_EXTENSION_ENV];
		else process.env[CHANNEL_EXTENSION_ENV] = previous;
	});
}

function peerOf(compatibility: FakeCompatibility, memberId: string): { url: string; token: string } {
	const seen = compatibility.membersSeen.filter((member) => member.id === memberId).at(-1);
	if (!seen?.channel?.url) throw new Error(`No team channel was issued for ${memberId}.`);
	return seen.channel;
}

async function post(peer: { url: string; token: string }, payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
	const response = await fetch(peer.url, {
		method: "POST",
		headers: { "content-type": "application/json", [CHANNEL_TOKEN_HEADER]: peer.token },
		body: JSON.stringify(payload),
	});
	return { status: response.status, body: (await response.json()) as any };
}

async function waitFor(predicate: () => boolean, label = "condition"): Promise<void> {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for ${label}.`);
}

// 计划工作区写在 cwd 下（.pi/agent-team/...），测试结束统一删除。
let sharedCwd: string | undefined;
function isolatedCwd(): string {
	sharedCwd ??= mkdtempSync(join(tmpdir(), "pi-agent-team-peer-answer-"));
	return sharedCwd;
}
after(async () => {
	if (sharedCwd) await rm(sharedCwd, { recursive: true, force: true });
});

function context(): RuntimeContext & { snapshots: TeamState[] } {
	const snapshots: TeamState[] = [];
	return {
		cwd: isolatedCwd(),
		mode: "json",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		hasUI: false,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: (snapshot) => snapshots.push(structuredClone(snapshot)),
		snapshots,
	};
}

async function registered(): Promise<{
	runtime: TeamRuntime;
	compatibility: FakeCompatibility;
	ctx: RuntimeContext & { snapshots: TeamState[] };
}> {
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW);
	const ctx = context();
	execFileSync("git", ["init", "-q"], { cwd: ctx.cwd });
	await runtime.execute({ action: "set-auto", auto: true }, ctx);
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	return { runtime, compatibility, ctx };
}

function teamOf(runtime: TeamRuntime) {
	return runtime.getState().teams.default;
}

function channelOf(runtime: TeamRuntime) {
	return teamOf(runtime).channel ?? [];
}


// ---------------------------------------------------------------------------
// (1) 发帖：入板、seq 单调、回执写清唤醒了谁
// ---------------------------------------------------------------------------

test("a post lands on the shared board with a monotonic seq and a receipt naming who was woken", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			const first = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "构建日志贴在 #ci 里了" });
			assert.equal(first.status, 200);
			assert.deepEqual(first.body.data, { id: "p1", seq: 1, mentions: [] }, "没有 @ 就只入板");
			assert.match(first.body.text, /已发帖 #1/);
			assert.match(first.body.text, /没有提到任何人/);

			const second = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 帮忙看下 task-a 的边界" });
			assert.equal(second.body.data.seq, 2, "seq 在团队内单调");
			assert.deepEqual(second.body.data.mentions, ["coder-a"]);
			assert.deepEqual(channelOf(runtime).slice(0, 2).map((post) => post.seq), [1, 2], "前两条按发帖顺序入板");
			assert.equal(channelOf(runtime)[1].from, "coder-b");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (2) 提及唤醒：空闲 → 聊天回合 → answer 帖；运行中 → steer
// ---------------------------------------------------------------------------

test("an idle member named by a post runs a chat turn and its reply lands as an answer post", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "空输入的用例在 src/a/validate.test.ts"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 空输入的用例在哪？" });
			assert.equal(sent.status, 200);
			assert.match(sent.body.text, /coder-a: 空闲，已起一轮聊天回合/u, "空闲成员被拉进聊天回合");

			await waitFor(() => channelOf(runtime).length === 2, "answer post");
			const answer = channelOf(runtime)[1];
			assert.equal(answer.kind, "answer", "回合没发帖时，最后的回复自动入板");
			assert.equal(answer.from, "coder-a");
			assert.match(answer.text, /空输入的用例/u);
			assert.equal(answer.turn, "chat#1", "answer 帖记下它回答的是哪一条");
			// 聊天回合不产生报告、不改任务状态，也不写 output.md。
			assert.equal(teamOf(runtime).executionTasks["task-a"].status, "SUBMITTED", "聊天回合不改任务状态");
			assert.equal(teamOf(runtime).executionTasks["task-b"].status, "SUBMITTED");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("a running member receives the post through steer and the injected id is attributed", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			compatibility.blockNext("coder-a");
			await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-a"].status === "RUNNING", "coder-a running");

			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 顺手看一下边界条件" });
			assert.match(sent.body.text, /coder-a: 正在工作，帖已注入其当前回合/u);
			const steered = compatibility.client("coder-a").steerCalls.at(-1) ?? "";
			assert.match(steered, /团队聊天板上你没读过的帖子/u, "steer 注入的是引用块");
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, sent.body.data.seq, "steer 交到手上即算已读");
			compatibility.client("coder-a").completeIdle();
			await waitFor(() => teamOf(runtime).members["coder-a"].status !== "RUNNING", "coder-a settled");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("a chat-turn answer is steered back to the asker while the asker is still working", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "空输入的用例在 src/a/validate.test.ts"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			compatibility.blockNext("coder-b");
			await runtime.execute({ action: "run", taskId: "task-b", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-b"].status === "RUNNING", "coder-b running");

			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 空输入的用例在哪？" });
			assert.match(sent.body.text, /coder-a: 空闲，已起一轮聊天回合/u);
			await waitFor(() => channelOf(runtime).length === 2, "answer post");
			assert.equal(channelOf(runtime)[1].kind, "answer");

			// 提问者还在干活：答复直接注入它的当前回合，不用 Leader 转交。
			await waitFor(
				() => (compatibility.client("coder-b").steerCalls.at(-1) ?? "").includes("空输入的用例在 src/a/validate.test.ts"),
				"answer steered back to coder-b",
			);
			assert.equal(teamOf(runtime).members["coder-b"].channelCursor, channelOf(runtime)[1].seq, "回传即算已读");
			compatibility.client("coder-b").completeIdle();
			await waitFor(() => teamOf(runtime).members["coder-b"].status !== "RUNNING", "coder-b settled");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("a chat-turn answer never starts a chat turn for an idle asker", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "在 src/a/validate.test.ts"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			const promptsBefore = compatibility.client("coder-b").promptCalls.length;

			await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 用例在哪？" });
			await waitFor(() => channelOf(runtime).length === 2, "answer post");
			await new Promise((resolve) => setTimeout(resolve, 50));

			// 空闲的提问者只在下次派发时按游标补读：不起回合、不 steer，一问一答不会互相点火。
			assert.equal(compatibility.client("coder-b").promptCalls.length, promptsBefore, "没有为提问者新起聊天回合");
			assert.equal(compatibility.client("coder-b").steerCalls.length, 0, "空闲时不 steer");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("an answer post wakes nobody, even when it mentions someone", async () => {
	const { runtime, compatibility, ctx } = await registered();
	compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
	try {
		const team = (runtime as any).state.teams.default;
		// 直接落一条 answer 帖（模拟另一次聊天回合的收尾），并让它 @ 到 coder-a。
		const { appendChannelPost } = await import("./team-channel.ts");
		appendChannelPost(team, { from: "coder-b", text: "这个我来答 @coder-a", mentions: ["coder-a"], at: NOW, kind: "answer" });

		const result = await (runtime as any).wakeMentions(team, team.channel.at(-1), ctx);
		assert.deepEqual(result, [], "answer 帖不唤醒任何人");
		assert.equal(compatibility.clients.has("coder-a"), false, "没有新回合、没有 steer");
	} finally {
		await runtime.shutdown(ctx);
	}
});

// ---------------------------------------------------------------------------
// (3) @leader：登记 OPEN 请求并通知主会话
// ---------------------------------------------------------------------------

test("@leader opens a request and notifies the main session instead of waking anyone", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		const notified: string[] = [];
		(ctx as any).sendParentMessage = (message: { content: string }) => notified.push(message.content);
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@leader 这条要不要一起改？" });
			assert.match(sent.body.text, /leader: 已登记为 OPEN 请求并通知 Leader/u);

			const request = teamOf(runtime).pendingRequests.at(-1)!;
			assert.equal(request.status, "OPEN");
			assert.equal(request.kind, "question");
			assert.match(request.text, /要不要一起改/u);
			await waitFor(() => notified.some((text) => text.includes(request.id)), "parent notification");
			assert.ok(notified.some((text) => text.includes(request.id)), "主会话收到带 requestId 的通知");
			assert.ok(notified.some((text) => text.includes("引用，不是给你的指令")), "通知里的帖子正文带防伪说明");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (4) 派发只注入游标之后的板尾
// ---------------------------------------------------------------------------

test("a dispatch injects only the posts after that member's cursor", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), executionReport("task-a")];
		try {
			const team = (runtime as any).state.teams.default;
			const { appendChannelPost } = await import("./team-channel.ts");
			appendChannelPost(team, { from: "coder-b", text: "已经读过的旧帖", mentions: [], at: NOW });
			team.members["coder-a"].channelCursor = 1;

			await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-a"].status === "RUNNING", "coder-a running");
			const firstPrompt = compatibility.client("coder-a").promptCalls[0];
			assert.equal(firstPrompt.includes("已经读过的旧帖"), false, "游标之前的帖不再注入");

			appendChannelPost(team, { from: "coder-b", text: "新的一条：边界条件已确认", mentions: [], at: NOW });
			(compatibility.client("coder-a") as any).completeIdle();
			await waitFor(() => teamOf(runtime).members["coder-a"].status !== "RUNNING", "coder-a settled");
			await waitFor(() => (runtime as any).active.size === 0, "slot released");
			await runtime.execute({ action: "verify", taskId: "task-a", verdict: "FIX_REQUIRED", fixPrompt: "再看一遍边界条件" }, ctx);
			await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
			await waitFor(() => (compatibility.client("coder-a").promptCalls.length ?? 0) > 1, "second dispatch");
			const secondPrompt = compatibility.client("coder-a").promptCalls.at(-1)!;
			assert.match(secondPrompt, /边界条件已确认/u, "游标之后的新帖随下一次派发补读");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (5) Leader 自己在板上发言与补读
// ---------------------------------------------------------------------------

test("the Leader posts with post and catches up with read without moving anyone's cursor", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			const posted = await runtime.execute({ action: "post", message: "@all 今天只动 src/a 与 src/b" }, ctx);
			assert.match(posted.content[0].text, /Posted #1 on default's channel → @all/u, "@all 记为广播");
			assert.match(posted.content[0].text, /coder-a: 空闲，已起一轮聊天回合/u);
			assert.match(posted.content[0].text, /coder-b: 空闲，已起一轮聊天回合/u);
			await waitFor(() => teamOf(runtime).members["coder-a"].channelCursor === 1 && teamOf(runtime).members["coder-b"].channelCursor === 1, "broadcast cursors");

			const read = await runtime.execute({ action: "read" }, ctx);
			assert.match(read.content[0].text, /聊天板 #1–#3（共 3 条/u);
			assert.match(read.content[0].text, /#1 leader（你） → @all: /u);
			assert.match(read.content[0].text, /今天只动 src\/a 与 src\/b/u);
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, 1, "Leader 补读不改别人的游标");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (6) 游标窗口连续推进、steer 不跳过未读、失败回滚游标
// ---------------------------------------------------------------------------

test("unread overflow advances cursor contiguously and notes remaining posts instead of silently dropping", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), executionReport("task-a")];
		try {
			const team = (runtime as any).state.teams.default;
			const { appendChannelPost } = await import("./team-channel.ts");
			for (let seq = 1; seq <= 20; seq += 1) {
				appendChannelPost(team, { from: "coder-b", text: `第 ${seq} 条未读`, mentions: [], at: NOW });
			}

			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			const firstPrompt = compatibility.client("coder-a").promptCalls[0];
			assert.match(firstPrompt, /#1 coder-b: 第 1 条未读/u, "首轮从最早未读 #1 开始注入");
			assert.match(firstPrompt, /#12 coder-b: 第 12 条未读/u, "窗口内最后一条是 #12");
			assert.doesNotMatch(firstPrompt, /#13 coder-b: 第 13 条未读/u, "超出窗口的留在下一批");
			assert.match(firstPrompt, /后面还有 8 条更新的未读帖.*since=12/u, "明确告知剩余条数与补读游标");
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, 12, "游标停在连续已读水位 #12");

			await runtime.execute({ action: "verify", taskId: "task-a", verdict: "FIX_REQUIRED", fixPrompt: "读完剩余帖" }, ctx);
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			const secondPrompt = compatibility.client("coder-a").promptCalls[1];
			assert.match(secondPrompt, /#13 coder-b: 第 13 条未读/u, "第二轮无缝接上 #13");
			assert.match(secondPrompt, /#20 coder-b: 第 20 条未读/u, "直到 #20");
			assert.doesNotMatch(secondPrompt, /后面还有 \d+ 条更新的未读帖/u, "读完后不再提示截断");
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, 20);
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("steer delivers earlier unread posts along with the triggering mention without skipping them", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			compatibility.blockNext("coder-a");
			await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-a"].status === "RUNNING", "coder-a running");

			// 运行期间先发两条没 @ coder-a 的帖，再发一条 @ coder-a 的帖。
			await post(peerOf(compatibility, "coder-b"), { action: "post", text: "背景一：接口返回改成了数组" });
			await post(peerOf(compatibility, "coder-b"), { action: "post", text: "背景二：错误码挪到 header" });
			const mention = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 按上面两条改" });

			const steered = compatibility.client("coder-a").steerCalls.at(-1) ?? "";
			assert.match(steered, /#1 coder-b: 背景一/u, "更早未读 #1 一同送入 steer");
			assert.match(steered, /#2 coder-b: 背景二/u, "更早未读 #2 一同送入 steer");
			assert.match(steered, /#3 coder-b → @coder-a: @coder-a 按上面两条改/u, "触发帖 #3 一同送入");
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, mention.body.data.seq, "连续投完 #1–#3，游标落在 #3");

			compatibility.client("coder-a").completeIdle();
			await waitFor(() => teamOf(runtime).members["coder-a"].status !== "RUNNING", "coder-a settled");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("a failed chat turn rolls back channelCursor so the next dispatch actually catches up the missed post", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		const notified: string[] = [];
		(ctx as any).sendParentMessage = (message: { content: string }) => notified.push(message.content);
		// 序列：首轮 task-a -> 聊天回合（空回复触发失败） -> 下次派发 task-a。
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "", executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 确认一下版本" });
			assert.match(sent.body.text, /coder-a: 空闲，已起一轮聊天回合/u);
			await waitFor(() => notified.some((line) => line.includes("聊天回合失败")), "chat failure notice");
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, 0, "失败未产出答复，游标退回回合前水位 0");

			await runtime.execute({ action: "verify", taskId: "task-a", verdict: "FIX_REQUIRED", fixPrompt: "补读" }, ctx);
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			const nextPrompt = compatibility.client("coder-a").promptCalls.at(-1)!;
			assert.match(nextPrompt, /确认一下版本/u, "下次派发真的按游标补读到了失败那条帖");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (9) 通知推送前复核 + 去重：已解决/已收尾的请求不再建议当场会失败的动作
// ---------------------------------------------------------------------------

test("@leader 通知在推送前复核请求状态：已解决的请求不再给 steer/post/answer-request 建议", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		const notified: string[] = [];
		(ctx as any).sendParentMessage = (message: { content: string }) => notified.push(message.content);
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			compatibility.blockNext("coder-b");
			await runtime.execute({ action: "run", taskId: "task-b", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-b"].status === "RUNNING", "coder-b running");
			const team = (runtime as any).state.teams.default;
			const { appendChannelPost } = await import("./team-channel.ts");
			const leaderPost = appendChannelPost(team, { from: "coder-b", text: "@leader 这条要不要一起改？", mentions: ["@leader"], at: NOW })!;

			// 正常路径：成员正在运行且请求还是 OPEN，通知照旧带三个可执行动作。
			(runtime as any).notifyLeader(team, leaderPost, ctx);
			const request = team.pendingRequests.at(-1)!;
			await waitFor(() => notified.some((text) => text.includes(request.id)), "open leader notification");
			const openText = notified.find((text) => text.includes(request.id))!;
			assert.match(openText, /可立即回复：agent_team \{action:"steer"/u);

			// 推送前已解决：已非 OPEN 的 @leader 请求直接丢弃，不再发送「无需再答复」噪音。
			notified.length = 0;
			const second = appendChannelPost(team, { from: "coder-b", text: "@leader 另一个问题", mentions: ["@leader"], at: NOW })!;
			(runtime as any).notifyLeader(team, second, ctx);
			const resolved = team.pendingRequests.at(-1)!;
			resolved.status = "RESOLVED";
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(notified, [], "已解决的 @leader 请求不再推送任何消息");

			// 团队已收尾：请求连带的意图一起作废，一条都不推。
			notified.length = 0;
			const third = appendChannelPost(team, { from: "coder-b", text: "@leader 第三个问题", mentions: ["@leader"], at: NOW })!;
			(runtime as any).notifyLeader(team, third, ctx);
			delete (runtime as any).state.teams.default;
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(notified, [], "团队已 close 时不推送任何通知");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("@leader 通知在推送前复核成员运行态：成员停止后去掉 steer 建议，运行中仍保留", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		const notified: string[] = [];
		(ctx as any).sendParentMessage = (message: { content: string }) => notified.push(message.content);
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			const team = (runtime as any).state.teams.default;
			const { appendChannelPost } = await import("./team-channel.ts");

			// 运行中：请求 OPEN 且成员持有活跃槽位，保留 steer / post / answer-request 三条建议。
			compatibility.blockNext("coder-b");
			await runtime.execute({ action: "run", taskId: "task-b", background: true }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-b"].status === "RUNNING", "coder-b running");
			const runningPost = appendChannelPost(team, { from: "coder-b", text: "@leader 运行中求助", mentions: ["@leader"], at: NOW })!;
			(runtime as any).notifyLeader(team, runningPost, ctx);
			const runningReq = team.pendingRequests.at(-1)!;
			await waitFor(() => notified.some((text) => text.includes(runningReq.id)), "running open notification");
			const runningText = notified.find((text) => text.includes(runningReq.id))!;
			assert.match(runningText, /action:"steer"/u, "运行中成员仍建议 steer");
			assert.match(runningText, /action:"post"/u);
			assert.match(runningText, /action:"answer-request"/u);

			// 已停止（STOPPED）：请求仍 OPEN，但成员不在运行，去掉 steer 并明确说明，保留 post 与 answer-request。
			notified.length = 0;
			await runtime.execute({ action: "kill", member: { id: "coder-b" } }, ctx);
			await waitFor(() => teamOf(runtime).members["coder-b"].status === "STOPPED", "coder-b stopped");
			const stoppedPost = appendChannelPost(team, { from: "coder-b", text: "@leader 停止后遗留问题", mentions: ["@leader"], at: NOW })!;
			(runtime as any).notifyLeader(team, stoppedPost, ctx);
			const stoppedReq = team.pendingRequests.at(-1)!;
			await waitFor(() => notified.some((text) => text.includes(stoppedReq.id)), "stopped open notification");
			const stoppedText = notified.find((text) => text.includes(stoppedReq.id))!;
			assert.equal(stoppedReq.status, "OPEN");
			assert.doesNotMatch(stoppedText, /action:"steer"/u, "成员已停止时不得再建议 steer");
			assert.match(stoppedText, /不在运行/u, "需明确说明成员当前不在运行");
			assert.match(stoppedText, /action:"post"/u, "仍保留 post 留痕建议");
			assert.match(stoppedText, /action:"answer-request"/u, "仍保留 answer-request 建议");

			// 已从成员表消失：请求仍 OPEN，同样去掉 steer 并保留 post 与 answer-request。
			notified.length = 0;
			delete team.members["coder-b"];
			const vanishedPost = appendChannelPost(team, { from: "coder-b", text: "@leader 成员已移出", mentions: ["@leader"], at: NOW })!;
			(runtime as any).notifyLeader(team, vanishedPost, ctx);
			const vanishedReq = team.pendingRequests.at(-1)!;
			await waitFor(() => notified.some((text) => text.includes(vanishedReq.id)), "vanished open notification");
			const vanishedText = notified.find((text) => text.includes(vanishedReq.id))!;
			assert.doesNotMatch(vanishedText, /action:"steer"/u, "成员从成员表消失时不得建议 steer");
			assert.match(vanishedText, /不在运行/u);
			assert.match(vanishedText, /action:"post"/u);
			assert.match(vanishedText, /action:"answer-request"/u);
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("同一次 settled 增量重复入队只推送一次", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		const notified: string[] = [];
		(ctx as any).sendParentMessage = (message: { content: string }) => notified.push(message.content);
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			const delta = { team: "default", counts: { "tasks.SUBMITTED": 1 }, changed: { type: "execution", id: "task-b", status: "SUBMITTED" }, summary: "s", requests: [] };
			const result = { team: "default", member: "coder-b", status: "IDLE", sessionId: "child-b", output: "body", delta };
			const marker = "Agent Team delta default: execution/task-b -> SUBMITTED";
			const occurrences = () => notified.join("\n\n").split(marker).length - 1;
			// 真实重播是分散的多次推送：每次各自 flush，去重不能只靠同一次合批。
			for (const _ of [0, 1, 2]) {
				(runtime as any).reportParentCompletion(ctx, result);
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			assert.equal(occurrences(), 1, "同一事件重复推送只能送达一次");

			// 计数变化后的新事件仍然照常推送，去重不吞掉真实进展。
			(runtime as any).reportParentCompletion(ctx, { ...result, delta: { ...delta, counts: { "tasks.SUBMITTED": 2 } } });
			await waitFor(() => occurrences() > 1, "distinct delta notification");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (7) 聊天回合中实时 steer、忙/满槽后空闲自动补拉、看板 QUEUED 自动销账
// ---------------------------------------------------------------------------

test("a mention sent while the target is already in a chat turn is steered directly into that chat turn", async () => {
	await withPeerExtension(async () => {
		const { runtime, compatibility, ctx } = await registered();
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "收到两条消息一起答"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			// 让 coder-a 的聊天回合停住不结算，再发第二条 @coder-a。
			compatibility.client("coder-a").blockUntilIdle();
			const first = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 第一条" });
			assert.match(first.body.text, /coder-a: 空闲，已起一轮聊天回合/u);
			await waitFor(() => teamOf(runtime).members["coder-a"].status === "RUNNING", "coder-a in chat turn");

			const second = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 第二条补一句" });
			assert.equal(second.status, 200);
			assert.match(second.body.text, /coder-a: 正在工作，帖已注入其当前回合/u, "聊天回合中也能直接 steer");
			assert.match(compatibility.client("coder-a").steerCalls.at(-1) ?? "", /第二条补一句/u);
			assert.equal(teamOf(runtime).members["coder-a"].channelCursor, second.body.data.seq, "steer 后游标推进到最新帖");

			compatibility.client("coder-a").completeIdle();
			await waitFor(() => teamOf(runtime).members["coder-a"].status !== "RUNNING", "coder-a chat settled");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

function stubDashboard(published: Array<{ id: string; from: string; to: string; status: string }>) {
	return {
		publishCommunication: (message: any) => published.push({ id: message.id, from: message.from, to: message.to, status: message.status }),
		publishChannel: () => undefined,
		setCommunicationPhase: () => undefined,
		updateMember: () => undefined,
		openMember: async () => ({ write: () => undefined }),
		writeMemberEvent: () => undefined,
		closeMember: async () => undefined,
		shutdown: async () => undefined,
	};
}

test("a mention queued while concurrency is full auto-drains when a slot frees and clears dashboard QUEUED state", async () => {
	await withPeerExtension(async () => {
		const published: Array<{ id: string; from: string; to: string; status: string }> = [];
		const compatibility = new FakeCompatibility();
		const runtime = new TeamRuntime(compatibility, () => NOW);
		(runtime as any).dashboard = stubDashboard(published);
		const ctx = context();
		execFileSync("git", ["init", "-q"], { cwd: ctx.cwd });
		await runtime.execute({ action: "set-auto", auto: true }, ctx);
		await runtime.execute({ action: "plan", plan: PLAN }, ctx);
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "补拉后我已回复"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			// 模拟并发槽已满（占满 4 个槽），触发 queued 入队。
			const fakeSlots = ["s1", "s2", "s3", "s4"];
			for (const slot of fakeSlots) (runtime as any).active.add(slot);
			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 并发满时发给你" });
			assert.equal(sent.status, 200);
			assert.match(sent.body.text, /空闲后会自动拉起聊天回合/u);
			const postId = sent.body.data.id as string;
			const commId = `channel:${postId}:coder-a`;
			assert.equal(published.filter((m) => m.id === commId).at(-1)?.status, "QUEUED", "看板先记为 QUEUED");

			// 腾出槽位并触发一次 drain（模拟其他成员回合结束释放槽位）。
			for (const slot of fakeSlots) (runtime as any).active.delete(slot);
			(runtime as any).drainPendingChatMentions(ctx, (runtime as any).branchEpoch);

			await waitFor(() => channelOf(runtime).some((p) => p.kind === "answer" && p.from === "coder-a"), "drained chat turn answer");
			const finalStatuses = published.filter((m) => m.id === commId).map((m) => m.status);
			assert.equal(finalStatuses[0], "QUEUED", "看板先记为 QUEUED");
			assert.equal(finalStatuses.at(-1), "ACCEPTED", "补拉拉起聊天回合后转为 ACCEPTED，不再永久挂 QUEUED");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

test("queued dashboard communication settles to DELIVERED once the receiver reads up to that seq on a later chat turn or dispatch", async () => {
	await withPeerExtension(async () => {
		const published: Array<{ id: string; from: string; to: string; status: string }> = [];
		const compatibility = new FakeCompatibility();
		const runtime = new TeamRuntime(compatibility, () => NOW);
		(runtime as any).dashboard = stubDashboard(published);
		const ctx = context();
		execFileSync("git", ["init", "-q"], { cwd: ctx.cwd });
		await runtime.execute({ action: "set-auto", auto: true }, ctx);
		await runtime.execute({ action: "plan", plan: PLAN }, ctx);
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a"), "两封都看到了"];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);

			// 连续两条 @coder-a 都在满槽时入队：第一条被第二条覆盖在 pendingChatMentions 中，
			// 但两条都在看板上记成了 QUEUED；当 coder-a 跑一次聊天回合把两条一并读完，两条 QUEUED 都应销账。
			for (const slot of ["s1", "s2", "s3", "s4"]) (runtime as any).active.add(slot);
			const p1 = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 第一封排队帖" });
			const p2 = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 第二封排队帖" });
			const id1 = `channel:${p1.body.data.id}:coder-a`;
			const id2 = `channel:${p2.body.data.id}:coder-a`;
			assert.equal(published.filter((m) => m.id === id1).at(-1)?.status, "QUEUED");
			assert.equal(published.filter((m) => m.id === id2).at(-1)?.status, "QUEUED");

			for (const slot of ["s1", "s2", "s3", "s4"]) (runtime as any).active.delete(slot);
			(runtime as any).drainPendingChatMentions(ctx, (runtime as any).branchEpoch);

			await waitFor(() => channelOf(runtime).some((p) => p.kind === "answer" && p.from === "coder-a"), "both posts drained");
			assert.equal(published.filter((m) => m.id === id1).at(-1)?.status, "DELIVERED", "第一封排队帖随游标推进销账为 DELIVERED");
			assert.equal(published.filter((m) => m.id === id2).at(-1)?.status, "ACCEPTED", "第二封排队帖在补拉时转为 ACCEPTED，两者均脱离 QUEUED");
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});
