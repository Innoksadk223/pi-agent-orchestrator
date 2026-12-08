import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import agentOrchestrator, {
	AGENT_TEAM_TOOL_NAME,
	BRANCH_SWITCH_BLOCKED,
	TEAM_SUBCOMMANDS,
	TOOL_SEARCH_TOOL_NAME,
	activateTools,
	createTeamArgumentCompletions,
	parseTeamCommand,
	registerBranchSwitchGuard,
	runTeamSubcommand,
	teamArgumentCompletions,
	type TeamCommandRuntime,
} from "./index.ts";
import type { CompatibilityPort, PlanInput, RuntimeContext, TeamState } from "./runtime.ts";
import { STATE_ENTRY_TYPE, TeamRuntime } from "./runtime.ts";
import { AgentTeamParams } from "./schema.ts";
import { Value } from "typebox/value";

const NOW = "2026-08-01T00:00:00.000Z";

const PLAN: PlanInput = {
	members: [
		{ id: "coder", kind: "coder", role: "实现", instructions: "实现任务。" },
		{ id: "reviewer", kind: "reviewer", role: "只读评审", instructions: "只读评审。", tools: ["read"] },
	],
	reviewerId: "reviewer",
	tasks: [{ id: "task", memberId: "coder", objective: "实现。", ownedPaths: ["src/a"], acceptance: ["完成"] }],
	acceptance: ["整体验收"],
};

let sharedCwd: string | undefined;
function isolatedCwd(): string {
	sharedCwd ??= mkdtempSync(join(tmpdir(), "pi-agent-team-slash-"));
	return sharedCwd;
}
after(async () => {
	if (sharedCwd) await rm(sharedCwd, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 假的 ExtensionAPI：只记录注册、事件与 active tools，不启动任何 runtime。
// ---------------------------------------------------------------------------

interface FakeApi {
	api: any;
	tools: Map<string, any>;
	commands: Map<string, any>;
	events: Map<string, Array<(event: any, ctx: any) => unknown>>;
	active: string[];
	setActiveCalls: string[][];
	/** 只读计数：确认 session_tree / 查询命令没有写 TeamState 或惊动成员。 */
	counters: { append: number; sendMessage: number };
}

function fakeApi(initialActive: string[] = ["read", "bash"], knownNames?: string[]): FakeApi {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const events = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const active = [...initialActive];
	const setActiveCalls: string[][] = [];
	const counters = { append: 0, sendMessage: 0 };
	const known = new Set(knownNames ?? ["read", "bash", TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME]);
	const api = {
		on(name: string, handler: (event: any, ctx: any) => unknown) {
			events.set(name, [...(events.get(name) ?? []), handler]);
		},
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand(name: string, definition: any) {
			commands.set(name, definition);
		},
		getActiveTools: () => [...active],
		getAllTools: () => [...known].map((name) => ({ name })),
		setActiveTools(names: string[]) {
			setActiveCalls.push([...names]);
			active.length = 0;
			active.push(...names.filter((name) => known.has(name)));
		},
		appendEntry: () => {
			counters.append++;
		},
		sendMessage: () => {
			counters.sendMessage++;
		},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	};
	return { api, tools, commands, events, active, setActiveCalls, counters };
}

interface FakeContext {
	ctx: any;
	notices: Array<{ text: string; level: string }>;
	/** /tree 切换后同一会话看到的分支会变。 */
	setBranch(branch: unknown[]): void;
}

function fakeContext(branch: unknown[] = []): FakeContext {
	const notices: Array<{ text: string; level: string }> = [];
	let currentBranch = branch;
	return {
		notices,
		setBranch(next: unknown[]) {
			currentBranch = next;
		},
		ctx: {
			cwd: isolatedCwd(),
			mode: "tui",
			model: { provider: "test", id: "model" },
			thinkingLevel: "medium",
			hasUI: true,
			isProjectTrusted: () => true,
			isIdle: () => true,
			sessionManager: {
				getSessionFile: () => join(isolatedCwd(), "session.jsonl"),
				getBranch: () => currentBranch,
			},
			modelRegistry: { getAvailable: () => [] },
			ui: {
				notify(text: string, level?: "info" | "warning" | "error") {
					notices.push({ text, level: level ?? "info" });
				},
			},
		},
	};
}

async function startSession(harness: FakeApi, ctx: any): Promise<void> {
	for (const handler of harness.events.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
}

/** 只触发指定事件（例如 session_tree），不重放 session_start。 */
async function emitEvent(harness: FakeApi, name: string, ctx: any, event: any): Promise<void> {
	for (const handler of harness.events.get(name) ?? []) await handler(event, ctx);
}

/** 与 emitEvent 相同，但收集每个 handler 的返回值（session_before_tree 的 cancel 需要）。 */
async function emitEventResults(harness: FakeApi, name: string, ctx: any, event: any): Promise<unknown[]> {
	const results: unknown[] = [];
	for (const handler of harness.events.get(name) ?? []) results.push(await handler(event, ctx));
	return results;
}

/** 测试进程本身可能运行在成员 child 里（PI_AGENT_TEAM_MEMBER=1）：只在注册量布时模拟 Leader。 */
function asLeader<T>(body: () => T): T {
	const previous = process.env.PI_AGENT_TEAM_MEMBER;
	delete process.env.PI_AGENT_TEAM_MEMBER;
	try {
		return body();
	} finally {
		if (previous === undefined) delete process.env.PI_AGENT_TEAM_MEMBER;
		else process.env.PI_AGENT_TEAM_MEMBER = previous;
	}
}

/** 造一份真实可迁移的 TeamState：只有 plan 会写 configHash，手写快照会过不了迁移校验。 */
async function seedState(): Promise<TeamState> {
	const compatibility = {
		async featureCheck() {
			return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
		},
		async ensureCompatible() {
			return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
		},
		async doctor() {
			return { ok: true, code: "DOCTOR_OK", message: "ok", doctorRequired: false };
		},
		async createMemberClient() {
			throw new Error("seed plan must never create a child");
		},
	} as unknown as CompatibilityPort;
	const runtime = new TeamRuntime(compatibility, () => NOW);
	const ctx = {
		cwd: isolatedCwd(),
		mode: "json",
		hasUI: false,
		parentPersisted: true,
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: () => undefined,
	} as unknown as RuntimeContext;
	await runtime.execute({ action: "set-auto", auto: true }, ctx);
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	return runtime.getState();
}

// ---------------------------------------------------------------------------
// 分支隔离用的最小 RPC 假件：A 可挂起不 settle，B 可同步 settle。
// ---------------------------------------------------------------------------

class IsolationClient {
	readonly listeners = new Set<(event: any) => void>();
	readonly promptCalls: string[] = [];
	readonly memberId: string;
	readonly sessionId: string;
	readonly model: string;
	private readonly autoSettle: boolean;
	assistantMessages = 0;
	lastText: string | null = null;
	stopCalls = 0;
	stopDelayMs = 0;
	stopReject = false;
	statsCalls = 0;
	statsGate?: Promise<void>;
	onStatsBlocked?: () => void;
	constructor(memberId: string, sessionId: string, model: string, autoSettle: boolean) {
		this.memberId = memberId;
		this.sessionId = sessionId;
		this.model = model;
		this.autoSettle = autoSettle;
	}
	async start(): Promise<void> {}
	async stop(): Promise<void> {
		this.stopCalls += 1;
		if (this.stopDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.stopDelayMs));
		if (this.stopReject) throw new Error("stop failed");
	}
	onEvent(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async prompt(message: string, options?: { preflightResult?: (success: boolean) => void }): Promise<void> {
		this.promptCalls.push(message);
		options?.preflightResult?.(true);
		if (this.autoSettle) this.settle("B done");
	}
	private emit(event: any): void {
		for (const listener of [...this.listeners]) listener(event);
	}
	settle(body: string): void {
		if (this.assistantMessages > 0) return;
		this.assistantMessages = 1;
		this.lastText = `${body}\n${JSON.stringify({ agent_team_report: { type: "execution", taskId: "task", status: "SUBMITTED", summary: "late", evidence: [], requests: [] } })}`;
		const slash = this.model.indexOf("/");
		this.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: this.lastText }],
				provider: this.model.slice(0, slash),
				model: this.model.slice(slash + 1),
				stopReason: "stop",
			},
		});
		this.emit({ type: "agent_settled" });
	}
	async waitForIdle(): Promise<void> {}
	async abort(): Promise<void> {
		this.settle("aborted");
	}
	async steer(): Promise<void> {}
	async setModel(): Promise<unknown> {
		return {};
	}
	async setThinkingLevel(): Promise<void> {}
	async getState(): Promise<any> {
		return {
			sessionId: this.sessionId,
			sessionName: `team:default/${this.memberId}`,
			model: this.model,
			thinkingLevel: "medium",
		};
	}
	async setSessionName(): Promise<void> {}
	async getSessionStats(): Promise<any> {
		this.statsCalls += 1;
		// 第一次在 prompt 前，第二次在收尾；测试用 gate 卡住收尾 RPC。
		if (this.statsCalls >= 2 && this.statsGate) {
			this.onStatsBlocked?.();
			await this.statsGate;
		}
		return {
			assistantMessages: this.assistantMessages,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			cost: 0,
		};
	}
	async getLastAssistantText(): Promise<string | null> {
		return this.assistantMessages > 0 ? this.lastText : null;
	}
	async compact(): Promise<any> {
		return { summary: "", firstKeptEntryId: "", tokensBefore: 0 };
	}
	async setAutoCompaction(): Promise<void> {}
}

class IsolationCompatibility {
	readonly clients: IsolationClient[] = [];
	autoSettle = false;
	statsGate?: Promise<void>;
	onStatsBlocked?: () => void;
	async featureCheck() {
		return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
	}
	async ensureCompatible() {
		return { ok: true, code: "COMPATIBLE", message: "ok", doctorRequired: false };
	}
	async doctor() {
		return { ok: true, code: "DOCTOR_OK", message: "ok", doctorRequired: false };
	}
	async createMemberClient(member: any) {
		const client = new IsolationClient(
			member.id,
			member.sessionId,
			`${member.model.provider}/${member.model.id}`,
			this.autoSettle,
		);
		this.clients.push(client);
		client.statsGate = this.statsGate;
		client.onStatsBlocked = this.onStatsBlocked;
		return { client, cleanupPrompt: async () => undefined };
	}
}

class IsolationDashboard {
	readonly writes: any[] = [];
	prepares = 0;
	private readonly handle = {
		closed: new Promise<never>(() => undefined),
		isOpen: () => true,
		write: (event: any) => {
			this.writes.push(event);
		},
	};
	async prepare(members: readonly any[]): Promise<Map<string, any>> {
		this.prepares += 1;
		return new Map(members.map((member) => [`${member.team}\u0000${member.id}`, this.handle]));
	}
	status() {
		return { visibility: "VISIBLE" as const };
	}
	async closeMember(): Promise<void> {}
	updateMember(): void {}
	async shutdown(): Promise<void> {}
}

function withSecondTeam(state: TeamState): TeamState {
	const clone = structuredClone(state);
	const source = clone.teams.default!;
	const other = structuredClone(source);
	other.id = "other";
	for (const member of Object.values(other.members)) member.team = "other";
	clone.teams.other = other;
	return clone;
}

function isolationContext(messages: any[], snapshots: TeamState[]): RuntimeContext {
	return {
		cwd: isolatedCwd(),
		mode: "json",
		hasUI: false,
		parentPersisted: true,
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: (snapshot) => snapshots.push(structuredClone(snapshot)),
		sendParentMessage: (message) => messages.push(message),
	} as unknown as RuntimeContext;
}

function stubRuntime() {
	const calls = {
		execute: [] as any[],
		doctor: 0,
		open: [] as string[],
		failExecute: false,
		openWarning: undefined as string | undefined,
		autoApprove: true,
	};
	const runtime: TeamCommandRuntime = {
		autoApproveEnabled: () => calls.autoApprove,
		async execute(params) {
			if (calls.failExecute) throw new Error("boom");
			calls.execute.push(structuredClone(params));
			return { content: [{ text: `executed ${params.action}` }] };
		},
		async doctor() {
			calls.doctor++;
			return { code: "DOCTOR_OK", message: "ok" };
		},
		async openDashboard(team) {
			calls.open.push(team);
			if (calls.openWarning) return { opened: false, team, members: 2, warning: calls.openWarning };
			return { opened: true, team, members: 2 };
		},
	};
	return { runtime, calls };
}

// ---------------------------------------------------------------------------
// (1) schema 瘦身：序列化预算与契约都不变
// ---------------------------------------------------------------------------

test("AgentTeamParams is under 5560 serialized chars with the same fields, requiredness, types and enums", () => {
	const serialized = JSON.stringify(AgentTeamParams);
	// 预算随新增的运行时契约上调：verify 的 verdict/fixPrompt、聊天板的 post/read（含 since/limit）；
	// 本轮为 timeout 补单位与下限说明（+56 字符），字段与枚举不增不减。
	assert.ok(serialized.length <= 5560, `AgentTeamParams ${serialized.length} 字符，超过 5560 预算`);
	const schema = JSON.parse(serialized);
	assert.deepEqual(schema.required, ["action"]);
	assert.deepEqual(Object.keys(schema.properties), [
		"action", "team", "member", "plan", "expectedRevision", "validateOnly",
		"taskId", "taskIds", "reviewRoundId", "verdict", "fixPrompt", "expertRoundId", "expertId", "objective",
		"full", "background", "timeout", "auto", "on", "message", "requestId", "answer", "since", "limit",
	]);
	assert.deepEqual(schema.properties.member.required, ["id"]);
	// reviewerId 可选：缺省时 Leader 用 verify 直接终裁。
	assert.deepEqual(schema.properties.plan.required, ["members", "tasks", "acceptance"]);
	assert.equal(schema.properties.plan.properties.members.minItems, 1, "单成员计划合法");
	assert.ok(schema.properties.plan.properties.reviewerId, "reviewerId 仍可显式提供");
	assert.deepEqual(schema.properties.plan.properties.members.items.required, ["id", "kind", "role", "instructions"]);
	assert.deepEqual(schema.properties.plan.properties.tasks.items.required, ["id", "memberId", "objective", "ownedPaths", "acceptance"]);
	assert.deepEqual(schema.properties.action.enum, [
		"plan", "run", "parallel", "review", "verify", "expert", "consult", "wait", "status", "stop", "kill", "cancel",
		"close", "set-model", "set-auto", "drive", "steer", "pause", "resume", "answer-request", "resolve-request",
		"post", "read",
	]);
	assert.deepEqual(schema.properties.plan.properties.members.items.properties.kind.enum, [
		"coder", "reviewer", "debugger", "product", "optimizer",
	]);
	assert.deepEqual(schema.properties.member.properties.thinking.enum, [
		"off", "minimal", "low", "medium", "high", "xhigh", "max",
	]);
	// 共享常量：两处 model/thinking 描述逐字一致，且压缩后都是短句。
	const memberModel = schema.properties.member.properties.model.description;
	const planModel = schema.properties.plan.properties.members.items.properties.model.description;
	assert.equal(memberModel, planModel, "model 描述必须共用同一份文案");
	assert.equal(
		schema.properties.member.properties.thinking.description,
		schema.properties.plan.properties.members.items.properties.thinking.description,
	);
	assert.ok(memberModel.length <= 90, `model 描述 ${memberModel.length} 字符仍偏长`);
	// Value.Parse 仍按原语义接受最小请求、拒绝缺字段。
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "status" }));
	assert.throws(() => Value.Parse(AgentTeamParams, {}));
	// Leader 直审的 transport 形状：verdict 枚举 + 可选 fixPrompt（跨字段规则在运行时校验）。
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "verify", taskId: "task-a", verdict: "VERIFIED" }));
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "verify", taskId: "task-a", verdict: "FIX_REQUIRED", fixPrompt: "修复" }));
	assert.throws(() => Value.Parse(AgentTeamParams, { action: "verify", taskId: "task-a", verdict: "MAYBE" }));
	// 批量验收与自动推进的 transport 形状。
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "verify", taskIds: ["task-a", "task-b"], verdict: "VERIFIED" }));
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "drive", on: true }));
	assert.throws(() => Value.Parse(AgentTeamParams, { action: "drive", on: "yes" }));
});

// ---------------------------------------------------------------------------
// (2) 按需加载：deferred 注册、Leader 激活 tool_search、恢复即声明
// ---------------------------------------------------------------------------

test("a new leader session declares tool_search but not agent_team", async () => {
	const harness = fakeApi();
	asLeader(() => agentOrchestrator(harness.api));
	const tool = harness.tools.get(AGENT_TEAM_TOOL_NAME);
	assert.ok(tool, "agent_team 必须完成注册");
	assert.equal(tool.exposure, "deferred", "agent_team 必须以 deferred 暴露");
	assert.equal(tool.parameters, AgentTeamParams);

	const { ctx } = fakeContext();
	await startSession(harness, ctx);
	assert.ok(harness.active.includes(TOOL_SEARCH_TOOL_NAME), "Leader 会话必须激活内置 tool_search");
	assert.equal(harness.active.includes(AGENT_TEAM_TOOL_NAME), false, "新会话不得直接声明 agent_team");
	assert.deepEqual(harness.setActiveCalls.at(-1), ["read", "bash", TOOL_SEARCH_TOOL_NAME]);
	assert.ok(harness.events.has("session_before_tree"), "必须注册分支切换守卫");
});

test("restoring a branch with an existing TeamState declares agent_team without another search", async () => {
	const state = await seedState();
	const harness = fakeApi();
	asLeader(() => agentOrchestrator(harness.api));
	const { ctx } = fakeContext([{ type: "custom", customType: STATE_ENTRY_TYPE, data: state }]);
	await startSession(harness, ctx);
	assert.ok(harness.active.includes(TOOL_SEARCH_TOOL_NAME));
	assert.ok(harness.active.includes(AGENT_TEAM_TOOL_NAME), "恢复出既有 TeamState 时直接声明 agent_team");
});

test("session_tree follows the selected branch and declares agent_team without replaying session_start", async () => {
	const state = await seedState();
	const harness = fakeApi();
	asLeader(() => agentOrchestrator(harness.api));
	const { ctx, notices, setBranch } = fakeContext();
	await startSession(harness, ctx);
	assert.equal(harness.active.includes(AGENT_TEAM_TOOL_NAME), false, "起始分支没有 TeamState");
	const writesBefore = harness.counters.append;

	// /tree 切到含 TeamState 的分支：只触发 session_tree，不重放 session_start。
	// 模拟 Pi 已把该分支的旧 loadout 恢复为不含 tool_search 的集合。
	setBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: state }]);
	harness.active.length = 0;
	harness.active.push("read");
	const writesBeforeStateTree = harness.setActiveCalls.length;
	await emitEvent(harness, "session_tree", ctx, { type: "session_tree", newLeafId: "leaf-state", oldLeafId: "leaf-empty" });
	assert.deepEqual(harness.active, ["read", TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME], "session_tree 补回 tool_search 与 agent_team");
	assert.equal(harness.setActiveCalls.length, writesBeforeStateTree + 2, "有 TeamState 时写两次 active tools");
	await harness.commands.get("team").handler("status", ctx);
	assert.match(notices.at(-1)?.text ?? "", /^Team default: members=2 planRevision=1/u, "status 读所选分支的 TeamState");
	assert.deepEqual(
		harness.commands.get("team").getArgumentCompletions("status ")?.map((item: any) => item.label),
		["default"],
		"注册的补全回调闭包 live runtime：team 名册立即生效",
	);
	assert.equal(harness.counters.append, writesBefore, "session_tree 不写 TeamState");
	assert.equal(harness.counters.sendMessage, 0, "session_tree 不派发、不唤醒成员");

	// 切回无 TeamState 的分支：status 跟着所选分支走，不再读上一个分支。
	setBranch([]);
	harness.active.length = 0;
	harness.active.push("read");
	const writesBeforeEmptyTree = harness.setActiveCalls.length;
	await emitEvent(harness, "session_tree", ctx, { type: "session_tree", newLeafId: "leaf-empty", oldLeafId: "leaf-state" });
	assert.deepEqual(harness.active, ["read", TOOL_SEARCH_TOOL_NAME], "无 TeamState 的旧分支仍能使用 tool_search");
	assert.equal(harness.setActiveCalls.length, writesBeforeEmptyTree + 1, "无 TeamState 时只补 tool_search");
	await harness.commands.get("team").handler("status", ctx);
	assert.match(notices.at(-1)?.text ?? "", /not registered in this session/u, "status 针对当前分支而非上个分支");
	assert.deepEqual(
		harness.commands.get("team").getArgumentCompletions("status ")?.map((item: any) => item.label),
		["status"],
		"空名册时补全回退到子命令本身",
	);
});

test("activateTools appends only missing names and reports the real active set", () => {
	const harness = fakeApi(["read", TOOL_SEARCH_TOOL_NAME]);
	assert.deepEqual(activateTools(harness.api, [TOOL_SEARCH_TOOL_NAME]), ["read", TOOL_SEARCH_TOOL_NAME]);
	assert.equal(harness.setActiveCalls.length, 0, "已激活时不写 active tools");
	assert.deepEqual(
		activateTools(harness.api, [TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME]),
		["read", TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME],
	);
	assert.deepEqual(harness.setActiveCalls, [["read", TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME]]);
	// Pi 会静默忽略未注册的工具名：返回值必须是重新读到的真实集合，而不是请求的数组。
	const ignoring = fakeApi(["read"], ["read"]);
	assert.deepEqual(activateTools(ignoring.api, [TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME]), ["read"]);
});

test("member children return before any registration and never activate tool_search", () => {
	const previous = process.env.PI_AGENT_TEAM_MEMBER;
	process.env.PI_AGENT_TEAM_MEMBER = "1";
	try {
		const harness = fakeApi();
		agentOrchestrator(harness.api);
		assert.equal(harness.tools.size, 0);
		assert.equal(harness.commands.size, 0);
		assert.equal(harness.events.size, 0);
		assert.equal(harness.setActiveCalls.length, 0);
		assert.deepEqual(harness.active, ["read", "bash"]);
	} finally {
		if (previous === undefined) delete process.env.PI_AGENT_TEAM_MEMBER;
		else process.env.PI_AGENT_TEAM_MEMBER = previous;
	}
});

test("session_before_tree blocks navigation while a run or pending report is unfinished", async () => {
	const busyApi = fakeApi();
	registerBranchSwitchGuard(busyApi.api, { hasUnfinishedWork: () => true });
	const busy = fakeContext();
	const busyResults = await emitEventResults(busyApi, "session_before_tree", busy.ctx, { type: "session_before_tree" });
	assert.deepEqual(busyResults, [{ cancel: true }], "有未收尾工作时必须取消导航");
	assert.equal(busy.notices.at(-1)?.text, BRANCH_SWITCH_BLOCKED);
	assert.equal(busy.notices.at(-1)?.level, "warning");

	const idleApi = fakeApi();
	registerBranchSwitchGuard(idleApi.api, { hasUnfinishedWork: () => false });
	const idle = fakeContext();
	const idleResults = await emitEventResults(idleApi, "session_before_tree", idle.ctx, { type: "session_before_tree" });
	assert.deepEqual(idleResults, [undefined], "无未完成工作时不得阻止导航");
	assert.equal(idle.notices.length, 0);
});

test("branch switch isolates same-id members: no client reuse, stale wait result, or late report", async () => {
	const branchA = await seedState();
	const branchB = await seedState();
	// 两个分支的 team/member id 相同，只有 plan revision 与任务正文不同。
	branchB.teams.default!.plan!.revision = 2;
	branchB.teams.default!.executionTasks.task!.objective = "B objective";
	const branchBTaskStatus = branchB.teams.default!.executionTasks.task!.status;

	const compatibility = new IsolationCompatibility();
	const messages: any[] = [];
	const snapshots: TeamState[] = [];
	const ctx = isolationContext(messages, snapshots);
	const runtime = new TeamRuntime(compatibility as unknown as CompatibilityPort, () => NOW);
	try {
		runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: branchA }]);
		await runtime.execute({ action: "run", taskId: "task" }, ctx);
		assert.equal(compatibility.clients.length, 1);
		const late = compatibility.clients[0]!;
		assert.equal(late.promptCalls.length, 1, "A 的 prompt 已被接受");
		assert.equal(runtime.hasUnfinishedWork(), true, "A 在途时禁止切分支");

		// 直接 restore 模拟最坏情况：绕过 session_before_tree 守卫。
		runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: branchB }]);
		assert.equal(runtime.hasUnfinishedWork(), false, "恢复后旧 client 与未完成回调被隔离");
		late.settle("Late A body with a result.");
		await new Promise((resolve) => setTimeout(resolve, 50));

		const state = runtime.getState();
		assert.equal(state.teams.default!.plan!.revision, 2, "B 的分支状态未被 A 覆盖");
		assert.equal(state.teams.default!.executionTasks.task!.objective, "B objective");
		assert.equal(state.teams.default!.executionTasks.task!.status, branchBTaskStatus, "A 的迟到回报不修改 B 的任务状态");
		assert.equal(messages.length, 0, "A 的迟到回报不通知父会话");

		const waited = await runtime.execute({ action: "wait", member: { id: "coder" } }, ctx);
		assert.doesNotMatch(waited.content[0]!.text, /Late A body/u, "B 的 wait 不返回 A 的同名成员结果");
		assert.equal((waited.details as any).results, undefined);

		compatibility.autoSettle = true;
		const beforeDispatch = compatibility.clients.length;
		const run = await runtime.execute({ action: "run", taskId: "task", background: false }, ctx);
		assert.equal(compatibility.clients.length, beforeDispatch + 1, "B 的派发不复用 A 的 child");
		assert.match(run.content[0]!.text, /SUBMITTED/u, "B 的成员在新 child 上完成");
		assert.equal(compatibility.clients[beforeDispatch]!.promptCalls.length, 1);
	} finally {
		await runtime.shutdown(ctx);
	}
});

test("a stale finalization blocked in getSessionStats cannot mutate the restored branch", async () => {
	const branchA = await seedState();
	const branchB = await seedState();
	branchB.teams.default!.plan!.revision = 2;
	branchB.teams.default!.executionTasks.task!.objective = "B objective";

	const compatibility = new IsolationCompatibility();
	compatibility.autoSettle = true;
	let releaseStats!: () => void;
	const gate = new Promise<void>((resolve) => {
		releaseStats = resolve;
	});
	let markBlocked!: () => void;
	const blocked = new Promise<void>((resolve) => {
		markBlocked = resolve;
	});
	compatibility.statsGate = gate;
	compatibility.onStatsBlocked = markBlocked;
	const dashboard = new IsolationDashboard();
	const messages: any[] = [];
	const snapshots: TeamState[] = [];
	const ctx = { ...isolationContext(messages, snapshots), hasUI: true, mode: "rpc" };
	const runtime = new TeamRuntime(compatibility as unknown as CompatibilityPort, () => NOW, undefined, () => dashboard as any);
	try {
		runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: branchA }]);
		await runtime.execute({ action: "run", taskId: "task" }, ctx);
		await blocked;
		assert.equal(compatibility.clients[0]!.statsCalls, 2, "A 已 settled 并阻塞在收尾 getSessionStats");

		// A 的收尾 RPC 未返回时切到同 task/member id 的 B。
		const { stops } = runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: branchB }]);
		await stops;
		const stateBefore = runtime.getState();
		const snapshotsBefore = snapshots.length;
		const messagesBefore = messages.length;
		const writesBefore = dashboard.writes.length;

		releaseStats();
		await new Promise((resolve) => setTimeout(resolve, 30));

		assert.deepEqual(runtime.getState(), stateBefore, "收尾 RPC 返回后不得修改 B 的任务/成员状态");
		assert.equal(snapshots.length, snapshotsBefore, "迟到收尾不得追加快照");
		assert.equal(messages.length, messagesBefore, "迟到收尾不得通知父会话");
		assert.equal(dashboard.writes.length, writesBefore, "迟到收尾不得更新 Dashboard");
	} finally {
		releaseStats();
		await runtime.shutdown(ctx);
	}
});

test("restoreFromBranch reports every old client stop and keeps idle /tree usable", async () => {
	const state = withSecondTeam(await seedState());
	const compatibility = new IsolationCompatibility();
	const messages: any[] = [];
	const snapshots: TeamState[] = [];
	const ctx = isolationContext(messages, snapshots);
	const runtime = new TeamRuntime(compatibility as unknown as CompatibilityPort, () => NOW);
	try {
		runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: state }]);
		await runtime.execute({ action: "run", taskId: "task", team: "default" }, ctx);
		await runtime.execute({ action: "run", taskId: "task", team: "other" }, ctx);
		assert.equal(compatibility.clients.length, 2);
		const [first, second] = compatibility.clients;
		first!.stopDelayMs = 20;
		first!.stopReject = true;
		second!.stopDelayMs = 5;

		const { stops } = runtime.restoreFromBranch([]);
		assert.deepEqual(compatibility.clients.map((client) => client.stopCalls), [1, 1], "每个旧 client 都收到 stop");
		assert.equal(runtime.hasUnfinishedWork(), false, "停 client 不计为未收尾工作，空闲 /tree 保持可用");
		// 旧 client 仍在停止时，空闲切换仍可再次完成。
		const idleSwitch = runtime.restoreFromBranch([]);
		assert.deepEqual(await idleSwitch.stops, [], "空闲切换不产生 stop 报告");

		const reports = await stops;
		assert.equal(reports.length, 2);
		const failed = reports.filter((report) => !report.ok);
		assert.equal(failed.length, 1, "stop 失败必须出现在报告里，不能静默当作已退出");
		assert.match(failed[0]!.error ?? "", /stop failed/u);
		assert.equal(runtime.hasUnfinishedWork(), false);
	} finally {
		await runtime.shutdown(ctx);
	}
});

// ---------------------------------------------------------------------------
// (3) /team 子命令：单一解析与单一实现
// ---------------------------------------------------------------------------

test("/team parses every subcommand, defaults to status, and completes the first argument", () => {
	assert.deepEqual(parseTeamCommand(""), { subcommand: "status", args: [] });
	assert.deepEqual(parseTeamCommand("   "), { subcommand: "status", args: [] });
	assert.deepEqual(parseTeamCommand("default reviewer"), { subcommand: "status", args: ["default", "reviewer"] });
	for (const subcommand of TEAM_SUBCOMMANDS) {
		assert.deepEqual(parseTeamCommand(`${subcommand} default reviewer`), {
			subcommand,
			args: ["default", "reviewer"],
		});
		assert.deepEqual(parseTeamCommand(`  ${subcommand}  `), { subcommand, args: [] });
	}
	const completions = teamArgumentCompletions("");
	assert.equal(completions?.length, TEAM_SUBCOMMANDS.length);
	assert.deepEqual(completions?.map((item) => item.label), [...TEAM_SUBCOMMANDS]);
	assert.ok(completions?.every((item) => item.value === `${item.label} `), "补全值必须带尾随空格");
	assert.deepEqual(teamArgumentCompletions("stat")?.map((item) => item.label), ["status"]);
	// 空名册不报错：第 2 参数回退到当前子命令本身。
	assert.deepEqual(teamArgumentCompletions("status ")?.map((item) => item.label), ["status"]);
	assert.equal(teamArgumentCompletions("nope"), null);
});

function teamStateStub(teams: Record<string, string[]>): TeamState {
	return {
		schemaVersion: 3,
		teams: Object.fromEntries(
			Object.entries(teams).map(([id, members]) => [
				id,
				{ id, members: Object.fromEntries(members.map((member) => [member, { id: member, team: id }])) },
			]),
		),
		updatedAt: NOW,
	} as unknown as TeamState;
}

test("/team completes teams, members and auto values dynamically from runtime state", () => {
	const complete = createTeamArgumentCompletions({
		getState: () => teamStateStub({ default: ["reviewer", "coder"], ops: ["ops-coder"] }),
	});

	// 第 2 参数：已注册 teamId，default 排第一。
	const teams = complete("status ");
	assert.deepEqual(teams?.map((item) => item.label), ["default", "ops"]);
	assert.deepEqual(teams?.map((item) => item.value), ["status default ", "status ops "]);
	assert.ok(teams?.every((item) => (item.description ?? "").length > 0), "补全项必须带 description");
	assert.deepEqual(complete("open d")?.map((item) => item.label), ["default"]);
	assert.deepEqual(complete("close op")?.map((item) => item.label), ["ops"]);

	// 第 3 参数：该团队已注册 memberId。
	const members = complete("status default ");
	assert.deepEqual(members?.map((item) => item.label), ["coder", "reviewer"]);
	assert.deepEqual(members?.map((item) => item.value), ["status default coder ", "status default reviewer "]);
	assert.deepEqual(complete("stop default re")?.map((item) => item.label), ["reviewer"]);

	// auto 第 2 参数：on/off。
	const auto = complete("auto ");
	assert.deepEqual(auto?.map((item) => item.label), ["on", "off"]);
	assert.deepEqual(auto?.map((item) => item.value), ["auto on", "auto off"]);
	assert.ok(auto?.every((item) => (item.description ?? "").length > 0));

	// 第 4 参数与无参数子命令不再补全。
	assert.equal(complete("status default coder "), null);
	assert.equal(complete("doctor "), null);
	assert.equal(complete("activate "), null);

	// 空名册不报错，第 2 参数回退为子命令本身。
	const empty = createTeamArgumentCompletions({ getState: () => teamStateStub({}) });
	assert.deepEqual(empty("status ")?.map((item) => item.label), ["status"]);
	assert.equal(empty("status default "), null);
});

test("every /team subcommand runs through the one shared implementation", async () => {
	const harness = fakeApi();
	const { runtime, calls } = stubRuntime();
	const { ctx, notices } = fakeContext();
	const notify = () => notices.at(-1);

	await runTeamSubcommand(harness.api, runtime, "status", ["team-a", "coder"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "status", team: "team-a", member: { id: "coder" } });
	assert.equal(notify()?.text, "executed status");

	await runTeamSubcommand(harness.api, runtime, "open", ["team-a"], ctx);
	assert.deepEqual(calls.open, ["team-a"]);
	assert.match(notify()?.text ?? "", /Dashboard ready for team team-a \(2 members\)/u);
	calls.openWarning = "UI mode required";
	await runTeamSubcommand(harness.api, runtime, "open", [], ctx);
	assert.deepEqual(calls.open, ["team-a", "default"]);
	assert.equal(notify()?.level, "warning");
	assert.equal(notify()?.text, "UI mode required");

	await runTeamSubcommand(harness.api, runtime, "stop", ["team-a", "coder"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "stop", team: "team-a", member: { id: "coder" } });
	await runTeamSubcommand(harness.api, runtime, "stop", ["team-a"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "stop", team: "team-a", member: undefined });

	await runTeamSubcommand(harness.api, runtime, "auto", ["on"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "set-auto", auto: true });
	await runTeamSubcommand(harness.api, runtime, "auto", ["off"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "set-auto", auto: false });
	const beforeAuto = calls.execute.length;
	await runTeamSubcommand(harness.api, runtime, "auto", [], ctx);
	assert.equal(calls.execute.length, beforeAuto, "省略 on|off 时只报告，不改开关");
	assert.equal(notify()?.text, "Automatic plan authorization is ON; use /team auto on|off.");
	await runTeamSubcommand(harness.api, runtime, "auto", ["maybe"], ctx);
	assert.equal(notify()?.level, "error");
	assert.match(notify()?.text ?? "", /Usage: \/team auto on\|off/u);

	await runTeamSubcommand(harness.api, runtime, "close", ["team-a"], ctx);
	assert.deepEqual(calls.execute.at(-1), { action: "close", team: "team-a" });

	await runTeamSubcommand(harness.api, runtime, "doctor", [], ctx);
	assert.equal(calls.doctor, 1);
	assert.equal(notify()?.text, "DOCTOR_OK: ok");

	assert.equal(harness.active.includes(AGENT_TEAM_TOOL_NAME), false);
	await runTeamSubcommand(harness.api, runtime, "activate", [], ctx);
	assert.ok(harness.active.includes(AGENT_TEAM_TOOL_NAME), "/team activate 声明 agent_team");
	assert.ok(harness.active.includes(TOOL_SEARCH_TOOL_NAME), "/team activate 保留检索入口");
	assert.equal(notify()?.text, "agent_team and tool_search are declared in this session.");

	calls.failExecute = true;
	await runTeamSubcommand(harness.api, runtime, "close", [], ctx);
	assert.equal(notify()?.level, "error");
	assert.equal(notify()?.text, "boom");
});

test("/team activate reports the real active set when Pi ignores a requested tool name", async () => {
	const { runtime } = stubRuntime();
	const { ctx, notices } = fakeContext();

	// 环境缺 tool_search：agent_team 真的生效了，但不能谎报检索入口可用。
	const missingSearch = fakeApi(["read"], ["read", AGENT_TEAM_TOOL_NAME]);
	await runTeamSubcommand(missingSearch.api, runtime, "activate", [], ctx);
	assert.ok(missingSearch.active.includes(AGENT_TEAM_TOOL_NAME));
	assert.equal(missingSearch.active.includes(TOOL_SEARCH_TOOL_NAME), false);
	assert.equal(notices.at(-1)?.level, "warning");
	assert.match(notices.at(-1)?.text ?? "", /tool_search is unavailable/u);

	// 连 agent_team 都被忽略：如实报不可用。
	const ignored = fakeApi(["read"], ["read", TOOL_SEARCH_TOOL_NAME]);
	await runTeamSubcommand(ignored.api, runtime, "activate", [], ctx);
	assert.equal(ignored.active.includes(AGENT_TEAM_TOOL_NAME), false);
	assert.equal(notices.at(-1)?.level, "warning");
	assert.match(notices.at(-1)?.text ?? "", /agent_team is not available/u);
});

test("/team auto reports the live USER_GATE value instead of the persisted default", async () => {
	const harness = fakeApi();
	const { ctx, notices } = fakeContext();
	// 两个 runtime 的 USER_GATE 值相反；磁盘默认值只能是其中一个，
	// 因此两条精确断言必然证明查询读的是 runtime 而不是磁盘。
	const runtimeWith = (auto: boolean) =>
		new TeamRuntime({} as CompatibilityPort, () => NOW, undefined, undefined, undefined, auto, () => undefined);
	await runTeamSubcommand(harness.api, runtimeWith(true), "auto", [], ctx);
	assert.equal(notices.at(-1)?.text, "Automatic plan authorization is ON; use /team auto on|off.");
	await runTeamSubcommand(harness.api, runtimeWith(false), "auto", [], ctx);
	assert.equal(notices.at(-1)?.text, "Automatic plan authorization is OFF; use /team auto on|off.");
	assert.equal(harness.counters.append, 0, "无参查询不写开关也不写 TeamState");
});

test("/team, /team-status and /team-doctor are registered; the legacy pair delegates to the same code", async () => {
	const harness = fakeApi();
	asLeader(() => agentOrchestrator(harness.api));
	const team = harness.commands.get("team");
	const legacyStatus = harness.commands.get("team-status");
	const legacyDoctor = harness.commands.get("team-doctor");
	assert.ok(team && legacyStatus && legacyDoctor, "三个命令都必须注册");
	assert.equal(typeof team.getArgumentCompletions, "function", "/team 必须提供参数补全");
	assert.equal(legacyStatus.description, "Show persistent Agent Team members and child session UUIDs");
	assert.equal(legacyDoctor.description, "Verify Pi RPC and exact child-session recovery without calling a model");

	const { ctx, notices } = fakeContext();
	await team.handler("", ctx);
	const fromTeam = notices.at(-1)?.text;
	await legacyStatus.handler("", ctx);
	assert.equal(notices.at(-1)?.text, fromTeam, "/team 与 /team-status 必须给出同一份 status");

	// 关掉 appendEntry 让 doctor 在 featureCheck 阶段失败，证明旧命令确实走同一实现且不启动进程。
	harness.api.appendEntry = undefined;
	await legacyDoctor.handler("", ctx);
	assert.equal(notices.at(-1)?.level, "error");
	assert.match(notices.at(-1)?.text ?? "", /^APPEND_ENTRY_MISSING: /u);
});
