import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { RpcClientLike, RpcStats } from "./compat.ts";
import { CHANNEL_EXTENSION_ENV, CHANNEL_TOKEN_HEADER } from "./channel-protocol.ts";
import {
	assistantMessageUsage,
	type CompatibilityPort,
	type PlanInput,
	type RuntimeContext,
	TeamRuntime,
	usageRemainder,
} from "./runtime.ts";
import {
	applyMirror,
	type DashboardEvent,
	type DashboardMemberHandle,
	type DashboardMemberSpec,
	type DashboardMemberState,
	wireEvent,
	type TeamDashboard,
} from "./web-dashboard.ts";

const NOW = "2026-08-01T00:00:00.000Z";
const CONTEXT_USAGE = { tokens: 12_345, contextWindow: 200_000, percent: 6.1725 };
const USAGE_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const;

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

/** 一次 assistant message 自带的用量；cost 既支持 pi 的 { total }，也支持裸数字。 */
interface UsagePayload {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number | { total: number };
}

interface StatsDrift {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

function executionReport(taskId: string): string {
	return `Execution body.\n${JSON.stringify({ agent_team_report: { type: "execution", taskId, status: "SUBMITTED", summary: "execution summary", evidence: [], requests: [] } })}`;
}

function payloadCost(usage: UsagePayload): number {
	return typeof usage.cost === "number" ? usage.cost : usage.cost.total;
}

class FakeClient implements RpcClientLike {
	promptCalls: string[] = [];
	listeners = new Set<(event: any) => void>();
	stateThinkingLevel = "medium";
	readonly memberId: string;
	readonly sessionId: string;
	readonly stateModel: string;
	// 下一次 prompt 里逐条 assistant message 的用量。空数组 = 消息不带 usage（旧假客户端）。
	turnUsages: UsagePayload[] = [];
	// 只出现在收尾统计里的非 assistant 用量（工具结果/压缩），只能靠补差事件补齐。
	drift: StatsDrift = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	private outputs: string[];
	private assistantMessages = 0;
	private tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	private cost = 0;
	private lastText: string | null = null;

	constructor(memberId: string, sessionId: string, stateModel: string, outputs: string[]) {
		this.memberId = memberId;
		this.sessionId = sessionId;
		this.stateModel = stateModel;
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
		const text = this.outputs.length > 1 ? this.outputs.shift()! : (this.outputs[0] ?? "no report");
		const slash = this.stateModel.indexOf("/");
		const batches: Array<UsagePayload | undefined> = this.turnUsages.length ? this.turnUsages : [undefined];
		batches.forEach((usage, index) => {
			this.assistantMessages += 1;
			if (usage) {
				this.tokens.input += usage.input;
				this.tokens.output += usage.output;
				this.tokens.cacheRead += usage.cacheRead;
				this.tokens.cacheWrite += usage.cacheWrite;
				this.cost += payloadCost(usage);
			}
			const last = index === batches.length - 1;
			this.lastText = last ? text : "working on it";
			this.emit({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: this.lastText }],
					provider: this.stateModel.slice(0, slash),
					model: this.stateModel.slice(slash + 1),
					stopReason: "stop",
					...(usage ? { usage } : {}),
				},
			});
		});
		this.tokens.input += this.drift.input;
		this.tokens.output += this.drift.output;
		this.tokens.cacheRead += this.drift.cacheRead;
		this.tokens.cacheWrite += this.drift.cacheWrite;
		this.cost += this.drift.cost;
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
		return {
			sessionId: this.sessionId,
			sessionName: `team:default/${this.sessionId}`,
			model: this.stateModel,
			thinkingLevel: this.stateThinkingLevel,
		};
	}
	async setSessionName(): Promise<void> {}
	async getSessionStats(): Promise<RpcStats> {
		return {
			assistantMessages: this.assistantMessages,
			tokens: { ...this.tokens },
			cost: this.cost,
			contextUsage: { ...CONTEXT_USAGE },
		};
	}
	async getLastAssistantText(): Promise<string | null> {
		return this.assistantMessages > 0 ? this.lastText : null;
	}
	async compact(): Promise<any> {
		return { summary: "", firstKeptEntryId: "", tokensBefore: 0, estimatedTokensAfter: 0 };
	}
	async setAutoCompaction(): Promise<void> {}
	emit(event: any): void {
		for (const listener of this.listeners) listener(event);
	}
}

class FakeCompatibility implements CompatibilityPort {
	clients = new Map<string, FakeClient>();
	membersSeen: any[] = [];
	outputsByMember: Record<string, string[]> = {};
	configure?: (client: FakeClient, memberId: string) => void;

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
		);
		this.configure?.(client, member.id);
		this.clients.set(member.id, client);
		return { client, cleanupPrompt: async () => undefined };
	}
	client(memberId: string): FakeClient {
		const client = this.clients.get(memberId);
		if (!client) throw new Error(`No client was created for ${memberId}.`);
		return client;
	}
}

/** 只记录事件的 Dashboard 替身：prepare 建视图，writeMemberEvent 走同一份事件表。 */
class FakeDashboard implements TeamDashboard {
	readonly events = new Map<string, DashboardEvent[]>();

	async prepare(members: readonly DashboardMemberSpec[]): Promise<Map<string, DashboardMemberHandle>> {
		const views = new Map<string, DashboardMemberHandle>();
		for (const spec of members) {
			const key = `${spec.team}\u0000${spec.id}`;
			if (!this.events.has(key)) this.events.set(key, []);
			views.set(key, {
				closed: new Promise(() => undefined),
				write: (event: DashboardEvent) => {
					this.events.get(key)!.push(event);
				},
				isOpen: () => true,
			});
		}
		return views;
	}

	writeMemberEvent(team: string, id: string, event: DashboardEvent): void {
		this.events.get(`${team}\u0000${id}`)?.push(event);
	}

	status(): { visibility: "VISIBLE" } {
		return { visibility: "VISIBLE" };
	}

	async closeMember(): Promise<void> {}
	updateMember(): void {}
	async shutdown(): Promise<void> {}

	usageEvents(team: string, id: string): Array<Extract<DashboardEvent, { type: "usage" }>> {
		return (this.events.get(`${team}\u0000${id}`) ?? []).filter(
			(event): event is Extract<DashboardEvent, { type: "usage" }> => event.type === "usage",
		);
	}
}

function mirrorState(): DashboardMemberState {
	return {
		task: "",
		assistant: "",
		assistantStarted: false,
		activities: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		status: "APPROVED",
		startedAt: 0,
	};
}

function totalsOf(state: DashboardMemberState): Record<string, number> {
	return Object.fromEntries(USAGE_KEYS.map((key) => [key, state.usage[key]]));
}

let sharedCwd: string | undefined;
function isolatedCwd(): string {
	sharedCwd ??= mkdtempSync(join(tmpdir(), "pi-agent-team-live-usage-"));
	return sharedCwd;
}
after(async () => {
	if (sharedCwd) await rm(sharedCwd, { recursive: true, force: true });
});

function context(): RuntimeContext & { snapshots: any[] } {
	const snapshots: any[] = [];
	return {
		cwd: isolatedCwd(),
		mode: "rpc",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		hasUI: true,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: (snapshot) => snapshots.push(structuredClone(snapshot)),
		snapshots,
	};
}

async function registered(dashboard: FakeDashboard, configure?: (client: FakeClient, memberId: string) => void): Promise<{
	runtime: TeamRuntime;
	compatibility: FakeCompatibility;
	ctx: RuntimeContext & { snapshots: any[] };
}> {
	const compatibility = new FakeCompatibility();
	compatibility.configure = configure;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard);
	const ctx = context();
	await runtime.execute({ action: "set-auto", auto: true }, ctx);
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	return { runtime, compatibility, ctx };
}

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

// ---------------------------------------------------------------------------
// (1) 派发回合：逐条 live 增量 + 收尾补差
// ---------------------------------------------------------------------------

test("a dispatch round streams live usage increments and settles with the remainder", async () => {
	const dashboard = new FakeDashboard();
	const first: UsagePayload = { input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: { total: 0.25 } };
	const second: UsagePayload = { input: 8, output: 6, cacheRead: 3, cacheWrite: 1, cost: 0.5 };
	const drift: StatsDrift = { input: 5, output: 2, cacheRead: 1, cacheWrite: 1, cost: 0.25 };
	const { runtime, compatibility, ctx } = await registered(dashboard, (client, memberId) => {
		if (memberId !== "coder-a") return;
		client.turnUsages = [first, second];
		client.drift = drift;
	});
	compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);

		const usageEvents = dashboard.usageEvents("default", "coder-a");
		const live = usageEvents.filter((event) => event.live === true);
		const settle = usageEvents.filter((event) => event.live === undefined);
		assert.equal(live.length, 2, "一条 assistant message 一条 live 事件");
		assert.equal(settle.length, 1, "收尾只有一条补差事件");

		// live 事件带的是单条消息的增量，turns 固定 1；cost 取 pi 的 usage.cost.total。
		assert.deepEqual(live[0].usage, {
			input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.25, turns: 1,
		});
		assert.deepEqual(live[1].usage, {
			input: 8, output: 6, cacheRead: 3, cacheWrite: 1, cost: 0.5, turns: 1,
		});

		// 补差 = 本轮 usageDelta − 已推 live：只剩工具/压缩那一份，且不带 live 标记。
		assert.equal("live" in settle[0], false, "补差事件不带 live");
		assert.deepEqual(
			Object.fromEntries(USAGE_KEYS.map((key) => [key, settle[0].usage[key]])),
			{ input: 5, output: 2, cacheRead: 1, cacheWrite: 1, cost: 0.25, turns: 0 },
		);
		assert.equal(settle[0].usage.contextWindow, CONTEXT_USAGE.contextWindow);
		assert.equal(settle[0].usage.contextTokens, CONTEXT_USAGE.tokens);
		assert.equal(settle[0].usage.contextPercent, CONTEXT_USAGE.percent);

		// 逐条喂进镜像：累计值单调不减，最后正好等于本轮 usageDelta。
		const mirror = mirrorState();
		const snapshots: Array<Record<string, number>> = [];
		for (const event of usageEvents) {
			applyMirror(mirror, event);
			snapshots.push(totalsOf(mirror));
		}
		for (let index = 1; index < snapshots.length; index++) {
			for (const key of USAGE_KEYS) {
				assert.ok(snapshots[index][key] >= snapshots[index - 1][key], `第 ${index} 条事件后 ${key} 不得下降`);
			}
		}
		const stats = await compatibility.client("coder-a").getSessionStats();
		assert.deepEqual(totalsOf(mirror), {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			cost: stats.cost,
			turns: stats.assistantMessages,
		});

		// 只有 live 事件覆盖 lastPrompt：最后一条 live 增量之后，补差事件不动它。
		assert.deepEqual(mirror.usage.lastPrompt, { input: 8, cacheRead: 3, cacheWrite: 1 });

		// 回归：live 增量只改数字，不得把已收到的上下文快照清掉。
		applyMirror(mirror, { type: "usage", live: true, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } });
		assert.equal(mirror.usage.contextWindow, CONTEXT_USAGE.contextWindow);
		assert.equal(mirror.usage.contextTokens, CONTEXT_USAGE.tokens);
		assert.equal(mirror.usage.contextPercent, CONTEXT_USAGE.percent);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("an assistant message without usage produces no live event; the round is one remainder", async () => {
	const dashboard = new FakeDashboard();
	const { runtime, compatibility, ctx } = await registered(dashboard, (client, memberId) => {
		if (memberId === "coder-a") client.drift = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 };
	});
	compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
	try {
		await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);

		const usageEvents = dashboard.usageEvents("default", "coder-a");
		assert.equal(usageEvents.filter((event) => event.live === true).length, 0, "没有 usage 就不推 live");
		assert.equal(usageEvents.length, 1);
		assert.deepEqual(
			Object.fromEntries(USAGE_KEYS.map((key) => [key, usageEvents[0].usage[key]])),
			{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			"零 live 时补差就是本轮全额",
		);
		const mirror = mirrorState();
		applyMirror(mirror, usageEvents[0]);
		assert.deepEqual(totalsOf(mirror), { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		assert.equal(mirror.usage.lastPrompt, undefined, "补差事件不写 lastPrompt");
	} finally {
		await runtime.shutdown(ctx);
	}
});

// ---------------------------------------------------------------------------
// (2) 同伴回答回合：同样逐条 live 增量 + 收尾补差
// ---------------------------------------------------------------------------

test("a chat turn also streams live usage and reconciles at settle", async () => {
	await withPeerExtension(async () => {
		const dashboard = new FakeDashboard();
		const answerUsages: UsagePayload[] = [
			{ input: 9, output: 3, cacheRead: 1, cacheWrite: 0, cost: { total: 0.125 } },
			{ input: 7, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.125 },
		];
		const { runtime, compatibility, ctx } = await registered(dashboard, (client, memberId) => {
			if (memberId !== "coder-a") return;
			client.turnUsages = answerUsages;
			client.drift = { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, cost: 0.25 };
		});
		compatibility.outputsByMember["coder-a"] = [executionReport("task-a")];
		compatibility.outputsByMember["coder-b"] = [executionReport("task-b")];
		try {
			await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
			await runtime.execute({ action: "run", taskId: "task-b", background: false }, ctx);
			const before = await compatibility.client("coder-a").getSessionStats();
			dashboard.events.set("default\u0000coder-a", []);

			const sent = await post(peerOf(compatibility, "coder-b"), { action: "post", text: "@coder-a 为什么构建慢？" });
			assert.equal(sent.status, 200);
			assert.deepEqual(sent.body.data.mentions, ["coder-a"], "发帖按提及唤醒空闲成员");

			await waitFor(
				() => dashboard.usageEvents("default", "coder-a").some((event) => event.live === undefined),
				"chat turn settle usage",
			);
			const usageEvents = dashboard.usageEvents("default", "coder-a");
			const live = usageEvents.filter((event) => event.live === true);
			const settle = usageEvents.filter((event) => event.live === undefined);
			assert.equal(live.length, 2, "回答回合同样逐条推 live");
			assert.equal(live[0].usage.turns, 1);
			assert.equal(settle.length, 1);

			const mirror = mirrorState();
			for (const event of usageEvents) applyMirror(mirror, event);
			const after = await compatibility.client("coder-a").getSessionStats();
			assert.deepEqual(totalsOf(mirror), {
				input: after.tokens.input - before.tokens.input,
				output: after.tokens.output - before.tokens.output,
				cacheRead: after.tokens.cacheRead - before.tokens.cacheRead,
				cacheWrite: after.tokens.cacheWrite - before.tokens.cacheWrite,
				cost: after.cost - before.cost,
				turns: after.assistantMessages - before.assistantMessages,
			});
			assert.deepEqual(mirror.usage.lastPrompt, { input: 7, cacheRead: 2, cacheWrite: 1 });
		} finally {
			await runtime.shutdown(ctx);
		}
	});
});

// ---------------------------------------------------------------------------
// (3) 镜像与 SSE 两端都透传 live / lastPrompt
// ---------------------------------------------------------------------------

test("the dashboard mirror keeps lastPrompt across a non-live settle event", () => {
	const mirror = mirrorState();
	applyMirror(mirror, {
		type: "usage",
		live: true,
		usage: { input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.25, turns: 1 },
	});
	assert.deepEqual(mirror.usage.lastPrompt, { input: 12, cacheRead: 2, cacheWrite: 1 });
	assert.deepEqual(totalsOf(mirror), { input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.25, turns: 1 });

	// 补差只加累计量，既不覆盖也不清除 lastPrompt。
	applyMirror(mirror, {
		type: "usage",
		usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 1, cost: 0.25, turns: 0, contextWindow: 200_000, contextTokens: 12_345, contextPercent: 6.1725 },
	});
	assert.deepEqual(mirror.usage.lastPrompt, { input: 12, cacheRead: 2, cacheWrite: 1 });
	assert.deepEqual(totalsOf(mirror), { input: 17, output: 6, cacheRead: 3, cacheWrite: 2, cost: 0.5, turns: 1 });
	assert.equal(mirror.usage.contextWindow, 200_000);
	assert.equal(mirror.usage.contextTokens, 12_345);
	assert.equal(mirror.usage.contextPercent, 6.1725);
});

test("the wire event carries live and lastPrompt to the browser", () => {
	const live = wireEvent({
		type: "usage",
		live: true,
		usage: { input: 8, output: 6, cacheRead: 3, cacheWrite: 1, cost: 0.5, turns: 1, lastPrompt: { input: 8, cacheRead: 3, cacheWrite: 1 } },
	});
	assert.equal(live.type, "usage");
	if (live.type !== "usage") return;
	assert.equal(live.live, true);
	assert.deepEqual(live.usage.lastPrompt, { input: 8, cacheRead: 3, cacheWrite: 1 });

	const settle = wireEvent({
		type: "usage",
		usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 1, cost: 0.25, turns: 0, contextWindow: 200_000, contextTokens: 12_345, contextPercent: 6.1725 },
	});
	if (settle.type !== "usage") return;
	assert.equal(settle.live, undefined, "补差不冒充 live");
	assert.equal(settle.usage.lastPrompt, undefined);
	assert.equal(settle.usage.contextWindow, 200_000);
});

// ---------------------------------------------------------------------------
// (4) 纯函数：增量解析与补差
// ---------------------------------------------------------------------------

test("assistantMessageUsage reads cost.total, a plain cost number, and reports no delta for empty usage", () => {
	assert.deepEqual(
		assistantMessageUsage({ role: "assistant", usage: { input: 3, output: 4, cacheRead: 1, cacheWrite: 2, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } } }),
		{ input: 3, output: 4, cacheRead: 1, cacheWrite: 2, cost: 0.3, turns: 1 },
	);
	assert.deepEqual(
		assistantMessageUsage({ role: "assistant", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.5 } }),
		{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.5, turns: 1 },
	);
	assert.equal(assistantMessageUsage({ role: "assistant" }), undefined, "缺 usage 不是增量");
	assert.equal(assistantMessageUsage({ role: "assistant", usage: {} }), undefined, "零差值不推 live");
	assert.equal(
		assistantMessageUsage({ role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }),
		undefined,
	);
	assert.equal(assistantMessageUsage({ role: "toolResult", usage: { input: 1, output: 1 } }), undefined, "只认 assistant");
});

test("usageRemainder never goes negative and closes the round exactly", () => {
	const final = { input: 20, output: 10, cacheRead: 5, cacheWrite: 2, cost: 0.75, turns: 2 };
	assert.deepEqual(usageRemainder(final, { input: 20, output: 10, cacheRead: 5, cacheWrite: 2, cost: 0.75, turns: 2 }), {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0,
	});
	assert.deepEqual(usageRemainder(final, { input: 12, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.25, turns: 1 }), {
		input: 8, output: 6, cacheRead: 3, cacheWrite: 1, cost: 0.5, turns: 1,
	});
	// live 超出本轮总额（异常 provider）时按 0 收口，不退成负数。
	assert.deepEqual(usageRemainder(final, { input: 99, output: 99, cacheRead: 99, cacheWrite: 99, cost: 9, turns: 9 }), {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0,
	});
});
