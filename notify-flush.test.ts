import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompatibilityPort, CompatibilityReport, RpcClientLike } from "./compat.ts";
import { observeLeaderStatus } from "./index.ts";
import { TeamRuntime, type ModelRef, type PlanInput, type RuntimeContext, type TeamState } from "./runtime.ts";
import { appendChannelPost } from "./team-channel.ts";

const NOW = "2026-04-20T00:00:00.000Z";
const DEFAULT_MODEL: ModelRef = { provider: "openai-codex", id: "gpt-5.4", thinking: "medium" };

class FakeClient implements RpcClientLike {
	private readonly listeners = new Set<(event: any) => void>();
	private readonly outputs: Array<string | Error>;
	private index = 0;
	private turns = 0;
	private currentModel: ModelRef;
	private hold: (() => void) | undefined;
	private blocked = false;
	private lastOutput = "";

	constructor(outputs: Array<string | Error>, model: ModelRef) {
		this.outputs = outputs;
		this.currentModel = { ...model };
	}

	blockNext(): void {
		this.blocked = true;
	}

	release(): void {
		this.blocked = false;
		const fn = this.hold;
		this.hold = undefined;
		fn?.();
	}

	async start(): Promise<void> {}
	async stop(): Promise<void> {}

	onEvent(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: any): void {
		for (const listener of [...this.listeners]) listener(event);
	}

	async prompt(_message: string, options?: { preflightResult?: (accepted: boolean) => void | Promise<void> }): Promise<void> {
		this.turns += 1;
		const next = this.outputs.length > 1 ? this.outputs.shift()! : (this.outputs[0] ?? "<report>\nstatus: SUBMITTED\nsummary: done\n</report>");
		if (next instanceof Error) {
			await options?.preflightResult?.(true);
			const fail = () => {
				this.emit({
					type: "message_end",
					message: {
						role: "assistant",
						provider: this.currentModel.provider,
						model: this.currentModel.id,
						content: [],
						stopReason: "error",
						errorMessage: next.message,
					},
				});
				this.emit({ type: "agent_settled" });
			};
			if (this.blocked) {
				this.hold = fail;
				return;
			}
			fail();
			return;
		}
		this.lastOutput = next;
		await options?.preflightResult?.(true);
		const finish = () => {
			this.emit({
				type: "message_end",
				message: {
					role: "assistant",
					provider: this.currentModel.provider,
					model: this.currentModel.id,
					content: [{ type: "text", text: this.lastOutput }],
					stopReason: "stop",
				},
			});
			this.emit({ type: "agent_settled" });
		};
		if (this.blocked) {
			this.hold = finish;
			return;
		}
		finish();
	}

	async steer(): Promise<void> {}
	async abort(): Promise<void> { this.release(); }
	async getState(): Promise<Record<string, unknown>> {
		return {
			sessionId: "session-a",
			sessionName: "team:default/coder-a",
			model: `${this.currentModel.provider}/${this.currentModel.id}`,
			thinkingLevel: this.currentModel.thinking,
		};
	}
	async getLastAssistantText(): Promise<string | null> { return this.turns > 0 ? this.lastOutput : null; }
	async getContextUsage(): Promise<undefined> { return undefined; }
	async setSessionName(): Promise<void> {}
	async setModel(provider: string, id: string): Promise<void> { this.currentModel = { ...this.currentModel, provider, id }; }
	async setThinkingLevel(level: ModelRef["thinking"]): Promise<void> { this.currentModel.thinking = level; }
	async setAutoCompaction(): Promise<void> {}
	async getSessionStats(): Promise<any> {
		return {
			userMessages: this.turns,
			assistantMessages: this.turns,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: this.turns * 2,
			tokens: { input: 10 * this.turns, output: 10 * this.turns, cacheRead: 0, cacheWrite: 0, total: 20 * this.turns },
			cost: 0,
		};
	}
}

class FakeCompatibility implements CompatibilityPort {
	readonly outputsByMember: Record<string, Array<string | Error>> = {};
	readonly clients = new Map<string, FakeClient>();
	private readonly blockedMembers = new Set<string>();

	blockNext(memberId: string): void {
		const existing = this.clients.get(memberId);
		if (existing) existing.blockNext();
		else this.blockedMembers.add(memberId);
	}

	async featureCheck(): Promise<CompatibilityReport> {
		return { ok: true, code: "OK", message: "ok", checkedAt: NOW, details: { piBinary: "pi", rpcProtocol: true, exactSessionRecovery: true, modelSwitch: true, thinkingSwitch: true, abort: true, appendEntry: true, getBranch: true } };
	}
	async ensureCompatible(): Promise<CompatibilityReport> { return this.featureCheck(); }
	async doctor(): Promise<CompatibilityReport> { return this.featureCheck(); }

	async createMemberClient(member: { id: string; model: ModelRef }): Promise<{ client: RpcClientLike; cleanupPrompt: () => Promise<void> }> {
		const client = new FakeClient(this.outputsByMember[member.id] ?? [], member.model);
		if (this.blockedMembers.delete(member.id)) client.blockNext();
		this.clients.set(member.id, client);
		return { client, cleanupPrompt: async () => undefined };
	}
}

function makeCtx(options: { isIdle?: () => boolean } = {}): RuntimeContext & {
	messages: Array<{ content: string; details?: unknown }>;
} {
	const messages: Array<{ content: string; details?: unknown }> = [];
	const snapshots: TeamState[] = [];
	return {
		cwd: process.cwd(),
		mode: "json",
		model: DEFAULT_MODEL,
		trusted: true,
		hasUI: true,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: (snapshot) => { snapshots.push(snapshot); },
		sendParentMessage: (message) => { messages.push({ content: message.content, details: message.details }); },
		...(options.isIdle ? { isIdle: options.isIdle } : {}),
		messages,
	};
}

const PLAN: PlanInput = {
	team: "default",
	members: [
		{ id: "coder-a", role: "实现 A", kind: "coder", instructions: "只改 src/a" },
	],
	tasks: [
		{ id: "task-a", memberId: "coder-a", objective: "做 A", ownedPaths: ["src/a"], acceptance: ["A 通过"] },
	],
	acceptance: ["全部通过"],
};

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function hasQueuedSignature(runtime: TeamRuntime, fragment: string): boolean {
	const queues = (runtime as any).parentCompletionQueues as Map<RuntimeContext, Array<{ signature?: string }>>;
	for (const items of queues.values()) {
		if (items.some((item) => item.signature?.includes(fragment))) return true;
	}
	return false;
}

async function setup(isIdle?: () => boolean) {
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => ({
		prepare: async () => ({ opened: true, team: "default", members: 1 }),
		syncRoster: () => {},
		attachMember: () => ({ write: () => {}, close: () => {} }),
		updateMember: () => {},
		closeMember: () => {},
		publishCommunication: () => {},
		publishChannelPost: () => {},
		shutdown: async () => {},
	} as any));
	const ctx = makeCtx({ isIdle });
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	return { runtime, compatibility, ctx };
}

test("1. Leader 忙时入队不发，不触发 10ms 定时推送", async () => {
	let idle = false;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 任务 A 完成\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:"), "task-a queued");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(ctx.messages.length, 0, "Leader 忙时后台完成通知只入队不推送");
		assert.equal(runtime.hasUnfinishedWork(), true, "仍有未 flush 的父会话通知");
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("2. agent_settled 后触发 flushParentCompletions 才发送待推通知", async () => {
	let idle = false;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 等待 settled 送达\n</report>"];
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const pi = {
		on(name: string, handler: (event: any, ctx: any) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
	} as unknown as Pick<ExtensionAPI, "on">;
	observeLeaderStatus(pi, () => {}, () => runtime.flushParentCompletions());
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:"), "task-a queued");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(ctx.messages.length, 0, "settled 前不发");

		idle = true;
		for (const handler of handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled" }, { isIdle: () => true });
		assert.equal(ctx.messages.length, 1, "agent_settled 后 flush 推送 1 条通知");
		assert.match(ctx.messages[0]!.content, /execution\/task-a -> SUBMITTED/u);
		assert.match(ctx.messages[0]!.content, /等待 settled 送达/u);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("3. 任务在 flush 前已被 VERIFIED，过期的 SUBMITTED delta 被丢弃", async () => {
	let idle = false;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 稍后会被直接验过\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:"), "task-a queued");
		await runtime.execute({ action: "verify", taskId: "task-a", verdict: "VERIFIED" }, ctx);
		assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "VERIFIED");

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 0, "已 VERIFIED 的任务不再重放旧 SUBMITTED delta");
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("4. 已 RESOLVED 的 @leader 请求在 flush 时静默丢弃，不发任何消息", async () => {
	let idle = false;
	const { runtime, ctx } = await setup(() => idle);
	try {
		const team = (runtime as any).state.teams.default;
		const post = appendChannelPost(team, { from: "coder-a", text: "@leader 需要拍板", mentions: ["@leader"], at: NOW })!;
		(runtime as any).notifyLeader(team, post, ctx);
		const req = team.pendingRequests.at(-1)!;
		req.status = "RESOLVED";

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 0, "已 RESOLVED 的 @leader 请求不发任何消息");
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("5. wait 取走后台结果后，同次结果的 delta 在 flush 时被丢弃", async () => {
	let idle = false;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 已被 wait 取走\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:"), "task-a queued");
		const waited = await runtime.execute({ action: "wait", member: { id: "coder-a" } }, ctx);
		assert.match(waited.details.results?.[0]?.output ?? "", /已被 wait 取走/u);

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 0, "已被 wait 消费的结果不再重复推送 delta");
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("6. Leader 空闲时仍按 10ms 定时即时发送通知", async () => {
	const { runtime, compatibility, ctx } = await setup(() => true);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 空闲即时推送\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => ctx.messages.length === 1, "idle immediate delivery");
		assert.match(ctx.messages[0]!.content, /execution\/task-a -> SUBMITTED/u);
		assert.match(ctx.messages[0]!.content, /空闲即时推送/u);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("7. 回归①：同一成员先交 BLOCKED 的 A 再交 B，两项都保留；同一任务两次 BLOCKED 不同尝试各自送达", async () => {
	let idle = false;
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => ({
		prepare: async () => ({ opened: true, team: "default", members: 1 }),
		syncRoster: () => {},
		attachMember: () => ({ write: () => {}, close: () => {} }),
		updateMember: () => {},
		closeMember: () => {},
		publishCommunication: () => {},
		publishChannelPost: () => {},
		shutdown: async () => {},
	} as any));
	const ctx = makeCtx({ isIdle: () => idle });
	await runtime.execute({
		action: "plan",
		plan: {
			team: "default",
			members: [{ id: "coder-a", role: "实现", kind: "coder", instructions: "按计划做" }],
			tasks: [
				{ id: "task-a", memberId: "coder-a", objective: "A", ownedPaths: ["src/a"], acceptance: ["A"] },
				{ id: "task-b", memberId: "coder-a", objective: "B", ownedPaths: ["src/b"], acceptance: ["B"] },
			],
			acceptance: ["全部通过"],
		},
	}, ctx);
	compatibility.outputsByMember["coder-a"] = [
		"<report>\nstatus: BLOCKED\nsummary: A 缺配置\n</report>",
		"<report>\nstatus: SUBMITTED\nsummary: B 完成\n</report>",
		"<report>\nstatus: BLOCKED\nsummary: A 第二次仍缺上游密钥\n</report>",
	];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:BLOCKED:") && runtime.getState().teams.default.members["coder-a"].status === "IDLE", "task-a queued and settled");
		await runtime.execute({ action: "run", taskId: "task-b", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-b:1:SUBMITTED:") && runtime.getState().teams.default.members["coder-a"].status === "IDLE", "task-b queued and settled");
		assert.equal(ctx.messages.length, 0);

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 1);
		assert.match(ctx.messages[0]!.content, /execution\/task-a -> BLOCKED/u, "A 的 BLOCKED 通知不能被 B 冲掉");
		assert.match(ctx.messages[0]!.content, /execution\/task-b -> SUBMITTED/u, "B 的 SUBMITTED 通知照常送达");

		// 同一任务第二次 BLOCKED（attempt 2），原因不同，不能被 attempt 1 的签名去重吞掉。
		ctx.messages.length = 0;
		idle = false;
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(
			() => hasQueuedSignature(runtime, ":task-a:2:BLOCKED:") && runtime.getState().teams.default.members["coder-a"].status === "IDLE",
			"task-a second blocked queued",
		);
		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 1, "同一任务第二次 BLOCKED 必须再次通知");
		assert.match(ctx.messages[0]!.content, /A 第二次仍缺上游密钥/u);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("8. 回归②：10ms 定时触发前转忙不发送；isIdle 抛错回退即时发送；无 settled 路径靠兜底复查排空", async () => {
	// (a) 入队时空闲，10ms 窗口内转忙 → 不在定时器里发，等恢复空闲后兜底排空
	let idle = true;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	(runtime as any).parentIdleWatchMs = 30;
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 窗口转忙\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:"), "task-a queued");
		idle = false;
		await new Promise((resolve) => setTimeout(resolve, 45));
		assert.equal(ctx.messages.length, 0, "10ms 窗口内转忙不得立即发送");

		// 没有 agent_settled 事件，只恢复 isIdle=true，兜底复查定时器到点应自动排空。
		idle = true;
		await waitFor(() => ctx.messages.length === 1, "idle watch fallback drains queue");
		assert.match(ctx.messages[0]!.content, /窗口转忙/u);
	} finally {
		await runtime.shutdown(ctx);
	}

	// (b) isIdle 抛错时不冒泡，按探测不可用回退 10ms 定时送达
	const { runtime: runtime2, compatibility: compat2, ctx: ctx2 } = await setup(() => {
		throw new Error("probe broken");
	});
	compat2.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 探测异常回退\n</report>"];
	try {
		await runtime2.execute({ action: "run", taskId: "task-a", background: true }, ctx2);
		await waitFor(() => ctx2.messages.length === 1, "throwing isIdle falls back to 10ms delivery");
		assert.match(ctx2.messages[0]!.content, /探测异常回退/u);
	} finally {
		await runtime2.shutdown(ctx2);
	}
});

test("9. 回归③：不同 ctx 包装 settled 合为一条；sender 抛错放回队列可被新 ctx 重试，切分支后不重放", async () => {
	let idle = false;
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => ({
		prepare: async () => ({ opened: true, team: "default", members: 1 }),
		syncRoster: () => {},
		attachMember: () => ({ write: () => {}, close: () => {} }),
		updateMember: () => {},
		closeMember: () => {},
		publishCommunication: () => {},
		publishChannelPost: () => {},
		shutdown: async () => {},
	} as any));
	const sharedMessages: Array<{ content: string; details?: unknown }> = [];
	const wrapCtx = (failSend = false): RuntimeContext => ({
		cwd: process.cwd(),
		mode: "json",
		model: DEFAULT_MODEL,
		trusted: true,
		hasUI: true,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: () => {},
		isIdle: () => idle,
		sendParentMessage: (message) => {
			if (failSend) throw new Error("transient send failure");
			sharedMessages.push({ content: message.content, details: message.details });
		},
	});
	const ctx1 = wrapCtx();
	const ctx2 = wrapCtx();
	await runtime.execute({
		action: "plan",
		plan: {
			team: "default",
			members: [{ id: "coder-a", role: "实现", kind: "coder", instructions: "按计划做" }],
			tasks: [
				{ id: "task-a", memberId: "coder-a", objective: "A", ownedPaths: ["src/a"], acceptance: ["A"] },
				{ id: "task-b", memberId: "coder-a", objective: "B", ownedPaths: ["src/b"], acceptance: ["B"] },
			],
			acceptance: ["全部通过"],
		},
	}, ctx1);
	compatibility.outputsByMember["coder-a"] = [
		"<report>\nstatus: SUBMITTED\nsummary: 包装一完成\n</report>",
		"<report>\nstatus: SUBMITTED\nsummary: 包装二完成\n</report>",
	];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx1);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:") && runtime.getState().teams.default.members["coder-a"].status === "IDLE", "task-a queued and settled");
		await runtime.execute({ action: "run", taskId: "task-b", background: true }, ctx2);
		await waitFor(() => hasQueuedSignature(runtime, ":task-b:1:SUBMITTED:") && runtime.getState().teams.default.members["coder-a"].status === "IDLE", "task-b queued and settled");

		// 先用会抛错的 ctx flush：不得丢消息、也不得提前标为已送达。
		idle = true;
		runtime.flushParentCompletions(wrapCtx(true));
		assert.equal(sharedMessages.length, 0);
		assert.equal(runtime.hasUnfinishedWork(), true, "发送失败后仍留在队列中等待重试");

		// 用正常新 ctx 再 flush：两条不同 ctx 包装入队的通知应合成 1 条送达。
		runtime.flushParentCompletions(wrapCtx(false));
		assert.equal(sharedMessages.length, 1, "不同 ctx 包装 settled 时应合成一条");
		assert.match(sharedMessages[0]!.content, /包装一完成/u);
		assert.match(sharedMessages[0]!.content, /包装二完成/u);

		// 切分支后旧队列清空，不会跨分支重放。
		const team = (runtime as any).state.teams.default;
		const post = appendChannelPost(team, { from: "coder-a", text: "@leader 切分支前", mentions: ["@leader"], at: NOW })!;
		idle = false;
		(runtime as any).notifyLeader(team, post, ctx1);
		runtime.flushParentCompletions(wrapCtx(true));
		assert.equal(runtime.hasUnfinishedWork(), true);
		runtime.restoreFromBranch([]);
		assert.equal(runtime.hasUnfinishedWork(), false);
		sharedMessages.length = 0;
		runtime.flushParentCompletions(wrapCtx(false));
		assert.equal(sharedMessages.length, 0, "切分支后不跨分支重放");
	} finally {
		await runtime.shutdown(ctx1);
	}
});

test("10. 回归④：reportParentFailure 走统一队列，有效错误在 settled 送达，任务已重跑则不重放", async () => {
	let idle = false;
	const { runtime, compatibility, ctx } = await setup(() => idle);
	compatibility.outputsByMember["coder-a"] = [
		new Error("upstream 502"),
		new Error("second 502"),
		"<report>\nstatus: SUBMITTED\nsummary: 重跑成功\n</report>",
	];
	try {
		// 场景 A：Leader 忙时后台失败不立即发，settled 后错误仍有效应送达。
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => hasQueuedSignature(runtime, ":task-a:1:BLOCKED:upstream 502"), "task-a failure queued");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(ctx.messages.length, 0, "Leader 忙时失败通知也入队不直发");

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 1, "错误仍有效时 settled 后送达");
		assert.match(ctx.messages[0]!.content, /upstream 502/u);

		// 场景 B：再次后台失败入队，但 flush 前任务已重跑并 SUBMITTED，旧失败通知必须被丢弃。
		ctx.messages.length = 0;
		idle = false;
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(
			() => hasQueuedSignature(runtime, ":task-a:2:BLOCKED:second 502") && runtime.getState().teams.default.members["coder-a"].status === "ERROR",
			"attempt 2 failure queued",
		);
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(
			() => hasQueuedSignature(runtime, ":task-a:3:SUBMITTED:") && runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED",
			"attempt 3 submitted and queued",
		);

		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 1, "只送出最新重跑成功通知，丢弃旧失败通知");
		assert.doesNotMatch(ctx.messages[0]!.content, /second 502/u);
		assert.match(ctx.messages[0]!.content, /重跑成功/u);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("11. drive 关闭时后台完成只推 delta：不掺自动推进提示，details 仍是单条 delta", async () => {
	const { runtime, compatibility, ctx } = await setup(() => true);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: 只有 delta\n</report>"];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
		await waitFor(() => ctx.messages.length === 1, "single delta");
		assert.equal(ctx.messages.length, 1, "一条完成只推一条消息");
		assert.deepEqual(Object.keys(ctx.messages[0]!.details as object), ["delta"], "details 只有 delta");
		assert.match(ctx.messages[0]!.content, /execution\/task-a -> SUBMITTED/u);
		// 自动推进的提示只在 drive 开着时出现；关闭时不得混进完成通知。
		assert.doesNotMatch(ctx.messages[0]!.content, /本波|批量待验|自动推进已暂停/u);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("12. 并行完成合并成一条 follow-up：条数与逐条顺序都按派发先后", async () => {
	let idle = false;
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => ({
		prepare: async () => ({ opened: true, team: "default", members: 2 }),
		syncRoster: () => {},
		attachMember: () => ({ write: () => {}, close: () => {} }),
		updateMember: () => {},
		closeMember: () => {},
		publishCommunication: () => {},
		publishChannelPost: () => {},
		shutdown: async () => {},
	} as any));
	const ctx = makeCtx({ isIdle: () => idle });
	await runtime.execute({
		action: "plan",
		plan: {
			team: "default",
			members: [
				{ id: "coder-a", role: "实现 A", kind: "coder", instructions: "只改 src/a" },
				{ id: "coder-b", role: "实现 B", kind: "coder", instructions: "只改 src/b" },
			],
			tasks: [
				{ id: "task-a", memberId: "coder-a", objective: "做 A", ownedPaths: ["src/a"], acceptance: ["A 通过"] },
				{ id: "task-b", memberId: "coder-b", objective: "做 B", ownedPaths: ["src/b"], acceptance: ["B 通过"] },
			],
			acceptance: ["全部通过"],
		},
	}, ctx);
	compatibility.outputsByMember["coder-a"] = ["<report>\nstatus: SUBMITTED\nsummary: A 完成\n</report>"];
	compatibility.outputsByMember["coder-b"] = ["<report>\nstatus: SUBMITTED\nsummary: B 完成\n</report>"];
	try {
		// Leader 忙：两条完成都只入队，最后一次 flush 才能确定性地看到合并结果。
		await runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"], background: true }, ctx);
		await waitFor(
			() => hasQueuedSignature(runtime, ":task-a:1:SUBMITTED:") && hasQueuedSignature(runtime, ":task-b:1:SUBMITTED:"),
			"both completions queued",
		);
		assert.equal(ctx.messages.length, 0, "忙时不推送");
		idle = true;
		runtime.flushParentCompletions(ctx);
		assert.equal(ctx.messages.length, 1, "同一次 flush 合并成一条 follow-up");
		const details = ctx.messages[0]!.details as { completions?: Array<{ delta?: { changed?: { id?: string } } }> };
		assert.equal(details.completions?.length, 2, "两条完成各占一项，不合并也不丢失");
		// 并发落定的先后本身不确定：能锁的是“同一 flush 内条数不丢不并、正文顺序与 details 顺序一致”。
		const detailOrder = details.completions?.map((entry) => entry.delta?.changed?.id) ?? [];
		assert.deepEqual([...detailOrder].sort(), ["task-a", "task-b"], "两条完成各占一项");
		const textOrder = detailOrder.map((id) => ctx.messages[0]!.content.indexOf(`execution/${id}`));
		assert.ok(textOrder.every((index) => index >= 0), "两条 delta 都在正文里");
		const sorted = [...textOrder].sort((left, right) => left - right);
		assert.deepEqual(textOrder, sorted, "正文顺序与 details 顺序逐条一致");
	} finally {
		await runtime.shutdown(ctx);
	}
});
