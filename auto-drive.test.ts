import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { RpcClientLike, RpcStats } from "./compat.ts";
import type { CompatibilityPort, PlanInput, RuntimeContext, TeamState } from "./runtime.ts";
import { TeamRuntime } from "./runtime.ts";
import { isCourtesyPost } from "./team-channel.ts";

const NOW = "2026-05-01T00:00:00.000Z";

const PLAN: PlanInput = {
	members: [
		{ id: "coder-a", kind: "coder", role: "实现 A", instructions: "实现 A 任务。" },
		{ id: "coder-b", kind: "coder", role: "实现 B", instructions: "实现 B 任务。" },
	],
	tasks: [
		{ id: "task-a", memberId: "coder-a", objective: "实现 A。", ownedPaths: ["src/a"], acceptance: ["A 完成"] },
		{ id: "task-b", memberId: "coder-b", objective: "实现 B。", ownedPaths: ["src/b"], acceptance: ["B 完成"] },
		{ id: "task-c", memberId: "coder-a", objective: "在 A 之上做 C。", dependsOn: ["task-a"], ownedPaths: ["src/c"], acceptance: ["C 完成"] },
	],
	acceptance: ["整体验收"],
};

const report = (taskId: string): string =>
	`完成 ${taskId}。\n<report>\nstatus: SUBMITTED\nsummary: ${taskId} 完成\nevidence: src/${taskId}.ts:1\n</report>`;

const stats = (turns = 0): RpcStats => ({
	assistantMessages: turns,
	tokens: { input: turns * 10, output: turns * 5, cacheRead: 0, cacheWrite: 0 },
	cost: 0,
});

class FakeClient implements RpcClientLike {
	promptCalls: string[] = [];
	listeners = new Set<(event: any) => void>();
	readonly memberId: string;
	readonly sessionId: string;
	readonly stateModel: string;
	outputs: string[];
	private turns = 0;
	private lastText: string | null = null;
	constructor(memberId: string, sessionId: string, stateModel: string, outputs: string[]) {
		this.memberId = memberId;
		this.sessionId = sessionId;
		this.stateModel = stateModel;
		this.outputs = outputs;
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
		this.turns++;
		const text = this.outputs.length > 1 ? this.outputs.shift()! : (this.outputs[0] ?? "no report");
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
		this.emit({ type: "agent_settled" });
	}
	async waitForIdle(): Promise<void> {}
	async abort(): Promise<void> {
		this.emit({ type: "agent_settled" });
	}
	async steer(): Promise<void> {}
	async setModel(): Promise<unknown> {
		return {};
	}
	async setThinkingLevel(): Promise<void> {}
	async getState(): Promise<{ sessionId: string; sessionName?: string; model?: string; thinkingLevel?: string }> {
		return { sessionId: this.sessionId, sessionName: `team:default/${this.sessionId}`, model: this.stateModel, thinkingLevel: "medium" };
	}
	async setSessionName(): Promise<void> {}
	async getSessionStats(): Promise<RpcStats> {
		return stats(this.turns);
	}
	async getLastAssistantText(): Promise<string | null> {
		return this.turns > 0 ? this.lastText : null;
	}
	async compact(): Promise<any> {
		return { summary: "", firstKeptEntryId: "", tokensBefore: 0 };
	}
	async setAutoCompaction(): Promise<void> {}
	emit(event: any): void {
		for (const listener of this.listeners) listener(event);
	}
}

class FakeCompatibility implements CompatibilityPort {
	clients = new Map<string, FakeClient>();
	outputsByMember: Record<string, string[]> = {};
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
		const client = new FakeClient(
			member.id,
			member.sessionId ?? `session-${member.id}`,
			`${member.model.provider}/${member.model.id}`,
			this.outputsByMember[member.id] ?? [],
		);
		this.clients.set(member.id, client);
		return { client, cleanupPrompt: async () => undefined };
	}
	promptCount(): number {
		return [...this.clients.values()].reduce((sum, client) => sum + client.promptCalls.length, 0);
	}
}

let sharedCwd: string | undefined;
after(async () => {
	if (sharedCwd) await rm(sharedCwd, { recursive: true, force: true });
});

function context(): RuntimeContext & { messages: string[] } {
	const messages: string[] = [];
	sharedCwd ??= mkdtempSync(join(tmpdir(), "agent-team-drive-"));
	return {
		cwd: sharedCwd,
		mode: "json",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		hasUI: false,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: () => undefined,
		sendParentMessage: (message: { content?: string } | string) => {
			messages.push(typeof message === "string" ? message : String(message.content ?? ""));
		},
		isIdle: () => true,
		listModels: () => [
			{ provider: "test", id: "model" },
			{ provider: "cosmos", id: "deepseek-flash【神秘】" },
		],
		messages,
	} as RuntimeContext & { messages: string[] };
}

async function registered(options: { drive?: boolean } = {}): Promise<{
	runtime: TeamRuntime;
	compatibility: FakeCompatibility;
	ctx: RuntimeContext & { messages: string[] };
}> {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = [report("task-a"), report("task-c")];
	compatibility.outputsByMember["coder-b"] = [report("task-b")];
	const runtime = new TeamRuntime(compatibility, () => NOW);
	const ctx = context();
	await runtime.execute({ action: "set-auto", auto: true }, ctx);
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	if (options.drive) await runtime.execute({ action: "drive", on: true }, ctx);
	return { runtime, compatibility, ctx };
}

const tasks = (runtime: TeamRuntime): Record<string, { status: string; attempt: number }> =>
	runtime.getState().teams.default.executionTasks as unknown as Record<string, { status: string; attempt: number }>;

const sleep = async (ms = 1): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 父会话通知走 10ms 合并窗口，断言前等它落地（并行跑测试时负载高，按内容等到即返回）。 */
const flush = async (check?: () => boolean): Promise<void> => {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (check?.()) return;
		await sleep(5);
	}
};

/** 等自动推进与后台收尾都停下来（只给测试用）。 */
async function settle(runtime: TeamRuntime, check: () => boolean, label: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		await runtime.whenQuiet();
		if (check()) return;
		await sleep(2);
	}
	throw new Error(`timed out waiting for ${label}: ${JSON.stringify(runtime.getState().teams.default.executionTasks)} members=${JSON.stringify(Object.values(runtime.getState().teams.default.members).map((m) => m.status))}`);
}

// ---------------------------------------------------------------------------
// 1. 自动派发
// ---------------------------------------------------------------------------

test("drive on dispatches every runnable batch in dependency order and leaves verdicts to the Leader", async () => {
	const { runtime, compatibility, ctx } = await registered({ drive: true });
	await settle(runtime, () => tasks(runtime)["task-a"]?.status === "SUBMITTED" && tasks(runtime)["task-b"]?.status === "SUBMITTED", "first batch submitted");

	// 两个互不冲突的 READY 任务被同一批派出去；依赖 task-a 的 task-c 必须等 VERIFIED。
	assert.equal(compatibility.promptCount(), 2, "首批只派两个 READY 任务");
	assert.equal(tasks(runtime)["task-c"].status, "PENDING", "依赖未验证时下游仍然 PENDING");
	// 运行时不会自行判定 VERIFIED：自动推进只到 SUBMITTED 就停。
	assert.equal(tasks(runtime)["task-a"].status, "SUBMITTED");
	assert.equal(runtime.getState().teams.default.driver?.on, true);

	// 一条通知同时说清本波落定与批量验收的调用，而不是每个成员各推一条。
	await flush(() => ctx.messages.join("").includes("task-a 完成") && ctx.messages.join("").includes("task-b 完成"));
	const wave = ctx.messages.join("\n");
	// 落定明细按波合并（两个成员同波或前后两波都算），但每条结果只出现一次。
	assert.equal((wave.match(/Agent Team delta/gu) ?? []).length, 0, "自动推进不再逐成员另发 delta");
	assert.match(wave, /批量待验（agent_team \{action:"verify", taskIds:\["task-a", "task-b"\]/u);
	assert.equal((wave.match(/task-a 完成/gu) ?? []).length, 1, "task-a 的结论只报一次");
	assert.equal((wave.match(/task-b 完成/gu) ?? []).length, 1, "task-b 的结论只报一次");
});

test("batch verify decides a whole batch at once and unlocks the next dependency level", async () => {
	const { runtime } = await registered({ drive: true });
	await settle(runtime, () => tasks(runtime)["task-a"]?.status === "SUBMITTED" && tasks(runtime)["task-b"]?.status === "SUBMITTED", "first batch submitted");

	const result = await runtime.execute({ action: "verify", taskIds: ["task-a", "task-b"], verdict: "VERIFIED" }, context());
	const text = result.content[0]!.text ?? "";
	assert.match(text, /Verified task-a, task-b/u, "一次判定整批");
	assert.match(text, /Now READY: task-c/u, "批量 VERIFIED 解锁下游");
	await settle(runtime, () => tasks(runtime)["task-c"]?.status === "SUBMITTED", "dependent task submitted");
	assert.equal(tasks(runtime)["task-c"].attempt, 1);
});

test("verify rejects a batch with one non-submitted target and changes nothing", async () => {
	const { runtime } = await registered();
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, context());
	await assert.rejects(
		() => runtime.execute({ action: "verify", taskIds: ["task-a", "task-b"], verdict: "VERIFIED" }, context()),
		/verify only decides SUBMITTED tasks: task-b is READY/u,
	);
	assert.equal(tasks(runtime)["task-a"].status, "SUBMITTED", "整批拒绝时已提交的目标保持不变");
});

// ---------------------------------------------------------------------------
// 2. 失败暂停
// ---------------------------------------------------------------------------

test("a failing attempt pauses automatic dispatch with one notice and no retry", async () => {
	const { runtime, compatibility, ctx } = await registered({ drive: true });
	compatibility.outputsByMember["coder-b"] = ["这不是信封"];
	await settle(runtime, () => runtime.getState().teams.default.driver?.paused !== undefined, "driver pause");
	const state = runtime.getState().teams.default;
	await sleep(20);
	assert.equal(state.executionTasks["task-b"].status, "REPORT_INVALID");
	assert.equal(state.driver?.paused?.kind, "invalid");
	assert.deepEqual(state.driver?.paused?.tasks, ["task-b"], "暂停记录指明是哪个任务");
	assert.equal(state.executionTasks["task-b"].attempt, 1, "自动推进不重试");
	const pause = ctx.messages.filter((message) => message.includes("自动推进已暂停"));
	assert.equal(pause.length, 1, "暂停只通知一次");
	assert.match(pause[0]!, /drive \{on:true\}/u, "通知里给出继续的办法");

	// 显式改法：修好输出后用 run 重开同一任务，暂停被清掉，自动推进继续可用。
	const client = compatibility.clients.get("coder-b")!;
	client.outputs.length = 0;
	client.outputs.push(report("task-b"));
	await runtime.execute({ action: "run", taskId: "task-b" }, ctx);
	assert.equal(runtime.getState().teams.default.driver?.paused, undefined, "显式动位清掉暂停");
	await settle(runtime, () => tasks(runtime)["task-b"]?.status === "SUBMITTED", "rework submitted");
	assert.equal(tasks(runtime)["task-b"].attempt, 2, "重开是同一任务的新 attempt");
});

test("drive off keeps the manual loop byte for byte: nothing is dispatched on its own", async () => {
	const { runtime, compatibility } = await registered();
	await sleep(20);
	await runtime.whenQuiet();
	assert.equal(compatibility.promptCount(), 0, "未开自动推进时不派发任何成员");
	assert.equal(tasks(runtime)["task-a"].status, "READY");
	const off = await runtime.execute({ action: "drive", on: false }, context());
	assert.match(off.content[0]!.text ?? "", /Automatic dispatch OFF/u);
});

// ---------------------------------------------------------------------------
// 3. 重复汇报
// ---------------------------------------------------------------------------

test("with drive on one wave is reported once instead of one message per member", async () => {
	const driven = await registered({ drive: true });
	await settle(driven.runtime, () => tasks(driven.runtime)["task-a"]?.status === "SUBMITTED" && tasks(driven.runtime)["task-b"]?.status === "SUBMITTED", "driven batch");
	await flush(() => driven.ctx.messages.join("").includes("task-a 完成") && driven.ctx.messages.join("").includes("task-b 完成"));
	const drivenMessages = driven.ctx.messages.filter((message) => message.includes("本波"));

	const manual = await registered();
	await manual.runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"], background: true }, manual.ctx);
	await settle(manual.runtime, () => tasks(manual.runtime)["task-a"]?.status === "SUBMITTED", "manual batch");
	await flush(() => manual.ctx.messages.some((message) => message.includes("delta")));

	const drivenText = drivenMessages.join("\n");
	assert.ok(drivenMessages.length >= 1, "自动推进合并成波次通知");
	assert.match(drivenText, /task-a/u);
	assert.match(drivenText, /task-b/u);
	assert.equal((drivenText.match(/task-a 完成/gu) ?? []).length, 1, `一项结果只报一次 <<${drivenText}>>`);
	// 手动循环里每条完成各写一段 delta（只是共用一次投递），不会合成同一波（旧行为保持不变）。
	const manualText = manual.ctx.messages.join("\n");
	assert.equal((manualText.match(/Agent Team delta/gu) ?? []).length, 2, "手动循环逐成员各报一次");
	// 两个成员可能落在同一波或前后两波，传输层还会把多条通知并成一条消息：
	// 能锁的是“一项结果只出现一次 + 批量验收调用只给一遍”，不是消息条数。
	assert.equal((drivenText.match(/task-a 完成/gu) ?? []).length, 1, "task-a 只报一次");
	assert.equal((drivenText.match(/task-b 完成/gu) ?? []).length, 1, "task-b 只报一次");
	// 波次可能拆成两条通知，各自带一条待验行；同一个目标不能被要求验两次。
	const verifyLines = drivenText.split("\n").filter((line) => line.includes("批量待验"));
	const askedIds = verifyLines.flatMap((line) => (line.match(/taskIds:\[([^\]]*)\]/u)?.[1] ?? "").match(/task-[a-z]/gu) ?? []);
	assert.deepEqual(askedIds.sort(), ["task-a", "task-b"], "两个目标各被要求验收一次");
});

// ---------------------------------------------------------------------------
// 4. 有序问答
// ---------------------------------------------------------------------------

test("request answers are delivered in the order they were asked", async () => {
	const { runtime, ctx } = await registered();
	const state = runtime.getState();
	state.teams.default.pendingRequests = [
		{ id: "execution:task-a:1", fromType: "execution", fromId: "task-a", kind: "question", text: "先问", createdAt: NOW, status: "OPEN" },
		{ id: "execution:task-a:2", fromType: "execution", fromId: "task-a", kind: "question", text: "后问", createdAt: NOW, status: "OPEN" },
	];
	runtime.restoreFromBranch([{ type: "custom", customType: "pi-agent-orchestrator", data: state }]);
	await assert.rejects(
		() => runtime.execute({ action: "answer-request", requestId: "execution:task-a:2", answer: "后答" }, context()),
		/out of order: earlier request execution:task-a:1/u,
	);
	const first = await runtime.execute({ action: "answer-request", requestId: "execution:task-a:1", answer: "先答" }, context());
	assert.match(first.content[0]!.text ?? "", /Answered execution:task-a:1/u);
	void ctx;
});

// ---------------------------------------------------------------------------
// 5. 回礼不唤醒
// ---------------------------------------------------------------------------

test("pure acknowledgements never wake the member they mention", async () => {
	assert.equal(isCourtesyPost("@coder-a 收到，谢谢"), true);
	assert.equal(isCourtesyPost("@coder-a 👍"), true);
	assert.equal(isCourtesyPost("@coder-a 收到，但 task-a 的验收标准还缺一条"), false);
	assert.equal(isCourtesyPost("@coder-a 这个接口为什么返回 404？"), false);

	const { runtime, compatibility, ctx } = await registered();
	await runtime.execute({ action: "post", message: "@coder-a 收到，谢谢" }, ctx);
	await sleep(20);
	assert.equal(compatibility.promptCount(), 0, "回礼帖不唤醒任何人");
	const team = runtime.getState().teams.default;
	assert.equal(team.channel?.length, 1, "帖子仍在板上，下次派发补读");
	assert.equal(team.members["coder-a"].channelCursor, 0, "游标没有推进，信息不丢");

	// 真问题仍然唤醒：同样一条帖只要带内容就起聊天回合。
	await runtime.execute({ action: "post", message: "@coder-a 这个接口为什么返回 404？" }, ctx);
	await settle(runtime, () => compatibility.promptCount() > 0, "chat turn for a real question");
});

// ---------------------------------------------------------------------------
// 6. 成员模型缺省
// ---------------------------------------------------------------------------

test("explicit plan models win and omitted models fall back to deepseek-flash", async () => {
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW);
	const ctx = context();
	await runtime.execute({ action: "set-auto", auto: true }, ctx);
	await runtime.execute({
		action: "plan",
		plan: {
			...PLAN,
			members: [
				{ id: "coder-a", kind: "coder", role: "实现 A", instructions: "实现 A 任务。", model: "test/model" },
				{ id: "coder-b", kind: "coder", role: "实现 B", instructions: "实现 B 任务。" },
			],
		},
	}, ctx);
	const members = runtime.getState().teams.default.members;
	assert.deepEqual(members["coder-a"].model, { provider: "test", id: "model" }, "显式模型优先，原样使用");
	assert.deepEqual(members["coder-b"].model, { provider: "cosmos", id: "deepseek-flash【神秘】" }, "省略模型时按关键词用缺省的 deepseek-flash");

	// 目录里没有缺省模型时安全回退到继承主 Pi，而不是报错。
	const narrow = new TeamRuntime(new FakeCompatibility(), () => NOW);
	const narrowCtx = { ...context(), listModels: () => [{ provider: "test", id: "model" }] } as RuntimeContext;
	await narrow.execute({ action: "set-auto", auto: true }, narrowCtx);
	await narrow.execute({ action: "plan", plan: PLAN }, narrowCtx);
	assert.deepEqual(narrow.getState().teams.default.members["coder-a"].model, { provider: "test", id: "model" });
});
