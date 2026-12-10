import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PiCompatibilityAdapter, type CompactionResultLike, type RpcClientLike, type RpcStats } from "./compat.ts";
import { AgentTeamParams } from "./schema.ts";
import type {
	CompatibilityPort,
	MemberState,
	PlanInput,
	RuntimeContext,
	TeamState,
} from "./runtime.ts";
import {
	configHash,
	emptyState,
	MAX_CONCURRENCY,
	migrateState,
	normalizeOwnedPath,
	parseReportEnvelope,
	pathsConflict,
	workspaceViolations,
	STATE_ENTRY_TYPE,
	STATE_SCHEMA_VERSION,
	THINKING_LEVELS,
	TeamRuntime,
	validateToolRequest,
} from "./runtime.ts";
import type {
	DashboardEvent,
	DashboardMemberHandle,
	DashboardMemberSpec,
	DashboardStatus,
	TeamDashboard,
} from "./web-dashboard.ts";
import {
	dashboardEventsFromRpc,
	DashboardUnavailableError,
	MAX_DASHBOARD_EVENT_BYTES,
	sanitizeDashboardText,
	WebDashboard,
} from "./web-dashboard.ts";
import { appendChannelPost, MAX_CHANNEL_POSTS, type ChannelPost } from "./team-channel.ts";

const NOW = "2026-08-01T00:00:00.000Z";
const HTML = '<!doctype html><style nonce="__CSP_NONCE__"></style><script nonce="__CSP_NONCE__"></script>';
const PLAN: PlanInput = {
	members: [
		{ id: "coder-a", kind: "coder", role: "Coder A", instructions: "Implement task A." },
		{ id: "coder-b", kind: "coder", role: "Coder B", instructions: "Implement task B." },
		{ id: "reviewer", kind: "reviewer", role: "Reviewer", instructions: "Review only.", tools: ["read"] },
		{ id: "optimizer", kind: "optimizer", role: "Optimizer", instructions: "Optimize read-only.", tools: ["read"] },
	],
	reviewerId: "reviewer",
	tasks: [
		{
			id: "task-a",
			memberId: "coder-a",
			objective: "Implement task A objective.",
			constraints: ["Stay in scope."],
			dependsOn: [],
			ownedPaths: ["src/a"],
			acceptance: ["A is complete."],
			relevantPaths: ["src/a/index.ts"],
		},
		{
			id: "task-b",
			memberId: "coder-b",
			objective: "Implement task B objective.",
			constraints: [],
			dependsOn: ["task-a"],
			ownedPaths: ["src/b"],
			acceptance: ["B is complete."],
			relevantPaths: ["src/b/index.ts"],
		},
	],
	acceptance: ["Global acceptance marker."],
};

const SPECS: DashboardMemberSpec[] = [
	{ team: "default", id: "reviewer", role: "Reviewer", model: "test/model", thinking: "medium", sessionId: "session-1" },
	{ team: "default", id: "scout", role: "Scout", model: "test/model", thinking: "low", sessionId: "session-2" },
];

function stats(assistantMessages = 0): RpcStats {
	return {
		assistantMessages,
		tokens: { input: assistantMessages * 10, output: assistantMessages * 5, cacheRead: 0, cacheWrite: 0 },
		cost: assistantMessages * 0.01,
	};
}

class FakeClient implements RpcClientLike {
	startCalls = 0;
	stopCalls = 0;
	promptCalls: string[] = [];
	abortCalls = 0;
	steerCalls: string[] = [];
	setModelCalls: Array<{ provider: string; modelId: string }> = [];
	setThinkingLevelCalls: string[] = [];
	idleTimeouts: Array<number | undefined> = [];
	listeners = new Set<(event: any) => void>();
	output = "done";
	contextUsage?: RpcStats["contextUsage"];
	startError?: Error;
	promptError?: Error;
	promptGate?: () => Promise<void>;
	abortError?: Error;
	stateModel?: string;
	stateThinkingLevel = "medium";
	ignoreModelUpdates = false;
	ignoreThinkingUpdates = false;
	// Per-turn assistant text (S2-7 baseline): when set, turn N reports roundOutputs[N-1]
	// instead of the single `output` value, so multi-round tests can simulate new text.
	roundOutputs?: string[];
	// undefined follows the RPC state model; null emits assistant metadata without
	// provider/model so strict first-response verification can be exercised.
	preflightReject = false;
	skipPreflight = false;
	duplicatePreflight = false;
	preflightCalls = 0;
	responseModel?: string | null;
	autoRetryOnce = false;
	private idleBlocked = false;
	private turns = 0;
	readonly order: string[];

	readonly sessionId: string;
	readonly order: string[];

	constructor(sessionId: string, order: string[] = []) {
		this.sessionId = sessionId;
		this.order = order;
	}

	async start(): Promise<void> {
		this.startCalls++;
		this.order.push(`start:${this.sessionId}`);
		if (this.startError) throw this.startError;
	}
	async stop(): Promise<void> {
		this.stopCalls++;
	}
	onEvent(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async prompt(message: string, options?: { preflightResult?: (success: boolean) => void }): Promise<void> {
		this.promptCalls.push(message);
		this.order.push(`prompt:${message}`);
		if (!this.skipPreflight) {
			this.preflightCalls += 1;
			options?.preflightResult?.(!this.preflightReject);
			if (this.duplicatePreflight) {
				this.preflightCalls += 1;
				options?.preflightResult?.(!this.preflightReject);
			}
		}
		if (this.preflightReject) return;
		await this.promptGate?.();
		if (this.promptError) throw this.promptError;
		this.turns++;
		const responseModel = this.responseModel === undefined ? this.stateModel : this.responseModel;
		const slash = responseModel?.indexOf("/") ?? -1;
		const finalText = this.roundOutputs?.[this.turns - 1] ?? this.output;
		if (this.autoRetryOnce) {
			this.emit({
				type: "message_end",
				message: {
					role: "assistant",
					content: [],
					...(responseModel && slash > 0
						? { provider: responseModel.slice(0, slash), model: responseModel.slice(slash + 1) }
						: {}),
					stopReason: "error",
					errorMessage: "transient provider failure",
				},
			});
			this.emit({ type: "auto_retry_start" });
			this.autoRetryOnce = false;
		}
		this.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: finalText ? [{ type: "text", text: finalText }] : [],
				...(responseModel && slash > 0
					? { provider: responseModel.slice(0, slash), model: responseModel.slice(slash + 1) }
					: {}),
				stopReason: "stop",
			},
		});
		if (!this.idleBlocked) this.emit({ type: "agent_settled" });
	}
	async waitForIdle(timeout?: number): Promise<void> {
		this.idleTimeouts.push(timeout);
	}
	async abort(): Promise<void> {
		this.abortCalls++;
		if (this.abortError) throw this.abortError;
	}
	// Leader steer passthrough (superscript of Pi's public RpcClient.steer):
	// records the injected message for assertions; steerMissing removes it so the
	// runtime's no-public-steer rejection path can be exercised.
	async steer(message: string): Promise<void> {
		this.steerCalls.push(message);
	}
	async setModel(provider: string, modelId: string): Promise<unknown> {
		this.setModelCalls.push({ provider, modelId });
		if (!this.ignoreModelUpdates) this.stateModel = `${provider}/${modelId}`;
		return { provider, id: modelId };
	}
	async setThinkingLevel(level: string): Promise<void> {
		this.setThinkingLevelCalls.push(level);
		if (!this.ignoreThinkingUpdates) this.stateThinkingLevel = level;
	}
	async getState(): Promise<{ sessionId: string; sessionName?: string; model?: string; thinkingLevel?: string }> {
		const state: { sessionId: string; sessionName?: string; model?: string; thinkingLevel?: string } = {
			sessionId: this.sessionId,
			sessionName: "team:default/reviewer",
			thinkingLevel: this.stateThinkingLevel,
		};
		if (this.stateModel) state.model = this.stateModel;
		return state;
	}
	async setSessionName(): Promise<void> {}
	async getSessionStats(): Promise<RpcStats> {
		return { ...stats(this.turns), contextUsage: this.contextUsage };
	}
	async getLastAssistantText(): Promise<string | null> {
		// S2-7 baseline semantics: before the first prompt turn there is no assistant
		// text, so the runtime can tell "this round produced no new text" apart from
		// a pre-existing baseline from an earlier round.
		const text = this.roundOutputs?.[this.turns - 1] ?? this.output;
		return this.turns > 0 ? (text || null) : null;
	}
	manualCompactionCalls: string[] = [];
	setAutoCompactionCalls: boolean[] = [];
	async compact(customInstructions?: string): Promise<CompactionResultLike> {
		this.manualCompactionCalls.push(customInstructions ?? "");
		return { summary: customInstructions ?? "no-op", firstKeptEntryId: "test", tokensBefore: 0, estimatedTokensAfter: 0 };
	}
	async setAutoCompaction(enabled: boolean): Promise<void> {
		this.setAutoCompactionCalls.push(enabled);
	}
	emit(event: any): void {
		for (const listener of this.listeners) listener(event);
	}
	blockUntilIdle(): void {
		this.idleBlocked = true;
	}
	completeIdle(): void {
		this.idleBlocked = false;
		this.emit({ type: "agent_settled" });
	}
}

class FakeCompatibility implements CompatibilityPort {
	clients: FakeClient[] = [];
	createCalls = 0;
	blockIdle = false;
	instructionsSeen: string[] = [];
	toolsSeen: string[][] = [];
	outputFor?: string;
	outputsByMember: Record<string, string> = {};
	roundOutputsByMember: Record<string, string[]> = {};
	contextUsage?: RpcStats["contextUsage"];
	startErrorsByMember: Record<string, Error> = {};
	promptErrorsByMember: Record<string, Error> = {};
	preflightRejectByMember: Record<string, boolean> = {};
	skipPreflightByMember: Record<string, boolean> = {};
	duplicatePreflightByMember: Record<string, boolean> = {};
	promptGatesByMember: Record<string, () => Promise<void>> = {};
	promptError?: Error;
	stateModel?: string;
	stateThinkingLevel?: string;
	ignoreModelUpdates = false;
	ignoreThinkingUpdates = false;
	responseModel?: string | null;
	autoRetryByMember: Record<string, boolean> = {};
	// Clients without the optional public steer surface (older/embedded adapters).
	steerMissing = false;
	membersSeen: any[] = [];

	readonly order: string[];

	constructor(order: string[] = []) {
		this.order = order;
	}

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
		this.createCalls++;
		this.membersSeen.push(structuredClone(member));
		this.instructionsSeen.push(member.instructions);
		this.toolsSeen.push([...member.tools]);
		const client = new FakeClient(member.sessionId, this.order);
		if (this.outputFor) client.output = this.outputFor;
		if (member.id in this.outputsByMember) client.output = this.outputsByMember[member.id];
		if (this.roundOutputsByMember[member.id]) client.roundOutputs = [...this.roundOutputsByMember[member.id]];
		client.contextUsage = this.contextUsage;
		client.startError = this.startErrorsByMember[member.id];
		client.promptError = this.promptErrorsByMember[member.id] ?? this.promptError;
		client.preflightReject = this.preflightRejectByMember[member.id] ?? false;
		client.skipPreflight = this.skipPreflightByMember[member.id] ?? false;
		client.duplicatePreflight = this.duplicatePreflightByMember[member.id] ?? false;
		client.promptGate = this.promptGatesByMember[member.id];
		client.stateModel = this.stateModel ?? `${member.model.provider}/${member.model.id}`;
		client.stateThinkingLevel = this.stateThinkingLevel ?? member.thinking;
		client.ignoreModelUpdates = this.ignoreModelUpdates;
		client.ignoreThinkingUpdates = this.ignoreThinkingUpdates;
		client.responseModel = this.responseModel;
		client.autoRetryOnce = Boolean(this.autoRetryByMember[member.id]);
		if (this.blockIdle) client.blockUntilIdle();
		if (this.steerMissing) (client as unknown as { steer?: ((message: string) => Promise<void>) | undefined }).steer = undefined;
		this.clients.push(client);
		return { client, cleanupPrompt: async () => undefined };
	}
}

class FakeView implements DashboardMemberHandle {
	readonly events: DashboardEvent[] = [];
	readonly closed: Promise<{ reason: string }>;
	private resolveClosed!: (loss: { reason: string }) => void;
	open = true;
	throwOnDispatchStarted = false;

	constructor() {
		this.closed = new Promise((resolve) => {
			this.resolveClosed = resolve;
		});
	}
	write(event: DashboardEvent): void {
		if (this.throwOnDispatchStarted && event.type === "dispatch_started") throw new Error("display write failed");
		this.events.push(event);
	}
	isOpen(): boolean {
		return this.open;
	}
	lose(reason = "viewer closed"): void {
		if (!this.open) return;
		this.open = false;
		this.resolveClosed({ reason });
	}
}

class FakeDashboard implements TeamDashboard {
	prepareCalls: DashboardMemberSpec[][] = [];
	reactivateCalls: Array<readonly string[]> = [];
	closeCalls: string[] = [];
	updateCalls: Array<{ team: string; id: string; spec: DashboardMemberSpec }> = [];
	shutdownCalls = 0;
	views = new Map<string, FakeView>();
	failPrepare?: Error;

	readonly order: string[];

	constructor(order: string[] = []) {
		this.order = order;
	}

	async prepare(members: readonly DashboardMemberSpec[], options: { reactivate?: readonly string[] } = {}): Promise<Map<string, DashboardMemberHandle>> {
		this.prepareCalls.push([...members]);
		this.reactivateCalls.push(options.reactivate ?? []);
		this.order.push(`prepare:${members.map((member) => member.id).join(",")}`);
		if (this.failPrepare) throw this.failPrepare;
		const reactivate = new Set(options.reactivate ?? []);
		const result = new Map<string, DashboardMemberHandle>();
		for (const member of members) {
			const key = `${member.team}\u0000${member.id}`;
			let view = this.views.get(key);
			if (!view) {
				view = new FakeView();
				this.views.set(key, view);
			} else if (!view.open) {
				// A closed (killed) view is only rebuilt for an explicit re-dispatch.
				if (!reactivate.has(key)) continue;
				view = new FakeView();
				this.views.set(key, view);
			}
			result.set(key, view);
		}
		return result;
	}
	status(team: string, id: string, mode: string): DashboardStatus {
		const view = this.views.get(`${team}\u0000${id}`);
		return view?.open && mode === "tui"
			? { visibility: "VISIBLE" }
			: { visibility: mode === "tui" ? "DETACHED" : "UNAVAILABLE" };
	}
	async closeMember(team: string, id: string): Promise<void> {
		this.closeCalls.push(`${team}/${id}`);
		// Keep the roster view (office seat) as a stopped display; only close its handle.
		this.views.get(`${team}\u0000${id}`)?.lose("stopped");
	}
	updateMember(team: string, id: string, spec: DashboardMemberSpec): void {
		this.updateCalls.push({ team, id, spec });
	}
	async shutdown(): Promise<void> {
		this.shutdownCalls++;
		for (const view of this.views.values()) view.lose("shutdown");
		this.views.clear();
	}
}

interface ConnectedViewer {
	url: string;
	origin: string;
	controller: AbortController;
	response: Response;
	reader: ReadableStreamDefaultReader<Uint8Array>;
}

async function connectViewer(url: string, visible = true): Promise<ConnectedViewer> {
	const origin = new URL(url).origin;
	const controller = new AbortController();
	const response = await fetch(new URL("events", url), {
		headers: { Origin: origin },
		signal: controller.signal,
	});
	assert.equal(response.status, 200);
	const viewer = { url, origin, controller, response, reader: response.body!.getReader() };
	if (visible) await postViewerState(viewer, "visible");
	return viewer;
}

async function postViewerState(viewer: Pick<ConnectedViewer, "url" | "origin">, state: string): Promise<Response> {
	return fetch(new URL("viewer", viewer.url), {
		method: "POST",
		headers: { Origin: viewer.origin, "Content-Type": "text/plain;charset=UTF-8" },
		body: state,
	});
}

async function readSseUntil(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	predicate: (payloads: any[]) => boolean,
): Promise<any[]> {
	const decoder = new TextDecoder();
	let buffer = "";
	for (let attempt = 0; attempt < 12; attempt++) {
		const chunk = await Promise.race([
			reader.read(),
			new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("SSE read timed out")), 1000)),
		]);
		if (chunk.done) break;
		buffer += decoder.decode(chunk.value, { stream: true });
		const payloads = buffer
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)));
		if (predicate(payloads)) return payloads;
	}
	throw new Error(`Expected SSE payload was not received: ${buffer}`);
}

// Every TeamRuntime test runs against an isolated temporary cwd so workspace writes
// (.pi/agent-team/<team>/leader/plan.md and members/) never touch the real extension directory.
let sharedTestCwd: string | undefined;
function isolatedCwd(): string {
	sharedTestCwd ??= mkdtempSync(join(tmpdir(), "pi-agent-team-test-"));
	return sharedTestCwd;
}
after(async () => {
	if (sharedTestCwd) await rm(sharedTestCwd, { recursive: true, force: true });
});

function context(overrides: Partial<RuntimeContext> = {}): RuntimeContext & {
	snapshots: TeamState[];
	messages: Array<{ message: { customType: string; content: string; display: boolean; details?: unknown }; options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } }>;
} {
	const snapshots: TeamState[] = [];
	const messages: Array<{ message: { customType: string; content: string; display: boolean; details?: unknown }; options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } }> = [];
	return {
		cwd: isolatedCwd(),
		mode: "tui",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		trusted: true,
		hasUI: true,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: (snapshot) => snapshots.push(snapshot),
		// Parent-session channel spy: mirrors pi.sendMessage wiring from index.ts.
		sendParentMessage: (message, options) => messages.push({ message, options }),
		snapshots,
		messages,
		...overrides,
	};
}

function existingMember(sessionId = "session-1"): MemberState {
	const member: MemberState = {
		id: "reviewer",
		role: "Reviewer",
		instructions: "Review the implementation.",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		tools: ["read"],
		team: "default",
		configHash: "",
		approvedAt: NOW,
		sessionId,
		status: "APPROVED",
	};
	member.configHash = configHash(member);
	return member;
}

function stateWithMembers(members: Record<string, MemberState> = {}): TeamState {
	return {
		schemaVersion: STATE_SCHEMA_VERSION,
		updatedAt: NOW,
		teams: {
			default: {
				id: "default",
				members,
				executionTasks: {},
				reviewRounds: {},
				expertRounds: {},
				pendingRequests: [],
			},
		},
	};
}

function executionReport(taskId: string, status: "SUBMITTED" | "BLOCKED" = "SUBMITTED", summary = "execution summary"): string {
	return `Execution body that remains in the child session.\n${JSON.stringify({ agent_team_report: { type: "execution", taskId, status, summary, evidence: [`evidence/${taskId}`], requests: [] } })}`;
}

function executionReportWith(
	taskId: string,
	extra: { summary?: string; requests?: unknown[] } = {},
): string {
	const report: Record<string, unknown> = {
		type: "execution",
		taskId,
		status: "SUBMITTED",
		summary: extra.summary ?? "execution summary",
		evidence: [],
		requests: extra.requests ?? [],
	};
	return `Execution body.\n${JSON.stringify({ agent_team_report: report })}`;
}

function reviewReport(
	roundId: string,
	decisions: Array<{ taskId: string; verdict: "VERIFIED" | "FIX_REQUIRED"; fix_prompt?: string }>,
	summary = "review summary",
): string {
	return `Review body.\n${JSON.stringify({ agent_team_report: { type: "review", reviewRoundId: roundId, summary, evidence: ["review/evidence"], requests: [], decisions } })}`;
}

function reviewReportWith(
	roundId: string,
	decisions: Array<{ taskId: string; verdict: "VERIFIED" | "FIX_REQUIRED"; fix_prompt?: string }>,
	requests: Array<{ kind: "question" | "scope" | "dependency" | "human"; text: string }>,
): string {
	return `Review body.\n${JSON.stringify({ agent_team_report: { type: "review", reviewRoundId: roundId, summary: "review summary", evidence: ["review/evidence"], requests, decisions } })}`;
}

function expertReport(roundId: string, summary = "NO_CANDIDATE"): string {
	return `Expert body.\n${JSON.stringify({ agent_team_report: { type: "expert", expertRoundId: roundId, summary, evidence: [], requests: [] } })}`;
}

async function registerPlan(runtime: TeamRuntime, ctx: RuntimeContext, plan: PlanInput = PLAN): Promise<void> {
	await runtime.execute({ action: "plan", plan }, ctx);
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	throw new Error("Condition was not reached.");
}

test("public thinking levels include Pi max", () => {
	assert.equal(THINKING_LEVELS.includes("max"), true);
});

test("dashboard sanitizer and RPC mapper expose only approved bounded event classes", () => {
	const dirty = "ok\r\x1b]2;owned\x07\x1b[31mred\x00\u202Etxt\u2066" + "界".repeat(10_000);
	const clean = sanitizeDashboardText(dirty);
	assert.equal(/[\x00-\x09\x0B-\x1F\x7F-\x9F\u202E\u2066\r]/u.test(clean), false);
	assert.ok(Buffer.byteLength(clean, "utf8") <= MAX_DASHBOARD_EVENT_BYTES);
	assert.match(clean, /truncated/u);
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } }),
		[{ type: "assistant_text", delta: "hello" }],
	);
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "secret" } }),
		[],
	);
	// thinking_start is a nested assistantMessageEvent: report the stage, never the text.
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } }),
		[{ type: "progress", label: "思考中", detail: "" }],
	);
	// Tool progress carries only the tool name: args, partialResult and result never leave the child.
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "tool_execution_start", toolCallId: "c1", toolName: "write", args: { secret: "raw" } }),
		[{ type: "progress", label: "执行工具", detail: "write" }],
	);
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "tool_execution_end", toolName: "write", result: "raw secret", isError: false }),
		[{ type: "progress", label: "工具完成", detail: "write" }],
	);
	assert.deepEqual(
		dashboardEventsFromRpc({ type: "tool_execution_end", toolName: "bash", result: "raw secret", isError: true }),
		[{ type: "progress", label: "工具失败", detail: "bash" }],
	);
	assert.deepEqual(dashboardEventsFromRpc({ type: "tool_execution_update", toolName: "bash", partialResult: "raw" }), []);
	assert.deepEqual(dashboardEventsFromRpc({ type: "tool_execution_start", args: { secret: "raw" } }), []);
	assert.deepEqual(dashboardEventsFromRpc({ type: "compaction_start", reason: "threshold" }), [
		{ type: "progress", label: "压缩上下文", detail: "threshold" },
	]);
	assert.deepEqual(dashboardEventsFromRpc({ type: "message_start", message: { role: "system", content: "secret" } }), []);
	assert.deepEqual(dashboardEventsFromRpc({ type: "unknown", payload: "secret" }), []);
});

test("Workbench HTML is self-contained, observer-plus-model-thinking-switcher, semantic, and textContent-only for dynamic data", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	assert.match(html, /<header class="topbar">/u);
	assert.match(html, /<aside class="member-rail"/u);
	assert.match(html, /<main id="member-panel"/u);
	for (const label of ["团队摘要", "团队成员", "Assistant 输出", "累计用量", "上下文占用", "技术详情", "成员职责", "成员模型与思考"]) {
		assert.match(html, new RegExp(label, "u"));
	}
	assert.doesNotMatch(html, /总轮次|id="turn-count"/u);
	// 详情面板两个页签：输出与设置。
	assert.match(html, /<nav id="panel-tabs" class="panel-tabs" role="tablist"/u);
	assert.doesNotMatch(html, /id="(?:tab|pane)-activity"|id="activity-(?:list|count|latest|tab-count)"/u);
	assert.match(html, /id="pane-usage" class="pane pane-usage" role="tabpanel"[^>]*hidden/u);
	// 只显示服务端下发的阶段/工具名；原始参数、部分结果与结果体一律不进入页面。
	assert.doesNotMatch(html, /tool_execution_start|tool_execution_end|tool_execution_update|partialResult|toolCallId/u);
	assert.doesNotMatch(html, /工具参数|原始参数/u);
	assert.equal((html.match(/__CSP_NONCE__/gu) ?? []).length, 4);
	assert.doesNotMatch(html, /(?:src|href)=["']https?:/iu);
	// Control surface: two labelled selects + one apply button, plus stop/continue for the member run.
	assert.match(html, /<label class="sr-only" for="model-select">/u);
	assert.match(html, /<select id="model-select"/u);
	assert.match(html, /<label class="sr-only" for="thinking-select">/u);
	assert.match(html, /<select id="thinking-select"/u);
	assert.match(html, /<button id="model-apply"/u);
	assert.match(html, /<button id="member-stop"[^>]*disabled/u);
	assert.match(html, /<button id="member-resume"[^>]*disabled/u);
	assert.match(html, /<p id="control-feedback" class="model-feedback"[^>]*role="status"/u);
	assert.doesNotMatch(html, /id="activity-latest"/u);
	assert.equal((html.match(/<select\b/gu) ?? []).length, 2);
	// 三个视图 tab（协作图 / 工作面板 / 群聊）+ 两处说明 info + 跳到最新 + 关闭 / 停止 / 继续 / 应用 + 输出/设置页签 = 12 个按钮。
	assert.equal((html.match(/<button\b/gu) ?? []).length, 12);
	assert.equal((html.match(/<input id="theme-input"[^>]*type="checkbox"[^>]*role="switch"/gu) ?? []).length, 1, "昼夜切换是一个原生开关（checkbox + role=switch）");
	assert.doesNotMatch(html, /class="theme-radio"/u, "三段单选已整体移除");
	assert.match(html, /From Uiverse\.io by alexruix/u, "Uiverse 出处与授权注释随组件保留");
	assert.match(html, /prefers-color-scheme: dark/u, "没有存储时仍能跟随系统");
	assert.doesNotMatch(html, /<(?:form|textarea|iframe)\b|contenteditable/iu);
	assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|document\.write/iu);
	assert.match(html, /textContent/gu);
	// 模型草稿必须在流式重绘之外保存，否则事件会把未提交的选择冲掉。
	assert.match(html, /let modelDraft = null;/u);
	assert.match(html, /modelDraft\.key === member\.key/u);
	assert.match(html, /prefers-reduced-motion/u);
	// 状态表达收敛为「8px 圆点 + 文字」，不再有描边胶囊。
	assert.match(html, /\.status-badge\s*\{[^}]*border:\s*0;/u);
	assert.match(html, /\.status-badge::before \{[^}]*width:\s*8px/u);
	assert.match(html, /summaryTimer = setInterval/u);
	assert.match(html, /clearInterval\(summaryTimer\)/u);
	assert.match(html, /:focus-visible/u);
	assert.match(html, /aria-live=/u);
	assert.match(html, /role="tablist"/u);
	// 玄银表面使用渐变磨砂玻璃，协作节点保留独立的釉面层与白瓷主节点。
	assert.match(html, /--canvas-fill:\s*radial-gradient/u);
	assert.match(html, /--glass-1:\s*rgb\(/u);
	assert.match(html, /--glass-card:\s*linear-gradient/u);
	assert.match(html, /backdrop-filter: blur\(var\(--blur-panel\)\)/u);
	assert.doesNotMatch(html, /text-shadow|transition:\s*all|100vw/iu);
	// 协作图整合：真实通信元数据、nonce 脚本，复用原详情与控制。
	assert.match(html, /<body data-view="graph" data-member="0" data-panel="closed">/u);
	assert.match(html, /<script nonce="__CSP_NONCE__" src="\.\/collaboration-graph\.js"><\/script>/u);
	assert.match(html, /id="graph-root"/u);
	assert.match(html, /id="view-graph"[^>]*aria-pressed="true"/u);
	assert.doesNotMatch(html, /office|OfficeScene|办公室/u);
	assert.match(html, /id="view-workbench"[^>]*aria-pressed="false"/u);
	assert.match(html, /id="panel-close"/u);
	assert.match(html, /id="selected-role-full" class="role-detail-full"/u);
	assert.match(html, /byId\("selected-role-full"\)\.textContent = member\.role/u);
	// 页签是 Material 下划线式：左对齐、页签条自带底线，指示条单独一个元素。
	assert.match(html, /\.panel-tabs \{[^}]*border-bottom: 1px solid var\(--line\)/u);
	assert.match(html, /<span id="tab-indicator" class="tab-indicator" aria-hidden="true"><\/span>/u);
	// 详情栏加宽到 30–34rem，占位滚动标签不再存在。
	// 协作图视图里详情栏浮在画布右侧：560px 或 44vw。
	assert.match(html, /body\[data-view="graph"\]\[data-panel="open"\] \.member-panel \{ position: fixed;[\s\S]*?width: min\(560px, 44vw\)/u);
	assert.doesNotMatch(html, /panel-scroll-label/u);
	assert.match(html, /body\[data-view="graph"\] \.panes::-webkit-scrollbar \{ width: 8px; \}/u);
	assert.match(html, /id="panel-panes" class="panes"/u);
	assert.doesNotMatch(html, /--detail-scrollbar-thumb-top/u);
	assert.doesNotMatch(html, /syncDetailScrollbar|detailScrollbarObserver/u);
	assert.match(html, /\.member-task-text \{[\s\S]*?-webkit-line-clamp: 2;[\s\S]*?overflow: hidden;/u);
	assert.match(html, /\.member-panel\s*\{[\s\S]*overflow:\s*hidden/u);
	assert.match(html, /let panelReturnFocus = null;/u);
	assert.match(html, /document\.contains\(returnFocus\)/u);
	assert.match(html, /body\[data-view="graph"\]\[data-panel="open"\] \.member-panel \{ position: fixed;/u);
	assert.match(html, /\.usage-grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/u);
	// 用量区不报金额：头部四格（上下文/输入/输出/时长），面板第六格换成缓存命中率。
	assert.doesNotMatch(html, /成本|money/u);
	assert.equal((html.match(/<span class="member-metric">/gu) ?? []).length, 4);
	assert.match(html, /\.member-metrics \{[^}]*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/u);
	// 四个指标平铺成一行：竖线只在相邻格之间、居中、不贯穿（§3.7）。
	assert.match(html, /\.member-metric:not\(:first-child\)::before \{[^}]*width: 1px/u);
	assert.match(html, /\.member-metric:not\(:first-child\)::before \{[^}]*height: 32px/u);
	assert.equal((html.match(/<div class="usage-item">/gu) ?? []).length, 6);
	assert.match(html, /<span class="usage-label">缓存命中率<\/span><strong id="usage-hit" class="usage-value">—<\/strong>/u);
	assert.match(html, /\/\/ 出处：pi dist\/modes\/interactive\/components\/footer\.js/u);
	assert.doesNotMatch(html, /Intl\.NumberFormat\(undefined, \{ style: "currency"/u);
	// 数字统一走 setMetric：值真变了才写，并且带一次上浮淡入（§4.5）。
	assert.match(html, /setMetric\("usage-turns", number\.format\(/u);
	assert.match(html, /\$\{formatTokens\(tokens\)\} \/ \$\{formatTokens\(contextWindow\)\} tokens/u);
	assert.match(html, /window\.CollaborationGraph\.create\(graphRoot/u);
	assert.match(html, /nonce: scriptNonce/u);
	assert.match(html, /const focusKey = panelOpen \? selectedKey : null;/u);
	assert.doesNotMatch(html, /activeFocusKey/u);
	assert.match(html, /collaborationGraph\.update\(\[\.\.\.members\.values\(\)\], focusKey\)/u);
	assert.match(html, /collaborationGraph\.restoreCommunications/u);
	assert.match(html, /collaborationGraph\.communication\(graphCommunication\(entry\), live\.has\(entry\.id\)\)/u);
	assert.match(html, /member\.communication = payload\.phase/u);
	assert.match(html, /collaborationGraph\.setConnected\(state === "live"\)/u);
	assert.match(html, /collaborationGraph\.setVisible\(currentView === "graph" && document\.visibilityState !== "hidden"\)/u);
	assert.match(html, /collaborationGraph\.destroy\(\)/u);
	assert.match(html, /member\.startedAt > 0 \? elapsed\(member\.startedAt\) : "尚未开始"/u);
	// 连接真实性：心跳 HTTP 成功不得冒充 SSE 已连接，以真实 EventSource.readyState 判定。
	assert.match(html, /const applyConnection = \(\) => \{/u);
	assert.match(html, /source\.readyState === EventSource\.OPEN/u);
	assert.doesNotMatch(html, /async function heartbeat\(\)[\s\S]*?setConnection\("live"/u);
	// 右栏布局：工作面板宽屏双列不得套用到协作图的窄详情栏。
	// 任务详情浮层：仅匹配 #selected-task，悬停进入需 650ms 意图停留延迟，中途移出立即取消
	assert.match(html, /const TASK_HOVER_OPEN_MS = 650;/u);
	assert.match(html, /const taskAnchorFor = \(node\) => node\?\.closest\?\.\("#selected-task"\);/u);
	assert.match(html, /cancelTaskHoverOpen/u);
	// 涌动与流光周期：@keyframes cg-wave / cg-wave-glow / cg-wave-head 均为 240 周期，与各层 stroke-dasharray 总和严格相等
	const graphSource = await readFile(new URL("./collaboration-graph.js", import.meta.url), "utf8");
	assert.match(graphSource, /stroke-dasharray:48 192/u);
	assert.match(graphSource, /stroke-dasharray:16 224/u);
	assert.match(graphSource, /stroke-dasharray:3 237/u);
	assert.match(graphSource, /from \{ stroke-dashoffset:240; \} to \{ stroke-dashoffset:0; \}/u);
	assert.match(graphSource, /@keyframes cg-wave-glow \{ from \{ stroke-dashoffset:224; \} to \{ stroke-dashoffset:-16; \} \}/u);
	assert.match(graphSource, /@keyframes cg-wave-head \{ from \{ stroke-dashoffset:214; \} to \{ stroke-dashoffset:-26; \} \}/u);
	assert.match(graphSource, /G27XLEO_spotty-chipmunk-84\.html/u);
	assert.match(html, /stroke-dasharray:\s*48 192;/u);
	assert.match(html, /stroke-dasharray:\s*16 224;/u);
	assert.match(html, /stroke-dasharray:\s*3 237;/u);
	// 两种视图共用同一套页签，旧的 stream-grid 双列布局彻底退场。
	assert.doesNotMatch(html, /stream-grid/u);
	// 手机保留手机顶栏；半屏桌面缩紧品牌和导航尺寸，仍维持一行桌面导航。
	assert.match(html, /@media \(max-width: 480px\)/u);
	assert.match(html, /@media \(min-width: 481px\) and \(max-width: 720px\)[\s\S]*?grid-template-columns: minmax\(0, 94px\) minmax\(0, 1fr\) auto;[\s\S]*?grid-template-rows: 38px/u);
	assert.match(html, /window\.matchMedia\("\(max-width: 480px\)"\)/u);
	assert.match(html, /\.topbar \{[^}]*flex-wrap: wrap/u);
});

test("群聊视图 HTML 契约：三个视图 tab、channel- id、CSP 禁止项与提及/答复样式钩子", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	// 顶部视图切换：协作图 / 工作面板 / 群聊三选一，默认仍落在协作图。
	assert.match(html, /<div class="view-switch" role="group" aria-label="视图切换">/u);
	// 分段按钮：图标在文字前（§3.2），按压态写在 aria-pressed 上。
	assert.match(html, /id="view-graph"[^>]*aria-pressed="true"><svg class="icon view-icon"[^>]*><use href="#i-graph"\/><\/svg>协作图</u);
	assert.match(html, /id="view-workbench"[^>]*aria-pressed="false"><svg class="icon view-icon"[^>]*><use href="#i-board"\/><\/svg>工作面板</u);
	assert.match(html, /id="view-channel"[^>]*aria-pressed="false"><svg class="icon view-icon"[^>]*><use href="#i-chat"\/><\/svg>群聊</u);
	// 滑动拇指：分段容器里一个 aria-hidden 的空 span，脚本写它的位移与宽度。
	assert.match(html, /<span id="view-thumb" class="view-thumb" aria-hidden="true"><\/span>/u);
	// 群聊视图自身：容器、消息流、计数、空态。
	assert.match(html, /<section id="channel-view" class="channel-view" aria-labelledby="channel-title">/u);
	assert.match(html, /<h2 id="channel-title" class="channel-title">群聊<\/h2>/u);
	assert.match(html, /<span id="channel-count" class="channel-count">0 条<\/span>/u);
	assert.match(html, /<div id="channel-list" class="channel-list" role="log" aria-live="off" aria-label="群聊消息" tabindex="0">/u);
	assert.match(html, /<p id="channel-empty" class="channel-empty">还没有人发言/u);
	// 显隐由 body[data-view] 驱动，新增视图不靠脚本改 display。
	assert.match(html, /body\[data-view="channel"\] \.channel-view \{ display: flex; flex-direction: column;/u);
	assert.match(html, /body\[data-view="channel"\] \.member-rail,[\s\S]{0,120}body\[data-view="channel"\] \.member-panel \{ display: none; \}/u);
	assert.match(html, /body\[data-view="channel"\] \.workbench \{ grid-template-columns: minmax\(0, 1fr\); \}/u);
	// 正文保留换行；@提及与答复各有自己的样式钩子（成员中性、@leader 与 leader 帖用强调色）。
	assert.match(html, /\.channel-text \{[^}]*white-space: pre-wrap/u);
	assert.match(html, /\.channel-mention \{[^}]*background: rgb\(200 208 220 \/ 0\.12\)/u);
	assert.match(html, /\.channel-mention--leader \{[^}]*background: rgb\(244 246 250 \/ 0\.18\)/u);
	assert.match(html, /\.channel-post\[data-kind="answer"\] \.channel-text \{ color: var\(--ink-2\); \}/u);
	// 单侧色条全部删除（§1）：leader 帖的身份由白瓷头像承担。
	assert.doesNotMatch(html, /border-inline-start-color|border-left: 2px solid var\(--status/u);
	// 渲染只拼 DOM 节点，不拼 HTML 串：提及/答复/作者身份都写在属性与类名上。
	assert.match(html, /article\.dataset\.kind = post\.kind === "answer" \? "answer" : "post";/u);
	assert.match(html, /article\.dataset\.author = channelPostIsLeader\(post\) \? "leader" : "member";/u);
	assert.match(html, /mark\.className = "channel-mention";/u);
	assert.match(html, /if \(segment\.mention === CHANNEL_LEADER_ID\) mark\.classList\.add\("channel-mention--leader"\);/u);
	// 前端消费 channel 增量与 bootstrap 快照（重连拿到完整一条）。
	assert.match(html, /if \(payload\.kind === "channel"\) \{/u);
	assert.match(html, /removeChannelPosts\(payload\.removedSeqs\);/u);
	assert.match(html, /applyChannelSnapshot\(payload\.channel\);/u);
	// 自动贴底但不抢滚动：只有读者自己停在底部（容差内）才继续跟随。
	assert.match(html, /channelStick = channelList\.scrollHeight - channelList\.scrollTop - channelList\.clientHeight <= CHANNEL_STICK_SLACK;/u);
	assert.match(html, /const scrollChannelToBottom = \(force = false\) => \{\n\t+if \(!force && !channelStick\) return;/u);
	// CSP 禁止项对新增样式同样成立：无 text-shadow / transition:all / 100vw / 外链 / 内联事件。
	const channelBlock = html.slice(html.indexOf("/* 群聊视图"), html.indexOf(".graph-root .cg-root {"));
	assert.ok(channelBlock.length > 500, "群聊样式块可定位");
	assert.doesNotMatch(channelBlock, /text-shadow|transition:\s*all|100vw|url\(|@import|https?:/iu);
	assert.doesNotMatch(html, /on(?:click|load|change)="/iu);
});

test("群聊提及切分只认服务端 mentions，并守住与 parseMentions 相同的词边界", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	const at = html.indexOf("const CHANNEL_LEADER_ID =");
	const end = html.indexOf("const refreshChannelTimes =");
	assert.ok(at >= 0 && end > at, "CHANNEL_LEADER_ID / mentionSegments / buildChannelPost 在同一段可提取源码里");
	const source = `${html.slice(at, end)}; return { buildChannelPost, mentionSegments };`;
	const shimText = (value: string): any => ({
		nodeType: 3,
		text: value,
		childNodes: [],
		append: () => {},
		get textContent() {
			return this.text;
		},
	});
	const shimElement = (tagName: string): any => {
		const el: any = {
			tagName: tagName.toUpperCase(),
			className: "",
			classList: { add: (name: string) => { el.className = [el.className, name].filter(Boolean).join(" "); } },
			dataset: {},
			attributes: {} as Record<string, string>,
			childNodes: [],
			title: "",
			dateTime: "",
			setAttribute(key: string, value: string) {
				el.attributes[key] = value;
			},
			append(...kids: any[]) {
				el.childNodes.push(...kids);
			},
		};
		Object.defineProperty(el, "textContent", {
			get: () => el.childNodes.map((child: any) => child.textContent).join(""),
			set: (value: string) => {
				el.childNodes.push(shimText(value));
			},
		});
		return el;
	};
	// 答复帖的 reply 图标走 SVG 雪碧，所以 shim 也要提供 createElementNS。
	const shimDocument = { createElement: (tag: string) => shimElement(tag), createElementNS: (_ns: string, tag: string) => shimElement(tag), createTextNode: (value: string) => shimText(value) };
	const { buildChannelPost, mentionSegments } = new Function("document", `"use strict";\n${source}`)(shimDocument) as {
		buildChannelPost: (post: any) => any;
		mentionSegments: (text: string, mentions: string[] | undefined) => Array<{ text: string; mention: string | null }>;
	};

	// 提及切分：只认 mentions 里的 id，长 token 优先，邮箱里的 @ 不算提及。
	assert.deepEqual(mentionSegments("没有提及", []), [{ text: "没有提及", mention: null }]);
	assert.deepEqual(mentionSegments("请 @reviewer 核对", ["reviewer"]), [
		{ text: "请 ", mention: null },
		{ text: "@reviewer", mention: "reviewer" },
		{ text: " 核对", mention: null },
	]);
	assert.deepEqual(mentionSegments("@coder-a 问 @leader", ["coder-a", "leader"]), [
		{ text: "@coder-a", mention: "coder-a" },
		{ text: " 问 ", mention: null },
		{ text: "@leader", mention: "leader" },
	]);
	assert.deepEqual(mentionSegments("mail a@reviewer.com", ["reviewer"]), [{ text: "mail a@reviewer.com", mention: null }]);
	assert.deepEqual(mentionSegments("say @nobody", ["reviewer"]), [{ text: "say @nobody", mention: null }]);
	assert.deepEqual(mentionSegments("x @coder-a2", ["coder-a", "coder-a2"]), [
		{ text: "x ", mention: null },
		{ text: "@coder-a2", mention: "coder-a2" },
	]);
	// 多行正文原样留在段落里，换行由 white-space: pre-wrap 呈现。
	assert.deepEqual(mentionSegments("第一行\n第二行", []), [{ text: "第一行\n第二行", mention: null }]);

	// 一条答复帖：答复标签、@提及（成员中性 / @leader 强调）、顺序 #seq、时间、正文。
	const answer = buildChannelPost({
		seq: 7,
		id: "p7",
		from: "coder-a",
		text: "第一行\n@reviewer 请看\n@leader",
		mentions: ["reviewer", "leader"],
		at: "2026-08-01T00:00:00.000Z",
		kind: "answer",
		turn: "task-a",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 },
	});
	assert.equal(answer.tagName, "ARTICLE");
	assert.equal(answer.className, "channel-post");
	assert.deepEqual(answer.dataset, { seq: "7", kind: "answer", author: "member" });
	// 网格 36px 1fr：左列头像，右列内容。
	const avatar = answer.childNodes[0];
	assert.equal(avatar.className, "channel-avatar");
	const avatarIcon = avatar.childNodes[0];
	assert.equal(avatarIcon.tagName, "SVG", "成员头像用符号而不是首字母");
	assert.equal(avatarIcon.childNodes[0].attributes.href, "#i-bot", "成员头像是机器人符号");
	const body = answer.childNodes[1];
	assert.equal(body.className, "channel-body");
	const head = body.childNodes[0];
	assert.equal(head.className, "channel-post-head");
	assert.deepEqual(head.childNodes.map((node: any) => node.className), ["channel-answer", "channel-author", "channel-seq", "channel-time"], "答复帖第 1 行前加 reply 图标，然后作者 / #序号 / 时间");
	assert.equal(head.childNodes[1].textContent, "coder-a");
	assert.equal(head.childNodes[2].textContent, "#7");
	assert.equal(head.childNodes[3].tagName, "TIME");
	assert.equal(head.childNodes[3].dateTime, "2026-08-01T00:00:00.000Z");
	assert.ok(head.childNodes[3].textContent.length > 0, "相对时间有可读标签");
	const firstBody = body.childNodes[1];
	assert.equal(firstBody.className, "channel-text");
	assert.equal(firstBody.textContent, "第一行\n@reviewer 请看\n@leader");
	const marks = firstBody.childNodes.filter((node: any) => node.tagName === "MARK");
	assert.deepEqual(marks.map((node: any) => node.textContent), ["@reviewer", "@leader"]);
	assert.deepEqual(marks.map((node: any) => node.className), ["channel-mention", "channel-mention channel-mention--leader"]);

	// Leader 帖与普通成员帖的身份写在 data-author 上；普通帖没有答复标签。
	const leader = buildChannelPost({ seq: 8, id: "p8", from: "leader", text: "开工", mentions: [], at: "2026-08-01T00:00:00.000Z", kind: "post" });
	assert.equal(leader.dataset.author, "leader");
	assert.equal(leader.dataset.kind, "post");
	const leaderAvatar = leader.childNodes[0];
	assert.equal(leaderAvatar.childNodes[0].childNodes[0].attributes.href, "#i-crown", "@leader 的头像是冠冕符号");
	assert.equal(leader.childNodes[1].childNodes[0].childNodes.length, 3, "普通帖没有 reply 图标，第 1 行只剩 作者 / #序号 / 时间");
});

test("usage formatters copy pi footer token steps and use last-prompt cache hit rate", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	const start = html.indexOf("// 出处：pi dist/modes/interactive/components/footer.js");
	assert.ok(start >= 0, "formatTokens 标注 pi footer 出处");
	const end = html.indexOf("const byId =");
	assert.ok(end > start, "formatTokens 就地在 const byId 之前实现");
	const { formatTokens, formatCacheHitRate } = new Function(
		`"use strict";\n${html.slice(start, end)}\nreturn { formatTokens, formatCacheHitRate };`,
	)() as { formatTokens: (count: number) => string; formatCacheHitRate: (usage: unknown) => string };
	// 阶梯照抄 pi footer：<1e3 原样、<1e4 一位小数 k、<1e6 整数 k、<1e7 一位小数 M、其余整数 M。
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1000), "1.0k");
	assert.equal(formatTokens(9999), "10.0k");
	assert.equal(formatTokens(12345), "12k");
	assert.equal(formatTokens(1200000), "1.2M");
	assert.equal(formatTokens(12000000), "12M");
	// 命中率 = 缓存读取 /（输入 + 缓存读取 + 缓存写入）；无缓存活动时用破折号。
	assert.equal(formatCacheHitRate({ input: 200, cacheRead: 800, cacheWrite: 0 }), "80.0%");
	assert.equal(formatCacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 }), "—");
	assert.equal(formatCacheHitRate({}), "—");
	assert.equal(
		formatCacheHitRate({ input: 900, cacheRead: 0, cacheWrite: 100, lastPrompt: { input: 0, cacheRead: 400, cacheWrite: 0 } }),
		"100.0%",
		"lastPrompt 存在时只看最近一次调用",
	);
});

test("live usage events refresh numbers without touching the activity list", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	const start = html.indexOf('case "usage": {');
	const end = html.indexOf("const graphCommunication =");
	assert.ok(start >= 0 && end > start, "usage 事件分支可定位");
	const usageCase = html.slice(start, end);
	assert.match(usageCase, /if \(event\.live === true\) \{/u);
	assert.match(usageCase, /lastPrompt = \{ input, cacheRead, cacheWrite \}/u);
	// 实时分支在 break 前不得写活动记录，否则每次模型调用都刷一行。
	const liveBranch = usageCase.slice(usageCase.indexOf("if (event.live === true) {"));
	assert.doesNotMatch(liveBranch.slice(0, liveBranch.indexOf("break;")), /addActivity/u);
	// 非实时（累计）分支才合并上下文快照并写一条活动记录。
	const totalBranch = usageCase.slice(usageCase.indexOf("if (event.live === true) {") + 1);
	assert.match(totalBranch, /delta\.contextWindow !== undefined/u);
	assert.match(totalBranch, /addActivity\(member, "累计用量已更新"/u);
});

async function loadDispatchParser() {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	return new Function(`${html.slice(html.indexOf("const parseDispatchTask ="), html.indexOf("const parsedTasks ="))} return parseDispatchTask;`)();
}

test("dispatch summaries parse the four runtime packet shapes and preserve exact fallback text", async () => {
	const parse = await loadDispatchParser();
	const scope = "[TEAM SCOPE]\r\n- member · owns: path\r\n[/TEAM SCOPE]\r\n\r\n";
	for (const [kind, type] of [["Execution Task", "执行"], ["Expert Round", "专家"], ["Consult Round", "咨询"]]) {
		const raw = `${scope}Dispatch instruction.\n\n## ${kind}: item\n**Objective**\n第一行\n第二行\n**Constraints**\n- 保留原文\n**Acceptance**\n- 通过\n\nMember tail prompt:\n尾注`;
		assert.deepEqual(parse(raw), { raw, type, summary: `${type} · item — 第一行 第二行`, objective: "第一行\n第二行", constraints: "- 保留原文", acceptance: "- 通过" });
	}
	const review = `${scope}## Review Round: rev\n**Targets**\n- a (attempt 1)\n**Submissions**\n- submitted\n**Global acceptance**\n- 核对\n\nAuthoritative report envelope: ...`;
	assert.deepEqual(parse(review), { raw: review, type: "审查", summary: "审查 · rev — a (attempt 1)", objective: "a (attempt 1)", constraints: "", acceptance: "- 核对" });
	assert.equal(parse(scope + "直接核对记录").summary, "直接核对记录");
	assert.equal(parse(scope + "直接核对记录").raw, scope + "直接核对记录");
	assert.equal(parse(null).summary, "等待接收。");
	assert.equal(parse(scope + "长".repeat(500)).summary.length, 160);
});

test("dispatch fields preserve Markdown subheadings and standalone bold inside the objective", async () => {
	const objective = "读取两份记录。\n## 数据范围\n核对第一份。\n\n**核对顺序**\n再核对第二份。";
	const raw = `## Execution Task: compare\n**Attempt**\n1\n**Objective**\n${objective}\n**Constraints**\n- 不修改记录\n**Acceptance**\n- 标出差异`;
	const task = (await loadDispatchParser())(raw);
	assert.equal(task.objective, objective);
	assert.equal(task.constraints, "- 不修改记录");
	assert.equal(task.acceptance, "- 标出差异");
	assert.equal(task.raw, raw);
});

test("only the leading scope block is metadata; a scope marker in the objective is literal", async () => {
	const objective = "在示例中保留标记：\n[TEAM SCOPE]\n接着核对正文。";
	const raw = `[TEAM SCOPE]\n- reviewer · owns: none\n[/TEAM SCOPE]\n\n## Execution Task: audit\n**Objective**\n${objective}\n**Constraints**\n- 不改正文\n**Acceptance**\n- 前后内容一致`;
	const task = (await loadDispatchParser())(raw);
	assert.equal(task.objective, objective);
	assert.equal(task.summary, "执行 · audit — 在示例中保留标记： [TEAM SCOPE] 接着核对正文。");
	assert.equal(task.constraints, "- 不改正文");
	assert.equal(task.acceptance, "- 前后内容一致");
	assert.equal(task.raw, raw);
});

test("recognized round without field markers uses its prose and preserves the exact raw packet", async () => {
	const raw = "[TEAM SCOPE]\r\n- colleague · owns: path\r\n[/TEAM SCOPE]\r\n## Consult Round: check\r\n核对记录并说明差异。\r\n";
	const task = (await loadDispatchParser())(raw);
	assert.equal(task.summary, "咨询 · check — 核对记录并说明差异。");
	assert.equal(task.raw, raw);
});

test("dashboard presentation CSS truncates long model names to one line instead of wrapping them", async () => {
	/* 页内 presentation 块比组件默认 CSS 命中得更晚，单行省略规则必须在这里再声明一递，否则实页又会换行把卡撑高。 */
	const page = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	assert.match(page, /\.cg-root \.cg-model \{[^}]*flex-wrap:\s*nowrap/u, "模型行不允许换行");
	assert.match(page, /\.cg-root \.cg-model-name \{[^}]*white-space:\s*nowrap/u, "模型名锁成单行");
	assert.match(page, /\.cg-root \.cg-model-name \{[^}]*text-overflow:\s*ellipsis/u, "放不下时用省略号收尾");
	assert.doesNotMatch(page, /\.cg-root \.cg-model-name \{[^}]*white-space:\s*normal/u, "模型名不再换行撑高卡片");
	assert.doesNotMatch(page, /\.cg-root \.cg-model-name \{[^}]*overflow-wrap/u, "不再按任意字符断行");
	/* 动作与角色同级（13px），工具名降为 11px 淡字，且两者都需要在展示层再声明一递。 */
	assert.match(page, /\.cg-root \.cg-action \{[^}]*font-size:\s*14px/u, "当前阶段一行 14px");
	assert.match(page, /\.cg-root \.cg-action-tool \{[^}]*font-size:\s*12px/u, "工具名降为 12px");
	assert.match(page, /\.member-activity-detail \{[^}]*overflow-wrap:\s*anywhere/u, "最近活动详情允许长文本换行");
	assert.match(page, /id="member-activity-stage"/u, "最近活动阶段有独立显示位置");
	assert.match(page, /id="member-activity-detail"/u, "最近活动详情有独立显示位置");
});

test("rendered Dashboard: parallel selection, semantic colors, task hover/focus and bounded raw disclosure", async (t) => {
	// Optional system browser, no packages or download. The fixture loads the shipped files and substitutes only SSE.
	const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((file) => file && existsSync(file));
	if (!chrome) return t.skip("实机渲染检查需要本地 Chromium 或 CHROME_BIN");
	const dir = await mkdtemp(join(tmpdir(), "pi-dashboard-render-"));
	try {
		const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
		await copyFile(new URL("./collaboration-graph.js", import.meta.url), join(dir, "collaboration-graph.js"));
		/* 渲染检查跑在 headless --dump-dom（虚拟时间、没有合成帧）：View Transitions 的回调在这种环境里
		 * 不会到来，Web Animations 也不会推进（元素会停在 transform 首帧），所以这里把两者都关掉，
		 * 检查的是状态、结构与布局；FLIP / 容器变换 / 淡入穿越这些画面本身由截图核对
		 * （after-transform-mid-1440.png 等）。 */
		const mock = `<script>document.startViewTransition = undefined; Element.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {}, finish() {}, play() {}, pause() {} }); window.EventSource = class extends EventTarget { static OPEN = 1; readyState = 1; constructor() { super(); window.sse = this; } }; window.fetch = async () => ({});</script>`;
		const check = `<script>(async () => { try {
			const emit = data => sse.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(data)}));
			const $ = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)];
			const sleep = ms => new Promise(r => setTimeout(r, ms));
			const same = (actual, expected, label) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(label + ': ' + JSON.stringify({actual, expected})); };
			const raw = '[TEAM SCOPE]\\nprivate roster\\n[/TEAM SCOPE]\\n## Execution Task: task-a\\n**Objective**\\n核对 <b>原文</b>\\n## 范围\\n正文\\n**说明**\\n逐字保留\\n**Constraints**\\n- 保持\\n**Acceptance**\\n- 可读\\n**Relevant paths**\\n' + '路径\\n'.repeat(1000);
			const members = ['a','b','c'].map((id,i) => ({ key:'t\\0'+id, team:'t', id, model:i===0?'anthropic/claude-sonnet-4-5':'test/model', thinking:i===0?'high':'low', state:{ status:i<2?'RUNNING':'IDLE', startedAt:i+1, task:i ? '复核任务 '+id : raw } }));
			const msg = (id,status='ACCEPTED') => ({team:'t', id, from:'@leader', to:id, kind:'dispatch', status, at:Date.now()});
			emit({kind:'bootstrap', members, leaderState:{status:'RUNNING', tools:[], model:'openai/gpt-5.4', thinking:'medium'}, communications:['a','b'].map(id => msg(id))}); sse.dispatchEvent(new Event('open'));
			const themeToggle = $('#theme-input');
			same(themeToggle.getAttribute('role'), 'switch', '昼夜开关暴露 switch 语义');
			/* 没手动选过：开关位置跟着系统偏好，dataset.scheme 保持空，由 light-dark() 生效。 */
			same(document.documentElement.dataset.scheme, undefined, '首次打开不写死主题');
			same(themeToggle.checked, !matchMedia('(prefers-color-scheme: dark)').matches, '开关位置反映系统当前底色');
			themeToggle.checked = false; themeToggle.dispatchEvent(new Event('change', { bubbles: true }));
			same(localStorage.getItem('agent-team.theme'), 'dark', '拨到夜间即记住 dark');
			same(getComputedStyle(document.documentElement).colorScheme, 'dark', '拨到夜间即渲染 dark');
			same(themeToggle.checked, false, '开关位置反映当前底色');
			themeToggle.checked = true; themeToggle.dispatchEvent(new Event('change', { bubbles: true }));
			same(localStorage.getItem('agent-team.theme'), 'light', '拨到日间即记住 light');
			same(getComputedStyle(document.documentElement).colorScheme, 'light', '拨到日间即渲染 light');
			same(document.documentElement.dataset.scheme, 'light', '显式选择写进 dataset.scheme');
			const leaderCard = $('.cg-node[data-leader="true"]');
			const memberCards = all('.cg-node[data-leader="false"]');
			same(getComputedStyle(memberCards[0]).backgroundImage.includes('linear-gradient'), true, 'member card keeps layered glass');
			same(getComputedStyle(memberCards[0]).backdropFilter, 'blur(24px) saturate(1.6)', 'member card diffuses the canvas behind it');
			same(getComputedStyle(memberCards[0], '::before').animationName, 'none', 'active member has no decorative edge animation');
			same(getComputedStyle(memberCards[0]).borderRadius, '18px', 'member card uses the 18px node radius');
			same(getComputedStyle(leaderCard).backgroundImage.startsWith('linear-gradient'), true, 'leader card keeps porcelain glaze');
			same(leaderCard.querySelector('.cg-model-name').textContent, 'gpt-5.4', 'leader model display');
			same(leaderCard.querySelector('.cg-model-thinking').textContent, 'medium', 'leader thinking display');
			same(leaderCard.querySelector('.cg-model').title, 'openai/gpt-5.4 · medium', 'leader model title');
			same(memberCards[0].querySelector('.cg-model-name').textContent, 'claude-sonnet-4-5', 'member model display');
			same(memberCards[0].querySelector('.cg-model-thinking').textContent, 'high', 'member thinking display');
			same(memberCards[0].querySelector('.cg-model').title, 'anthropic/claude-sonnet-4-5 · high', 'member model title');
			// 收到 members/session 更新后卡面立即刷新模型与思考等级
			emit({kind:'members', members:[{ key:'t\\0a', team:'t', id:'a', model:'google/gemini-2.5-pro', thinking:'xhigh' }]});
			same(memberCards[0].querySelector('.cg-model-name').textContent, 'gemini-2.5-pro', 'member model updated via members');
			same(memberCards[0].querySelector('.cg-model-thinking').textContent, 'xhigh', 'member thinking updated via members');
			emit({kind:'event', memberKey:'t\\0a', event:{type:'session', model:'anthropic/claude-opus-4-6', sessionId:'s-next'}});
			await sleep(30);
			same(memberCards[0].querySelector('.cg-model-name').textContent, 'claude-opus-4-6', 'member model updated via session event');
			same(memberCards[0].querySelector('.cg-model').title, 'anthropic/claude-opus-4-6 · xhigh', 'member title updated via session event');
			// 卡片高度不溢出：检查内部内容行与卡片底边及相邻行无重叠裁切，且模型页脚位于动作区下方
			same(memberCards.every(card => {
				const cardRect = card.getBoundingClientRect();
				const actionRect = card.querySelector('.cg-action').getBoundingClientRect();
				const modelRect = card.querySelector('.cg-model').getBoundingClientRect();
				const roleRect = card.querySelector('.cg-role-tag').getBoundingClientRect();
				return actionRect.top >= roleRect.bottom - 1 && modelRect.top >= actionRect.bottom - 1 && modelRect.bottom <= cardRect.bottom - 2;
			}), true, 'member card layout does not clip or overlap');
			same(leaderCard.scrollHeight <= leaderCard.clientHeight + 2, true, 'leader card does not overflow');
			// 说明文字搬进 info 按钮的 popover（§1/§3.13），未展开时读 textContent。
			same($('.graph-hint').textContent, '点击成员展开详情，可在图内滚动。展开详情时突出所选成员，其他运行成员的连线仍会涌动；关闭详情后，并行成员的连线同等显示。涌动表示成员正在活动，不代表对方已读；加亮脉冲表示运行时已接受或已投递。', 'graph hint text kept verbatim inside the info popover');
			same($('.channel-hint').textContent.startsWith('团队共享聊天板'), true, 'channel hint text kept verbatim inside the info popover');
			const cards = all('button.cg-node'), waves = () => all('.cg-flow[data-key]'), edges = all('.cg-edge');
			same(all('.cg-edge-label').map(n => n.textContent), ['派发 · 已接受','派发 · 已接受'], 'labels');
			const activity = () => waves().slice(0,2).map(n => [n.dataset.active, getComputedStyle(n).animationName, getComputedStyle(n).strokeOpacity]);
			same(activity(), Array(2).fill(['true','cg-wave','0.95']), 'simultaneous motion');
			const layer = () => [edges[0], edges[1], ...waves().slice(0,2), ...all('.cg-ribbon').slice(0,2)];
			// 连线的明暗交给渐变（85% → 18%），轨道自身不再调 opacity，统一 1。
			same(layer().map(n => [n.hasAttribute('data-muted'),getComputedStyle(n).opacity]), Array(6).fill([false,'1']), 'no selection');
			// 容器变换走 View Transitions：DOM 更新在回调里，等一帧再断言。
			cards[0].click(); await sleep(80); same(cards.map(n => n.getAttribute('aria-pressed')), ['true','false','false'], 'user selection');
			// 面板还在 450ms 的容器变换里（transform 会缩放几何测量），等它落定再量面板内容。
			await sleep(500);
			emit({kind:'event', memberKey:'t\\0a', event:{type:'progress', label:'执行工具', detail:'BROWSER-PROGRESS-UNIQUE-7F3A-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789'}});
			await sleep(30);
			same($('#member-activity').hidden, false, 'recent activity shown for selected member');
			same($('#member-activity-stage').textContent, '执行工具', 'progress stage displayed');
			same($('#member-activity-detail').textContent, 'BROWSER-PROGRESS-UNIQUE-7F3A-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789', 'full progress detail displayed');
			same(getComputedStyle($('#member-activity-detail')).overflowWrap, 'anywhere', 'activity detail wraps long tokens');
			same($('#member-activity-detail').getBoundingClientRect().height > 20, true, 'long activity detail wraps onto multiple lines');
			same(activity(), Array(2).fill(['true','cg-wave','0.95']), 'motion survives selection');
			// 选择后的权重落在 data-* 上（headless 无帧不推进 opacity 过渡，所以这里查属性而不是计算值）：
			// 被选成员的归属轨保持主权重，其余运行成员降为 secondary，空闲成员 muted。
			same(all('.cg-ribbon').map(n => [n.dataset.live, n.dataset.secondary, n.dataset.muted]), [['true', undefined, undefined], ['true', 'true', undefined], [undefined, undefined, 'true']], 'rendered weights');
			same(waves()[2].dataset.muted,'true','idle muted');
			const arrow = $('.cg-arrow'), edge = edges[0], shell = $('.cg-root');
			// 连线配色收敛到规格的状态色：默认玄银，排队 warn、失败 err、取消/中断 ink-2（§3.4）。
			// 默认连线走方向渐变（leader 侧亮、成员侧淡），排队/失败/取消才用状态色覆盖。
			edge.dataset.status = arrow.dataset.status = 'ACCEPTED';
			same(getComputedStyle(edge).stroke.includes('cg-link-fade'), true, 'ACCEPTED edge keeps the fade gradient');
			for (const [status,token] of [['QUEUED','--warn'],['FAILED','--err'],['CANCELED','--ink-2'],['INTERRUPTED','--ink-2']]) {
				edge.dataset.status = arrow.dataset.status = status; const probe = document.createElement('span'); shell.append(probe); probe.style.color = 'var('+token+')';
				const color = getComputedStyle(probe).color; same([getComputedStyle(edge).stroke,getComputedStyle(arrow).fill],[color,color],status); probe.remove();
			}
			const trigger = $('#selected-task'), pop = $('#task-popover'), details = pop.querySelector('details'), summary = details.querySelector('summary'), pre = details.querySelector('pre');
			same(trigger.textContent,'执行 · task-a — 核对 <b>原文</b> ## 范围 正文 **说明** 逐字保留', 'summary');
			const pointer = (node,type,to) => node.dispatchEvent(new PointerEvent(type,{bubbles:true,relatedTarget:to}));
			const key = (node,key) => node.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
			const inspect = (id,type,body) => { same(!pop.hidden,true,'visible'); same(pop.querySelector('strong').textContent,id,'owner'); same(pop.querySelector('header span').textContent,type,'type'); same(pre.textContent,body,'raw'); };
			// 1) 协作图成员卡片悬停不再触发 #task-popover
			pointer(cards[1], 'pointerover', document.body);
			await sleep(750);
			same(pop.hidden, true, 'hovering graph node card never opens task popover');
			pointer(cards[1], 'pointerout', document.body);
			// 2) #selected-task 悬停小于 500ms 移出立即取消计时器，绝不误弹
			pointer(trigger, 'pointerover', document.body);
			await sleep(300);
			same(pop.hidden, true, 'popover stays closed before dwell');
			pointer(trigger, 'pointerout', document.body);
			await sleep(450);
			same(pop.hidden, true, 'leaving before 650ms cancels openTimer');
			// 3) #selected-task 悬停满 650ms 后弹出，且支持 180ms 桥接、Tab、Esc，不误关详情面板
			pointer(trigger, 'pointerover', document.body);
			await sleep(700);
			inspect('a', '执行', raw);
			same(all('#task-popover dd').map(n=>n.textContent), ['核对 <b>原文</b>\\n## 范围\\n正文\\n**说明**\\n逐字保留','- 保持','- 可读'], 'field text');
			pointer(trigger, 'pointerout', pop); pointer(pop, 'pointerover', trigger); await sleep(220); same(pop.hidden, false, 'hover bridge');
			summary.click(); await sleep(20); same(details.open, true, 'expand');
			same(pre.scrollHeight > pre.clientHeight, true, 'long raw text scrolls');
			const r = pop.getBoundingClientRect(); same(r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight, true, 'viewport bounds');
			key(document.activeElement, 'Escape'); same(pop.hidden, true, 'Escape'); same(document.body.dataset.panel, 'open', 'Escape preserves panel');
			// 4) 键盘 focusin 聚焦 #selected-task 仍即时可打开并支持 Tab 进入「完整派发原文」
			trigger.focus();
			inspect('a', '执行', raw);
			key(trigger, 'Tab'); same(document.activeElement===summary, true, 'Tab enters disclosure');
			summary.click(); await sleep(20); same(details.open, true, 'expand after focus');
			key(document.activeElement, 'Escape'); same(pop.hidden, true, 'Escape after focus'); same(document.body.dataset.panel, 'open', 'Escape preserves panel after focus');
			trigger.blur();
			// 5) 新连线几何核验：单向共轨；详情面板打开时画布让位，成员节点不再被面板压住
			const ribbonA = all('.cg-ribbon').find(n => n.dataset.key === 't\\0a');
			same(edge.getAttribute('d'), ribbonA.getAttribute('d'), 'single-direction edge aligns coaxially with ribbon');
			const panelRect = $('#member-panel').getBoundingClientRect();
			same(all('.cg-node').every(n => n.getBoundingClientRect().right <= panelRect.left - 8), true, 'open detail panel never covers graph nodes');
			same(document.documentElement.scrollWidth <= innerWidth, true, 'no horizontal page overflow with the panel open');
			// 让位后画布只剩窄列（自动转成纵向排列、切线竖直）；这里手动放开画布宽，复核宽列下仍是水平进出线。
			const graphRoot = $('#graph-root');
			graphRoot.style.width = '900px';
			emit({kind:'members', members:['a','b','c'].map((id,i) => ({ key:'t\\0'+id, team:'t', id, state:{ status:i<2?'RUNNING':'IDLE', startedAt:i+1 } }))});
			await sleep(160);
			const cubic = /^M([-\\d.]+) ([-\\d.]+) C([-\\d.]+) ([-\\d.]+) ([-\\d.]+) ([-\\d.]+) ([-\\d.]+) ([-\\d.]+)$/u.exec(edge.getAttribute('d'));
			same(Boolean(cubic), true, 'cubic bezier format');
			same([Number(cubic[4]), Number(cubic[6])], [Number(cubic[2]), Number(cubic[8])], 'horizontal entry/exit tangents');
			graphRoot.style.width = '';
			await sleep(160);
			// 6) uiverse 三层流光滤镜与 .cg-port 隐藏优先级实机校验
			const glowFilter = $('#cg-platinum-glow');
			same(glowFilter?.getAttribute('filterUnits'), 'userSpaceOnUse', 'glow filter uses userSpaceOnUse');
			const glowA = all('.cg-flow-glow[data-key]').find(n => n.dataset.key === 't\\0a');
			const headA = all('.cg-flow-head[data-key]').find(n => n.dataset.key === 't\\0a');
			same([getComputedStyle(glowA).animationName, getComputedStyle(glowA).strokeOpacity], ['cg-wave-glow', '0.25'], 'glow layer anim & opacity');
			same([getComputedStyle(headA).animationName, getComputedStyle(headA).strokeOpacity], ['cg-wave-head', '1'], 'head layer anim & opacity');
			// 空闲成员 c 挂上排队派发后归属线与 .cg-port 让位隐藏，即使选中其他成员 a，.cg-port 计算样式 opacity 仍保持为 0
			emit({kind:'communications', messages:[msg('c','QUEUED')], liveIds:[], removed:[]});
			const portsC = all('.cg-port').filter(n => n.dataset.key === 't\\0c');
			same(portsC.length, 2, 'idle queued member has two ports');
			same(portsC.map(n => [n.dataset.hidden, n.dataset.muted, getComputedStyle(n).opacity]), [['true','true','0'],['true','true','0']], 'hidden port stays opacity 0 when another member is selected');
			// 7) 窄容器里的长中英文模型名：单行省略、卡高不涨，完整 model id 留在 title 上。
			// 规格把成员卡定成 300 / 窄屏 100% 宽，所以这里收到 360 的紧凑单列，并让名字长到真的放不下。
			document.getElementById('graph-root').style.width = '360px';
			await sleep(120);
			// 这里记下改名前的基准高，长模型名不许再撑高卡片
			const baseline = all('.cg-node[data-leader="false"]').map(c => c.offsetHeight);
			const longNames = ['gemini-4-carbon-ultra-experimental-preview【神秘】', 'gemini-4-hydrogen-ultra-experimental-preview【神秘】', 'deepseek-flash-ultra-experimental-preview【神秘】'];
			emit({kind:'members', members: longNames.map((model, i) => ({ key:'t\\0' + 'abc'[i], team:'t', id:'abc'[i], model:'google/' + model, thinking:['high','xhigh','max'][i] }))});
			emit({kind:'leader_state', state:{status:'RUNNING', tools:[], model:'google/' + longNames[0], thinking:'max'}});
			await sleep(80);
			const grown = all('.cg-node[data-leader="false"]');
			same(grown.map(c => c.querySelector('.cg-model-name').textContent), longNames, 'model name text still carries the full short name');
			same(grown.every(c => { const cs = getComputedStyle(c.querySelector('.cg-model-name')); return cs.whiteSpace === 'nowrap' && cs.textOverflow === 'ellipsis'; }), true, 'model names stay on one line and ellipsize');
			same(grown.some(c => { const n = c.querySelector('.cg-model-name'); return n.scrollWidth > n.clientWidth + 1; }), true, 'at least one long model name is visually truncated');
			same(grown.every((c, i) => c.querySelector('.cg-model').title === 'google/' + longNames[i] + ' · ' + ['high','xhigh','max'][i]), true, 'long model ids stay available in the title');
			same(grown.map(c => c.offsetHeight), baseline, 'long model names no longer grow the card');
			same(grown.every(c => { const model = c.querySelector('.cg-model').getBoundingClientRect(), action = c.querySelector('.cg-action').getBoundingClientRect(), card = c.getBoundingClientRect(); return action.top >= c.querySelector('.cg-role-tag').getBoundingClientRect().bottom - 1 && model.top >= action.bottom - 1 && model.bottom <= card.bottom - 1; }), true, 'role tag, action and footer model rows never overlap');
			same(grown.every(c => { const tool = c.querySelector('.cg-action-tool'); return !tool || parseFloat(getComputedStyle(tool).fontSize) < parseFloat(getComputedStyle(c.querySelector('.cg-action')).fontSize); }), true, 'tool names stay a step below the action line');
			const rects = grown.map(c => c.getBoundingClientRect());
			same(rects.every((r, i) => i === 0 || r.top >= rects[i - 1].bottom + 1), true, 'cards never collide');
			const leaderLong = leaderCard.querySelector('.cg-model-name');
			same(leaderLong.textContent, longNames[0], 'leader long model name text stays complete');
			same(getComputedStyle(leaderLong).whiteSpace === 'nowrap' && getComputedStyle(leaderLong).textOverflow === 'ellipsis', true, 'leader model name stays on one line and ellipsizes');
			same(leaderCard.querySelector('.cg-model').title, 'google/' + longNames[0] + ' · max', 'leader title carries the full model id');
			same(['.cg-role', '.cg-stats', '.cg-action'].every(sel => leaderCard.querySelector('.cg-model').getBoundingClientRect().top >= leaderCard.querySelector(sel).getBoundingClientRect().bottom - 1), true, 'leader model footer stays below role, action and stats');
			same(leaderCard.querySelector('.cg-action').getBoundingClientRect().top >= leaderCard.querySelector('.cg-role').getBoundingClientRect().bottom - 1 && leaderCard.querySelector('.cg-stats').getBoundingClientRect().top >= leaderCard.querySelector('.cg-action').getBoundingClientRect().bottom - 1, true, 'leader orders role → action → stats');
			document.body.textContent = 'BROWSER_CHECK_PASSED';
		} catch(e) { document.body.textContent = String(e.stack || e); } })()</script>`;
		const file = join(dir, "fixture.html");
		await writeFile(file, html.replace("<body data-view", mock + "<body data-view").replace("</body>", check + "</body>"));
		const { stdout } = await promisify(execFile)(chrome, ["--headless", "--disable-background-networking", "--no-first-run", `--user-data-dir=${join(dir, "profile")}`, "--window-size=1280,800", "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(file).href], { timeout: 20_000, maxBuffer: 2_000_000 });
		assert.equal(stdout.match(/<body\b[^>]*>([\s\S]*?)<\/body>/u)?.[1].trim(), "BROWSER_CHECK_PASSED");
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("README documents the persisted roster sync without starting models", async () => {
	const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
	assert.match(readme, /plan 注册在持久化成功后只在 UI 模式/u);
	assert.doesNotMatch(readme, /plan 注册不启动 Dashboard/u);
	assert.match(readme, /只读方式同步显示完整名册、不启动任何模型/u);
});

test("主会话状态独立走 bootstrap/SSE，只含有界工具名且重连取得最新快照", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => { viewer = await connectViewer(url); },
	});
	try {
		await dashboard.prepare([SPECS[0]]);
		let payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		assert.deepEqual(payloads.find((item) => item.kind === "bootstrap").leaderState, { status: "UNKNOWN", tools: [] });
		dashboard.setLeaderState({ status: "TOOL", tools: ["read", "read", "bash\u202E\x1b", "x".repeat(100), "extra"],
			model: "anthropic/claude-opus-4-6\u202E\x1b", thinking: "high\x1b",
			prompt: "private-main-prompt", args: "private-args", result: "private-result",
		} as unknown as Parameters<WebDashboard["setLeaderState"]>[0]);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "leader_state"));
		assert.deepEqual(payloads.find((item) => item.kind === "leader_state").state,
			{ status: "TOOL", tools: ["read", "bash", sanitizeDashboardText("x".repeat(100), 64)], model: "anthropic/claude-opus-4-6", thinking: "high" });
		assert.doesNotMatch(JSON.stringify(payloads), /private-|\u202E|\x1b/u);
		dashboard.setLeaderState({ status: "RUNNING", tools: ["ignored"] });
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "leader_state"));
		assert.deepEqual(payloads.find((item) => item.kind === "leader_state").state, { status: "RUNNING", tools: [] });
		const url = viewer.url;
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		dashboard.setLeaderState({ status: "IDLE", tools: [] });
		viewer = await connectViewer(url);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		assert.deepEqual(payloads.find((item) => item.kind === "bootstrap").leaderState, { status: "IDLE", tools: [] });
		dashboard.setLeaderState({ status: "invalid", tools: ["ignored"] } as unknown as Parameters<WebDashboard["setLeaderState"]>[0]);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "leader_state"));
		assert.deepEqual(payloads.find((item) => item.kind === "leader_state").state, { status: "UNKNOWN", tools: [] });
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("聊天板 channel 帧与 bootstrap 快照原样透传帖子（同 seq 只推一次）", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => { viewer = await connectViewer(url); },
	});
	const team: { channel?: ChannelPost[] } = {};
	try {
		await dashboard.prepare([SPECS[0]]);
		let payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		assert.deepEqual(payloads.find((item) => item.kind === "bootstrap").channel, [], "空聊天板也下发快照");

		// 帖子与 ChannelPost 同形：正文、提及、用量、轮次原样透传，页面不做二次统计。
		const first = appendChannelPost(team, {
			from: "coder-a",
			text: "看一下 @reviewer 的契约",
			mentions: ["reviewer"],
			at: NOW,
			turn: "task-a",
			usage: { input: 120, output: 40, cacheRead: 8, cacheWrite: 2, cost: 0.03, turns: 1 },
		})!;
		const answer = appendChannelPost(team, { from: "reviewer", text: "已核对，只差一处", mentions: [], at: NOW, kind: "answer" })!;
		dashboard.publishChannel([first, answer]);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "channel"));
		let frame = payloads.filter((item) => item.kind === "channel").at(-1);
		assert.deepEqual(frame.posts, [first, answer], "帖子原样镜像，字段与 ChannelPost 同形");
		assert.equal(frame.removedSeqs, undefined, "没有裁剪就不带 removedSeqs");

		// 同一 seq 没变就不重发；改了一条只推那一条。
		dashboard.publishChannel([first, { ...answer, text: "已核对，全部通过" }]);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "channel"));
		frame = payloads.filter((item) => item.kind === "channel").at(-1);
		assert.deepEqual(frame.posts.map((post: ChannelPost) => post.seq), [answer.seq]);

		// 净化与截断：控制符/bidi 不进页面，超长正文收口到单帖预算。
		dashboard.publishChannel([{ ...first, seq: 9, id: "p9", text: `\u202E前${"x".repeat(9000)}\u0001` }]);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "channel"));
		const sanitized = payloads.filter((item) => item.kind === "channel").at(-1).posts.at(-1);
		assert.doesNotMatch(sanitized.text, /\u202E|\u0001/u);
		assert.match(sanitized.text, /… \[truncated\]$/u);
		assert.ok(Buffer.byteLength(sanitized.text, "utf8") <= MAX_DASHBOARD_EVENT_BYTES, "正文不超过单帖预算");

		// 重连快照：完整、按 seq 正序，覆盖过的帖子取最新正文。
		const url = viewer.url;
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const snapshot = payloads.find((item) => item.kind === "bootstrap").channel;
		assert.deepEqual(snapshot.map((post: ChannelPost) => post.seq), [1, 2, 9], "快照按 seq 正序，不依赖到达顺序");
		assert.equal(snapshot[1].text, "已核对，全部通过", "同 seq 的更新覆盖旧正文");
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("聊天板保留最近 240 条：溢出旧帖以 removedSeqs 收回", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => { viewer = await connectViewer(url); },
	});
	try {
		await dashboard.prepare([SPECS[0]]);
		await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const posts: ChannelPost[] = Array.from({ length: MAX_CHANNEL_POSTS + 5 }, (_, index) => ({
			seq: index + 1,
			id: `p${index + 1}`,
			from: "coder-a",
			text: `第 ${index + 1} 条`,
			mentions: [],
			at: NOW,
			kind: "post",
		}));
		dashboard.publishChannel(posts);
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "channel"));
		const frame = payloads.filter((item) => item.kind === "channel").at(-1);
		assert.equal(frame.posts.length, MAX_CHANNEL_POSTS + 5, "一次推入的帖子都先上报，不静默丢掉窗口外的尾巴");
		assert.deepEqual(frame.removedSeqs, [1, 2, 3, 4, 5], "超出保留窗口的最老 5 条被收回");

		const url = viewer.url;
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const snapshot = (await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap")))
			.find((item) => item.kind === "bootstrap").channel;
		assert.equal(snapshot.length, MAX_CHANNEL_POSTS);
		assert.deepEqual(snapshot.map((post: ChannelPost) => post.seq), Array.from({ length: MAX_CHANNEL_POSTS }, (_, index) => index + 6));
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("updateMember carries workspaceWarning to SSE frames and bootstrap snapshot", async () => {
	let viewer: ConnectedViewer | undefined;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
	});
	try {
		await dashboard.prepare([SPECS[0]]);
		assert.ok(viewer);
		await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));

		dashboard.updateMember(SPECS[0].team, SPECS[0].id, {
			...SPECS[0],
			workspaceWarning: "1 path changed outside ownedPaths: stray.txt (this turn injected channel posts: p1)",
		});
		const frames = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "members"));
		const updated = frames.filter((item) => item.kind === "members").at(-1)?.members?.[0];
		assert.match(updated?.workspaceWarning ?? "", /stray\.txt.*p1/u, "实时成员帧应携带越界告警");
		const pageHtml = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
		assert.match(pageHtml, /id="workspace-warning"/u, "页面保留工作区告警槽位");

		const url = viewer.url;
		viewer.controller.abort();
		await waitFor(() => dashboard.status(SPECS[0].team, SPECS[0].id, "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const boot = (await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap")))
			.find((item) => item.kind === "bootstrap")?.members?.[0];
		assert.match(boot?.workspaceWarning ?? "", /stray\.txt.*p1/u, "重连 bootstrap 快照保留越界告警");
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("loopback server requires token, local Host and same Origin and sends security headers", async () => {
	let viewer: ConnectedViewer | undefined;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "a".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			const parsed = new URL(url);
			assert.equal(parsed.hostname, "127.0.0.1");
			assert.ok(Number(parsed.port) > 0);
			const html = await fetch(url);
			assert.equal(html.status, 200);
			assert.match(html.headers.get("cache-control") ?? "", /no-store/u);
			assert.match(html.headers.get("content-security-policy") ?? "", /default-src 'none'/u);
			assert.match(html.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/u);
			assert.equal(html.headers.get("referrer-policy"), "no-referrer");
			assert.equal(html.headers.get("x-content-type-options"), "nosniff");
			assert.equal(html.headers.get("x-frame-options"), "DENY");
			assert.equal(html.headers.get("cross-origin-resource-policy"), "same-origin");
			assert.doesNotMatch(await html.text(), /__CSP_NONCE__/u);
			assert.equal((await fetch(`${parsed.origin}/events`)).status, 404);
			assert.equal((await fetch(`${parsed.origin}/${"b".repeat(64)}/events`)).status, 404);
			assert.equal((await fetch(new URL("events", url), { method: "POST", headers: { Origin: parsed.origin } })).status, 405);
			assert.equal((await fetch(new URL("events", url), { headers: { Origin: "https://attacker.invalid" } })).status, 403);
			assert.equal((await fetch(new URL("viewer", url), {
				method: "POST",
				headers: { Origin: "https://attacker.invalid", "Content-Type": "text/plain" },
				body: "visible",
			})).status, 403);
			const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
				const req = request({
					host: "127.0.0.1",
					port: parsed.port,
					path: `${parsed.pathname}events`,
					headers: { Host: `localhost:${parsed.port}` },
				}, (response) => {
					response.resume();
					response.on("end", () => resolve(response.statusCode));
				});
				req.on("error", reject);
				req.end();
			});
			assert.equal(wrongHost, 403);
			viewer = await connectViewer(url);
		},
	});
	try {
		const handles = await dashboard.prepare([SPECS[0]]);
		assert.equal(handles.size, 1);
		assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "VISIBLE");
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("Dashboard model endpoint submits model and thinking together", async () => {
	let viewer!: ConnectedViewer;
	let submitted: { team: string; id: string; model: string; thinking: string } | undefined;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "c".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
		setMemberModel: async (team, id, model, thinking) => {
			submitted = { team, id, model, thinking };
			return { ok: true, text: "applied" };
		},
	});
	try {
		await dashboard.prepare([SPECS[0]]);
		const response = await fetch(new URL("model", viewer.url), {
			method: "POST",
			headers: { Origin: viewer.origin, "Content-Type": "application/json" },
			body: JSON.stringify({ team: "default", id: "reviewer", model: "test/other", thinking: "xhigh" }),
		});
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true, text: "applied" });
		assert.deepEqual(submitted, { team: "default", id: "reviewer", model: "test/other", thinking: "xhigh" });

		const missingThinking = await fetch(new URL("model", viewer.url), {
			method: "POST",
			headers: { Origin: viewer.origin, "Content-Type": "application/json" },
			body: JSON.stringify({ team: "default", id: "reviewer", model: "test/other" }),
		});
		assert.equal(missingThinking.status, 400);
		assert.match(JSON.stringify(await missingThinking.json()), /thinking are required/u);
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("prepare waits for one SSE viewer and a visible heartbeat", async () => {
	let url = "";
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
		},
	});
	const preparing = dashboard.prepare(SPECS);
	await waitFor(() => Boolean(url));
	let resolved = false;
	void preparing.then(() => {
		resolved = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(resolved, false);
	const viewer = await connectViewer(url, false);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(resolved, false);
	assert.equal((await postViewerState(viewer, "visible")).status, 204);
	const handles = await preparing;
	assert.equal(handles.size, 2);
	assert.ok([...handles.values()].every((handle) => handle.isOpen()));
	viewer.controller.abort();
	await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
	assert.ok([...handles.values()].every((handle) => handle.isOpen()));
	await dashboard.shutdown();
	await Promise.all([...handles.values()].map((handle) => handle.closed));
});

test("one visible viewer is reused and member SSE events remain keyed and sanitized", async () => {
	const viewers: ConnectedViewer[] = [];
	let browserCalls = 0;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			browserCalls++;
			viewers.push(await connectViewer(url));
		},
	});
	try {
		const handles = await dashboard.prepare(SPECS);
		const reused = await dashboard.prepare([SPECS[0]]);
		assert.equal(browserCalls, 1);
		assert.equal(reused.get("default\u0000reviewer"), handles.get("default\u0000reviewer"));
		const duplicate = await fetch(new URL("events", viewers[0].url), { headers: { Origin: viewers[0].origin } });
		assert.equal(duplicate.status, 409);
		handles.get("default\u0000reviewer")!.write({ type: "assistant_text", delta: "reviewer-only\u202E\x1b" });
		handles.get("default\u0000scout")!.write({ type: "status", status: "RUNNING\u202E\x1b" });
		const payloads = await readSseUntil(viewers[0].reader, (items) =>
			items.some((item) => item.kind === "event" && item.memberKey === "default\u0000reviewer") &&
			items.some((item) => item.kind === "event" && item.memberKey === "default\u0000scout"),
		);
		const bootstrap = payloads.find((item) => item.kind === "bootstrap");
		const reviewer = payloads.find((item) => item.kind === "event" && item.memberKey === "default\u0000reviewer");
		const scout = payloads.find((item) => item.kind === "event" && item.memberKey === "default\u0000scout");
		assert.equal(bootstrap.members.find((member: any) => member.id === "reviewer").thinking, "medium");
		assert.equal(reviewer.event.delta, "reviewer-only");
		assert.equal(scout.event.status, "RUNNING");
		assert.doesNotMatch(JSON.stringify(payloads), /\u202E|\x1b/u);
	} finally {
		viewers[0]?.controller.abort();
		await dashboard.shutdown();
	}
});

test("a destroyed stale SSE response cannot block a new viewer", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
	});
	(dashboard as any).viewerResponse = { writableEnded: false, destroyed: true };
	const handles = await dashboard.prepare([SPECS[0]]);
	assert.equal(handles.get("default\u0000reviewer")!.isOpen(), true);
	viewer.controller.abort();
	await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
	assert.equal(handles.get("default\u0000reviewer")!.isOpen(), true);
	await dashboard.shutdown();
	await handles.get("default\u0000reviewer")!.closed;
});

test("viewer state changes detach without closing handles or opening another page", async (t) => {
	for (const state of ["hidden", "pagehide", "disconnected"] as const) {
		await t.test(state, async () => {
			let viewer!: ConnectedViewer;
			let browserCalls = 0;
			const dashboard = new WebDashboard({
				readHtml: async () => HTML,
				readyTimeoutMs: 2_000,
				heartbeatTimeoutMs: 10_000,
				openBrowser: async (url) => {
					browserCalls++;
					viewer = await connectViewer(url);
				},
			});
			const handles = await dashboard.prepare(SPECS);
			assert.equal((await postViewerState(viewer, state)).status, 204);
			assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "DETACHED");
			assert.ok([...handles.values()].every((handle) => handle.isOpen()));
			assert.equal((await postViewerState(viewer, "visible")).status, 204);
			assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "VISIBLE");
			const reused = await dashboard.prepare([SPECS[0]]);
			assert.equal(reused.get("default\u0000reviewer"), handles.get("default\u0000reviewer"));
			assert.equal(browserCalls, 1);
			viewer.controller.abort();
			await dashboard.shutdown();
		});
	}

	await t.test("SSE close reconnects in the same page", async () => {
		let url = "";
		let viewer!: ConnectedViewer;
		let browserCalls = 0;
		const dashboard = new WebDashboard({
			readHtml: async () => HTML,
			readyTimeoutMs: 2_000,
			heartbeatTimeoutMs: 10_000,
			openBrowser: async (value) => {
				browserCalls++;
				url = value;
				viewer = await connectViewer(value);
			},
		});
		const handles = await dashboard.prepare(SPECS);
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		assert.ok([...handles.values()].every((handle) => handle.isOpen()));
		viewer = await connectViewer(url);
		assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "VISIBLE");
		const reused = await dashboard.prepare([SPECS[0]]);
		assert.equal(reused.get("default\u0000reviewer"), handles.get("default\u0000reviewer"));
		assert.equal(browserCalls, 1);
		viewer.controller.abort();
		await dashboard.shutdown();
	});
});

test("heartbeat loss detaches while later prepares reuse the same runtime", async () => {
	let now = 0;
	const urls: string[] = [];
	const viewers: ConnectedViewer[] = [];
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		now: () => now,
		heartbeatPollMs: 5,
		heartbeatTimeoutMs: 20,
		readyTimeoutMs: 2_000,
		openBrowser: async (url) => {
			urls.push(url);
			viewers.push(await connectViewer(url));
		},
	});
	const first = await dashboard.prepare([SPECS[0]]);
	now = 50;
	await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
	assert.equal(first.get("default\u0000reviewer")!.isOpen(), true);
	const second = await dashboard.prepare([SPECS[0]]);
	assert.equal(urls.length, 1);
	assert.equal(second.get("default\u0000reviewer"), first.get("default\u0000reviewer"));
	assert.equal((await postViewerState(viewers[0], "visible")).status, 204);
	assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "VISIBLE");
	viewers[0].controller.abort();
	await dashboard.shutdown();
});

test("closeMember keeps the stopped roster seat, never revives a closed handle, and only an explicit re-dispatch rebuilds it", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
	});
	const handles = await dashboard.prepare(SPECS);
	const reviewer = handles.get("default\u0000reviewer")!;
	await dashboard.closeMember("default", "reviewer");
	// The old execution handle is settled and must never be reopened.
	assert.equal((await reviewer.closed).reason, "member stopped");
	assert.equal(reviewer.isOpen(), false);
	assert.equal(handles.get("default\u0000scout")!.isOpen(), true);
	assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "DETACHED");

	// A plain roster sync must not revive the closed handle...
	const rosterAgain = await dashboard.prepare(SPECS);
	assert.equal(rosterAgain.has("default\u0000reviewer"), false);
	assert.equal(reviewer.isOpen(), false);
	assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "DETACHED");

	// ...but an explicit re-dispatch rebuilds a fresh, live handle for the same seat.
	const redispatched = await dashboard.prepare(SPECS, { reactivate: ["default\u0000reviewer"] });
	const fresh = redispatched.get("default\u0000reviewer")!;
	assert.notEqual(fresh, reviewer);
	assert.equal(fresh.isOpen(), true);
	assert.equal(reviewer.isOpen(), false);
	assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "VISIBLE");

	viewer.controller.abort();
	await dashboard.shutdown();
	await reviewer.closed;
	await assert.rejects(fetch(viewer.url));
	await dashboard.shutdown();
});

test("browser launch and visibility timeout failures roll back the server", async (t) => {
	await t.test("browser launch", async () => {
		let url = "";
		const dashboard = new WebDashboard({
			readHtml: async () => HTML,
			readyTimeoutMs: 50,
			openBrowser: async (value) => {
				url = value;
				throw new Error("browser unavailable");
			},
		});
		await assert.rejects(
			dashboard.prepare([SPECS[0]]),
			(error: unknown) => error instanceof DashboardUnavailableError && error.code === "DASHBOARD_UNAVAILABLE",
		);
		await assert.rejects(fetch(url));
		assert.equal(dashboard.status("default", "reviewer", "tui").visibility, "UNAVAILABLE");
		await dashboard.shutdown();
	});
	await t.test("visible handshake", async () => {
		let url = "";
		const dashboard = new WebDashboard({
			readHtml: async () => HTML,
			readyTimeoutMs: 20,
			openBrowser: async (value) => {
				url = value;
			},
		});
		await assert.rejects(dashboard.prepare([SPECS[0]]), /browser viewer was not visible/u);
		await assert.rejects(fetch(url));
		await dashboard.shutdown();
	});
});

// ---------------------------------------------------------------------------
// Planned-only control-plane regression code. The legacy payload appears only
// in an explicit rejection fixture; no test creates or dispatches ad-hoc work.
// ---------------------------------------------------------------------------

test("set-auto authorizes only plan gates for the current runtime session", async () => {
	const compatibility = new FakeCompatibility();
	let confirmations = 0;
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const headless = context({
		mode: "json",
		hasUI: false,
		confirm: async () => { confirmations++; return true; },
	});
	await runtime.execute({ action: "set-auto", auto: true }, headless);
	await runtime.execute({ action: "plan", plan: PLAN }, headless);
	const amended = structuredClone(PLAN);
	amended.tasks.push({
		id: "task-c",
		memberId: "coder-a",
		objective: "Implement task C.",
		dependsOn: ["task-a"],
		ownedPaths: ["src/c"],
		acceptance: ["C is complete."],
	});
	await runtime.execute({ action: "plan", expectedRevision: 1, plan: amended }, headless);
	assert.equal(confirmations, 0, "auto skips initial and amendment USER_GATEs");
	assert.equal(compatibility.createCalls, 0, "auto never dispatches a member");
	assert.equal(runtime.getState().teams.default.plan?.revision, 2);
	assert.equal(runtime.getState().teams.default.executionTasks["task-c"].status, "PENDING");

	await runtime.execute({ action: "set-auto", auto: false }, headless);
	const next = structuredClone(amended);
	next.acceptance.push("Human acceptance remains external.");
	// Same-roster amendment: re-dispatching existing members needs no fresh consent.
	const silent = context({ mode: "rpc", hasUI: true, confirm: async () => { confirmations++; return true; } });
	await runtime.execute({ action: "plan", expectedRevision: 2, plan: next }, silent);
	assert.equal(confirmations, 0, "same-roster amendments skip the USER_GATE");
	// Roster growth (new member) still requires explicit consent with auto off.
	const grown = structuredClone(next);
	grown.members.push({ id: "auditor", kind: "reviewer", role: "Audit only.", instructions: "Read-only audit.", tools: ["read"] });
	const gated = context({ mode: "rpc", hasUI: true, confirm: async () => { confirmations++; return true; } });
	await runtime.execute({ action: "plan", expectedRevision: 3, plan: grown }, gated);
	assert.equal(confirmations, 1, "roster growth keeps its USER_GATE with auto off");

	const restored = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "unused", () => new FakeDashboard());
	restored.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: runtime.getState() }]);
	const status = await restored.execute({ action: "status" }, context({ mode: "json", hasUI: false }));
	assert.doesNotMatch(status.content[0].text, /Automatic plan authorization: ON/u);
	// Authorization never persists; a further roster growth without set-auto is refused headlessly.
	const grownPlus = structuredClone(grown);
	grownPlus.members.push({ id: "auditor2", kind: "reviewer", role: "Second audit.", instructions: "Read-only audit.", tools: ["read"] });
	const noGate = await restored.execute(
		{ action: "plan", expectedRevision: 4, plan: grownPlus },
		context({ mode: "json", hasUI: false }),
	);
	assert.equal(noGate.details.cancelled, true, "authorization does not survive runtime restore");
	assert.equal(restored.getState().teams.default.plan?.revision, 4);
});

test("an amendment that widens a member's authorization surface needs a fresh USER_GATE", async () => {
	const compatibility = new FakeCompatibility();
	let confirmations = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => new FakeDashboard());
	const ctx = context({ confirm: async () => { confirmations++; return true; } });
	await registerPlan(runtime, ctx);
	assert.equal(confirmations, 1, "initial registration gates once");

	// 内容层（instructions / acceptance）照旧静默。
	const content = structuredClone(PLAN);
	content.members[0].instructions = "Updated charter for coder A.";
	content.tasks[0].acceptance.push("Extra content criterion.");
	await runtime.execute({ action: "plan", expectedRevision: 1, plan: content }, ctx);
	assert.equal(confirmations, 1, "content edits stay silent");

	// 授权面（tools）放宽必须重新过门。
	const widened = structuredClone(content);
	widened.members[0].tools = ["read", "bash", "edit", "write"];
	await runtime.execute({ action: "plan", expectedRevision: 2, plan: widened }, ctx);
	assert.equal(confirmations, 2, "widening tools re-opens the USER_GATE");

	// ownedPaths 放宽同样过门。
	const paths = structuredClone(widened);
	paths.tasks[0].ownedPaths = ["src"];
	await runtime.execute({ action: "plan", expectedRevision: 3, plan: paths }, ctx);
	assert.equal(confirmations, 3, "widening ownedPaths re-opens the USER_GATE");
});

test("workspace audit flags writes outside ownedPaths and ignores our own workspace", () => {
	const before = new Set(["src/a/index.ts"]);
	const after = new Set([
		"src/a/index.ts",
		"src/a/new.ts",
		"docs/readme.md",
		".pi/agent-team/default/plan.md",
		".git/index",
	]);
	assert.deepEqual(workspaceViolations(before, after, ["src/a"]), ["docs/readme.md"], "ownedPaths 内的改动与自身工作区不算越界");
	assert.deepEqual(workspaceViolations(before, after, []), ["docs/readme.md", "src/a/new.ts"], "只读轮次任何改动都算越界");
	assert.deepEqual(workspaceViolations(before, before, ["src/a"]), []);
});

test("owning normalized paths rejects absolute results and folds case on conflict checks", () => {
	assert.equal(normalizeOwnedPath(".//src"), "src");
	assert.equal(normalizeOwnedPath(".//./etc"), "etc");
	assert.throws(() => normalizeOwnedPath("/abs"), /cwd-relative/u);
	assert.equal(pathsConflict("src/A", "src/a"), true, "大小写不敏感的文件系统上同一目标");
	assert.equal(pathsConflict("src/a", "src/b"), false);
});

test("close requires human acceptance unless the session is authorized with set-auto", async () => {
	const compatibility = new FakeCompatibility();
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => new FakeDashboard());
	await registerPlan(runtime, context());

	await assert.rejects(
		runtime.execute({ action: "close", team: "default" }, context({ mode: "json", hasUI: false })),
		/HUMAN_ACCEPT/u,
		"headless close is refused without an acceptance channel",
	);

	let asked = 0;
	const declined = await runtime.execute(
		{ action: "close", team: "default" },
		context({ confirm: async () => { asked++; return false; } }),
	);
	assert.equal(asked, 1);
	assert.equal(declined.details.cancelled, true, "declining keeps the team alive");
	assert.ok(runtime.getState().teams.default, "team still registered");

	let confirmed = 0;
	const closed = await runtime.execute(
		{ action: "close", team: "default" },
		context({ confirm: async () => { confirmed++; return true; } }),
	);
	assert.equal(confirmed, 1);
	assert.equal(closed.details.action, "close");
});

test("the plan gate states its automatic-authorization status and set-auto keeps its own contract", async () => {
	const compatibility = new FakeCompatibility();
	const gates: Array<{ title: string; message: string }> = [];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({
		confirm: async (title, message) => {
			gates.push({ title, message });
			return true;
		},
	});

	// 门出现时必须自解释：用户不应该去查“为什么又被拦”。顺序错是常态，不是开关坏了。
	await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	assert.equal(gates.length, 1);
	assert.match(gates[0].title, /Register Agent Team plan/u);
	assert.match(gates[0].message, /\*\*Automatic authorization:\*\* OFF/u);
	assert.match(gates[0].message, /set-auto \{auto:true\} before plan/u);

	// set-auto 自身契约：缺标志、或混入 plan 字段，都在任何副作用前被拒。
	await assert.rejects(runtime.execute({ action: "set-auto" }, ctx), /set-auto requires auto/u);
	await assert.rejects(runtime.execute({ action: "set-auto", auto: true, plan: PLAN }, ctx), /set-auto forbids/u);
	const armed = await runtime.execute({ action: "set-auto", auto: true }, ctx);
	assert.match(armed.content[0].text, /Automatic plan authorization ON/u);
	// 门已经弹过一次之后才武装，不能追回那一次确认：用户已经点过了。
	assert.equal(gates.length, 1, "arming after a gate cannot un-ask the user that request");
});

test("legacy inline payloads are absent from schema and rejected while old state remains operable", async () => {
	const properties = (AgentTeamParams as { properties: Record<string, unknown> }).properties;
	assert.equal("task" in properties, false);
	assert.equal("tasks" in properties, false);
	const legacyState = stateWithMembers({ reviewer: existingMember("legacy-session") });
	assert.throws(
		() => validateToolRequest(
			{ action: "run", member: { id: "reviewer" }, task: "legacy" } as unknown as Parameters<typeof validateToolRequest>[0],
			legacyState,
		),
		/Legacy inline member\/task\/tasks dispatch/u,
	);
	assert.throws(
		() => validateToolRequest(
			{ action: "parallel", tasks: [] } as unknown as Parameters<typeof validateToolRequest>[0],
			legacyState,
		),
		/Legacy inline member\/task\/tasks dispatch/u,
	);
	assert.throws(() => validateToolRequest({ action: "run", taskId: "x" }, legacyState), /requires a registered plan/u);

	const runtime = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "unused", () => new FakeDashboard());
	runtime.restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: legacyState }]);
	assert.match((await runtime.execute({ action: "status" }, context())).content[0].text, /legacy-state \(dispatch disabled\)/u);
	const idleStop = await runtime.execute({ action: "stop", member: { id: "reviewer" } }, context());
	assert.match(idleStop.content[0].text, /No active run to stop: reviewer/u, "stopping an idle member says so explicitly");
	await runtime.execute({ action: "kill", member: { id: "reviewer" } }, context());
	const member = runtime.getState().teams.default.members.reviewer;
	assert.equal(member.sessionId, "legacy-session");
	assert.equal(member.status, "STOPPED");
	assert.equal(runtime.getState().teams.default.plan, undefined);
});

test("plan USER_GATE rejection, cancellation, and no UI have zero side effects", async (t) => {
	for (const scenario of ["rejected", "cancelled", "no-ui"] as const) {
		await t.test(scenario, async () => {
			const dir = await mkdtemp(join(tmpdir(), `pi-agent-team-plan-gate-${scenario}-`));
			t.after(() => rm(dir, { recursive: true, force: true }));
			const compatibility = new FakeCompatibility();
			let uuidCalls = 0;
			let dashboardCalls = 0;
			const runtime = new TeamRuntime(
				compatibility,
				() => NOW,
				() => `session-${++uuidCalls}`,
				() => {
					dashboardCalls++;
					return new FakeDashboard();
				},
			);
			const ctx = context({
				cwd: dir,
				mode: "rpc",
				hasUI: scenario !== "no-ui",
				confirm: async () => {
					if (scenario === "cancelled") throw new Error("plan confirmation aborted");
					return false;
				},
			});
			if (scenario === "cancelled") {
				await assert.rejects(runtime.execute({ action: "plan", plan: PLAN }, ctx), /confirmation aborted/u);
			} else {
				const result = await runtime.execute({ action: "plan", plan: PLAN }, ctx);
				assert.equal(result.terminate, undefined);
				assert.equal(result.details.cancelled, true);
			}
			assert.equal(uuidCalls, 0);
			assert.equal(ctx.snapshots.length, 0);
			assert.equal(dashboardCalls, 0);
			assert.equal(compatibility.createCalls, 0);
			assert.deepEqual(runtime.getState(), emptyState(NOW));
			await assert.rejects(stat(join(dir, ".pi", "agent-team", "default")), /ENOENT/u);
		});
	}
});

test("plan confirmation lists every task in full now that detail truncation is removed", async () => {
	const manyTasks = structuredClone(PLAN);
	manyTasks.tasks = Array.from({ length: 55 }, (_, index) => ({
		id: `task-${index}`,
		memberId: "coder-a",
		objective: `Objective ${index}`,
		dependsOn: [],
		ownedPaths: [`src/task-${index}`],
		acceptance: [`Task ${index} accepted.`],
	}));
	let confirmation = "";
	const runtime = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "session-1", () => new FakeDashboard());
	await runtime.execute(
		{ action: "plan", plan: manyTasks },
		context({ confirm: async (_title, message) => { confirmation = message; return true; } }),
	);
	assert.match(confirmation, /## Execution DAG \(55 tasks\)/u);
	assert.match(confirmation, /- \*\*task-0\*\* → coder-a\n  Objective 0\n  depends: none · owns: src\/task-0\n  acceptance: Task 0 accepted\./u);
	assert.match(confirmation, /- \*\*task-54\*\* → coder-a\n  Objective 54/u);
	assert.doesNotMatch(confirmation, /more tasks/u);
});

test("plan registration is one snapshot and amendment requires the exact revision", async () => {
	const compatibility = new FakeCompatibility();
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	assert.equal(ctx.snapshots.length, 1, "roster, DAG, ownership, and acceptance persist atomically");
	assert.equal(uuid, PLAN.members.length);
	assert.equal(runtime.getState().teams.default.plan?.revision, 1);
	assert.equal(compatibility.createCalls, 0, "plan never creates a child");
	await assert.rejects(
		runtime.execute({ action: "plan", expectedRevision: 99, plan: PLAN }, ctx),
		/revision mismatch/u,
	);
	assert.equal(ctx.snapshots.length, 1, "stale amendment has no persistence side effect");
	const amended = structuredClone(PLAN);
	amended.tasks.push({
		id: "task-c",
		memberId: "coder-a",
		objective: "New confirmed task C.",
		dependsOn: ["task-a"],
		ownedPaths: ["src/c"],
		acceptance: ["C is complete."],
	});
	await runtime.execute({ action: "plan", expectedRevision: 1, plan: amended }, ctx);
	assert.equal(runtime.getState().teams.default.plan?.revision, 2);
	assert.equal(ctx.snapshots.length, 2, "amendment appends one new complete snapshot");
	assert.equal(runtime.getState().teams.default.executionTasks["task-c"].status, "PENDING");
});

test("plan validation rejects unsafe paths, cycles, and unordered ownership conflicts before confirmation", async () => {
	assert.equal(normalizeOwnedPath("./src/a/"), "src/a");
	assert.equal(normalizeOwnedPath("wiki/raw/[已看]毕论相关/Attachment and\ndevelopment.md"), "wiki/raw/[已看]毕论相关/Attachment and development.md");
	assert.equal(pathsConflict("src/a", "src/a/file.ts"), true);
	assert.equal(pathsConflict("src/a", "src/ab"), false);
	assert.throws(() => normalizeOwnedPath("../outside"), /cwd-relative|escapes cwd/u);
	assert.throws(() => normalizeOwnedPath("/absolute"), /cwd-relative/u);

	const cases: Array<{ name: string; plan: PlanInput; pattern: RegExp }> = [];
	const absolute = structuredClone(PLAN);
	absolute.tasks[0].ownedPaths = ["/tmp/escape"];
	cases.push({ name: "absolute", plan: absolute, pattern: /cwd-relative/u });
	const cycle = structuredClone(PLAN);
	cycle.tasks[0].dependsOn = ["task-b"];
	cases.push({ name: "cycle", plan: cycle, pattern: /cycle/u });
	const conflict = structuredClone(PLAN);
	conflict.tasks[1].dependsOn = [];
	conflict.tasks[1].ownedPaths = ["src/a/nested"];
	cases.push({ name: "conflict", plan: conflict, pattern: /conflicting owned paths/u });

	for (const item of cases) {
		const compatibility = new FakeCompatibility();
		const runtime = new TeamRuntime(compatibility);
		let confirmations = 0;
		const ctx = context({ confirm: async () => { confirmations++; return true; } });
		await assert.rejects(runtime.execute({ action: "plan", plan: item.plan }, ctx), item.pattern, item.name);
		assert.equal(confirmations, 0, `${item.name} must fail before USER_GATE`);
		assert.equal(ctx.snapshots.length, 0);
		assert.equal(compatibility.createCalls, 0);
	}
});

test("v2 migration preserves authorization and converts active task and rounds to explicit recovery", () => {
	const source = stateWithMembers({ reviewer: { ...existingMember(), status: "RUNNING" } });
	const team = source.teams.default;
	team.executionTasks["task-a"] = {
		id: "task-a",
		memberId: "reviewer",
		status: "RUNNING",
		dependsOn: [],
		packet: { objective: "x", constraints: [], dependencySummaries: {}, ownedPaths: ["src/a"], acceptance: ["x"], relevantPaths: [], outputContract: "x" },
		attempt: 1,
		updatedAt: NOW,
	};
	team.executionTasks["task-b"] = {
		...team.executionTasks["task-a"],
		id: "task-b",
		status: "AUDITING",
	};
	team.reviewRounds["review-1"] = { id: "review-1", reviewerId: "reviewer", targetTaskIds: ["task-b"], status: "RUNNING", attempt: 1, updatedAt: NOW };
	team.expertRounds["expert-1"] = { id: "expert-1", expertId: "reviewer", kind: "product", targetTaskIds: ["task-a"], objective: "x", status: "RUNNING", attempt: 1, updatedAt: NOW };
	const recovered = migrateState(source, NOW).teams.default;
	assert.equal(recovered.members.reviewer.sessionId, "session-1");
	assert.equal(recovered.members.reviewer.configHash, source.teams.default.members.reviewer.configHash);
	assert.equal(recovered.members.reviewer.status, "INTERRUPTED");
	assert.equal(recovered.executionTasks["task-a"].status, "BLOCKED");
	assert.equal(recovered.executionTasks["task-b"].status, "SUBMITTED");
	assert.equal(recovered.reviewRounds["review-1"].status, "BLOCKED");
	assert.equal(recovered.expertRounds["expert-1"].status, "BLOCKED");
});

test("planned dependency and parallel preflight fail before Dashboard or child side effects", async () => {
	const compatibility = new FakeCompatibility();
	const dashboard = new FakeDashboard();
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	// Registration now syncs the read-only roster once; the failed dispatches below
	// must not add another prepare (no Dashboard side effect of their own).
	const preparesAfterPlan = dashboard.prepareCalls.length;
	await assert.rejects(runtime.execute({ action: "run", taskId: "task-b" }, ctx), /unverified dependencies/u);
	await assert.rejects(runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"] }, ctx), /unverified dependencies/u);
	assert.equal(dashboard.prepareCalls.length, preparesAfterPlan);
	assert.equal(compatibility.createCalls, 0);
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "READY");
	assert.equal(runtime.getState().teams.default.executionTasks["task-b"].status, "PENDING");
});

test("planned batches leave no partial RUNNING state on Dashboard, client, or prompt failure", async (t) => {
	const independent = structuredClone(PLAN);
	independent.tasks[1].dependsOn = [];

	await t.test("Dashboard", async () => {
		const compatibility = new FakeCompatibility();
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => dashboard);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx, independent);
		dashboard.failPrepare = new DashboardUnavailableError("DASHBOARD_UNAVAILABLE: test failure");
		await assert.rejects(runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"] }, ctx), /DASHBOARD_UNAVAILABLE/u);
		assert.equal(compatibility.createCalls, 0);
		assert.deepEqual(Object.values(runtime.getState().teams.default.executionTasks).map((task) => task.status), ["READY", "READY"]);
	});

	await t.test("client startup", async () => {
		const compatibility = new FakeCompatibility();
		compatibility.startErrorsByMember["coder-b"] = new Error("client start failed");
		const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx, independent);
		await assert.rejects(runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"] }, ctx), /client start failed/u);
		assert.equal(compatibility.clients.flatMap((client) => client.promptCalls).length, 0);
		assert.equal(Object.values(runtime.getState().teams.default.executionTasks).some((task) => task.status === "RUNNING"), false);
		assert.equal(Object.values(runtime.getState().teams.default.members).some((member) => member.status === "RUNNING"), false);
	});

	await t.test("prompt acceptance", async () => {
		const compatibility = new FakeCompatibility();
		compatibility.blockIdle = true;
		compatibility.promptErrorsByMember["coder-b"] = new Error("prompt transport failed");
		const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx, independent);
		await assert.rejects(runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"] }, ctx), /prompt transport failed/u);
		const team = runtime.getState().teams.default;
		assert.equal(Object.values(team.executionTasks).some((task) => task.status === "RUNNING"), false);
		assert.equal(Object.values(team.members).some((member) => member.status === "RUNNING"), false);
		assert.deepEqual(Object.values(team.executionTasks).map((task) => task.status), ["BLOCKED", "BLOCKED"]);
		assert.equal(compatibility.clients[0].abortCalls, 1, "accepted peer is interrupted before batch failure returns");
	});

	await t.test("prompt preflight rejection is distinct from an accepted provider failure", async () => {
		const rejectedCompatibility = new FakeCompatibility();
		rejectedCompatibility.preflightRejectByMember["coder-a"] = true;
		const rejectedRuntime = new TeamRuntime(rejectedCompatibility, () => NOW, undefined, () => new FakeDashboard());
		const rejectedCtx = context({ mode: "rpc" });
		await registerPlan(rejectedRuntime, rejectedCtx);
		await assert.rejects(rejectedRuntime.execute({ action: "run", taskId: "task-a" }, rejectedCtx), /preflight rejected/u);
		assert.doesNotMatch(rejectedRuntime.getState().teams.default.members["coder-a"].lastError ?? "", /Prompt accepted/u);

		const acceptedCompatibility = new FakeCompatibility();
		acceptedCompatibility.promptErrorsByMember["coder-a"] = new Error("provider failed after acceptance");
		const acceptedRuntime = new TeamRuntime(acceptedCompatibility, () => NOW, undefined, () => new FakeDashboard());
		const acceptedCtx = context({ mode: "rpc" });
		await registerPlan(acceptedRuntime, acceptedCtx);
		await assert.rejects(acceptedRuntime.execute({ action: "run", taskId: "task-a" }, acceptedCtx), /provider failed after acceptance/u);
		assert.match(acceptedRuntime.getState().teams.default.members["coder-a"].lastError ?? "", /Prompt accepted; not replayed/u);
	});

	await t.test("an 8-task prompt failure stops the first wave and blocks every activated target", async () => {
		const plan: PlanInput = {
			members: [
				...Array.from({ length: 8 }, (_, index) => ({
					id: `coder-${index}`,
					kind: "coder" as const,
					role: `Coder ${index}`,
					instructions: `Implement task ${index}.`,
				})),
				{ id: "reviewer", kind: "reviewer", role: "Reviewer", instructions: "Review only.", tools: ["read"] },
			],
			reviewerId: "reviewer",
			tasks: Array.from({ length: 8 }, (_, index) => ({
				id: `task-${index}`,
				memberId: `coder-${index}`,
				objective: `Implement task ${index}.`,
				constraints: [],
				dependsOn: [],
				ownedPaths: [`src/task-${index}`],
				acceptance: [`Task ${index} is complete.`],
				relevantPaths: [`src/task-${index}/index.ts`],
			})),
			acceptance: ["All tasks are verified."],
		};
		const compatibility = new FakeCompatibility();
		compatibility.blockIdle = true;
		compatibility.promptErrorsByMember["coder-1"] = new Error("first wave prompt failed");
		let arrivals = 0;
		let release: () => void = () => undefined;
		const firstWave = new Promise<void>((resolve) => {
			release = resolve;
		});
		for (let index = 0; index < MAX_CONCURRENCY; index++) {
			compatibility.promptGatesByMember[`coder-${index}`] = async () => {
				arrivals++;
				if (arrivals === MAX_CONCURRENCY) release();
				await firstWave;
			};
		}
		const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx, plan);
		await assert.rejects(
			runtime.execute({ action: "parallel", taskIds: plan.tasks.map((task) => task.id) }, ctx),
			/first wave prompt failed/u,
		);
		assert.equal(arrivals, MAX_CONCURRENCY);
		assert.deepEqual(compatibility.clients.slice(0, MAX_CONCURRENCY).map((client) => client.promptCalls.length), [1, 1, 1, 1]);
		assert.deepEqual(compatibility.clients.slice(MAX_CONCURRENCY).map((client) => client.promptCalls.length), [0, 0, 0, 0]);
		assert.equal(
			compatibility.clients.slice(0, MAX_CONCURRENCY).filter((_, index) => index !== 1).every((client) => client.abortCalls === 1),
			true,
			"accepted peers are interrupted before execute rejects",
		);
		const team = runtime.getState().teams.default;
		assert.equal(Object.values(team.members).some((member) => member.status === "RUNNING" || member.status === "STARTING"), false);
		assert.equal(Object.values(team.executionTasks).every((task) => task.status === "BLOCKED"), true);
		assert.equal(
			[...Object.values(team.reviewRounds), ...Object.values(team.expertRounds)].some((round) => round.status === "RUNNING"),
			false,
		);
	});
});

test("planned stop and kill preserve the Session while moving the active task to explicit recovery", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.blockIdle = true;
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx, { ...PLAN, members: PLAN.members.slice(0, 3) });
	const sessionId = runtime.getState().teams.default.members["coder-a"].sessionId;
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	await runtime.execute({ action: "stop", member: { id: "coder-a" } }, ctx);
	let state = runtime.getState();
	assert.equal(state.teams.default.members["coder-a"].sessionId, sessionId);
	assert.equal(state.teams.default.members["coder-a"].status, "INTERRUPTED");
	assert.equal(state.teams.default.executionTasks["task-a"].status, "BLOCKED");

	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	await runtime.execute({ action: "kill", member: { id: "coder-a" } }, ctx);
	state = runtime.getState();
	assert.equal(state.teams.default.members["coder-a"].sessionId, sessionId);
	assert.equal(state.teams.default.members["coder-a"].status, "STOPPED");
	assert.equal(state.teams.default.executionTasks["task-a"].status, "CANCELED");
});

test("member system prompt contains fixed local instructions but no legacy or global coordination context", async () => {
	let options: any;
	const adapter = new PiCompatibilityAdapter({
		version: "0.82.1",
		cliPath: "/tmp/pi-test-cli",
		capabilityOptions: { agentDir: "/nonexistent/pi-agent-team-test-agent-dir" },
		listSessions: async () => [],
		factory: (value) => {
			options = value;
			return new FakeClient("session-1");
		},
	});
	const handle = await adapter.createMemberClient({
		team: "default",
		id: "coder-a",
		role: "Coder",
		instructions: "Only implement the dispatched local task.",
		sessionId: "session-1",
		model: { provider: "test", id: "model" },
		thinking: "medium",
		tools: ["read", "edit"],
		cwd: isolatedCwd(),
		trusted: true,
	});
	try {
		const promptPath = options.args[options.args.indexOf("--append-system-prompt") + 1];
		const prompt = await readFile(promptPath, "utf8");
		assert.match(prompt, /Only implement the dispatched local task/u);
		assert.match(prompt, /carry the report envelope and acceptance/u);
		// 身份块不再复述派发侧的执行规则：那三句已收敛到 TaskPacket 与授权地图，
		// 留在两处就是漂移源，所以这里断言它们不得回归身份块。
		assert.doesNotMatch(
			prompt,
			/current runtime dispatch and its local TaskPacket|never change your task, scope, authority, or acceptance|read-only tools are available, and every mutating tool is blocked/u,
		);
		// 禁止的是旧协作产物/全局上下文；受控成员互通是允许的能力，但必须明说只传信息。
		assert.doesNotMatch(prompt, /brief\.md|roster\.md|notes\/|peer output|global acceptance|parent conversation history:/u);

	} finally {
		await handle.cleanupPrompt();
	}
});

test("planned TaskPacket is minimal and Coder cannot self-verify", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	const result = await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const prompt = compatibility.clients[0].promptCalls[0];
	assert.match(prompt, /Implement task A objective/u);
	assert.match(prompt, /\*\*Owned paths\*\*/u);
	assert.match(prompt, /\*\*Dependencies\*\*/u);
	assert.doesNotMatch(prompt, /Global acceptance marker/u);
	// 授权地图按设计列出其他成员的 id/kind/role、可写路径与一句话任务（目标首行，截断），
	// 好让成员知道该 @ 谁；真正要防的是其他成员的完整任务书与全局验收标记泄进本次派发。
	assert.match(prompt, /\[TEAM SCOPE\]/u);
	assert.match(prompt, /- coder-b — coder · Coder B — owns: src\/b — 任务 task-b \[PENDING\]: Implement task B objective\./u);
	const outsideMap = prompt.slice(prompt.indexOf("[/TEAM SCOPE]"));
	assert.doesNotMatch(outsideMap, /Implement task B objective/u);
	assert.doesNotMatch(prompt, /B is complete\./u);
	assert.equal(result.details.results?.[0].delta?.changed.status, "SUBMITTED");
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "SUBMITTED");
	await assert.rejects(runtime.execute({ action: "run", taskId: "task-a" }, ctx), /cannot start from SUBMITTED/u);
});

test("member and task prompt sections are assembled without replacing the identity boundary", async () => {
	const plan = structuredClone(PLAN);
	plan.members[0].headPrompt = "成员级头部：保持谨慎。";
	plan.members[0].tailPrompt = "成员级尾部：回报前复核。";
	plan.tasks[0].headPrompt = "任务级头部：只处理兼容性。";
	plan.tasks[0].tailPrompt = "任务级尾部：检查边界条件。";
	plan.tasks[0].outputContract = "自定义：摘要必须列出改动文件。";
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx, plan);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const member = compatibility.membersSeen[0];
	assert.equal(member.headPrompt, "成员级头部：保持谨慎。");
	assert.equal(member.tailPrompt, "成员级尾部：回报前复核。");
	const prompt = compatibility.clients[0].promptCalls[0];
	const positions = [
		prompt.indexOf("任务级头部：只处理兼容性。"),
		prompt.indexOf("## Execution Task: task-a"),
		prompt.indexOf("成员级尾部：回报前复核。"),
		prompt.indexOf("任务级尾部：检查边界条件。"),
		prompt.indexOf("Authoritative report envelope"),
	];
	assert.ok(positions.every((position) => position >= 0));
	assert.deepEqual([...positions].sort((a, b) => a - b), positions);
	// 运行时协议从任务定义里剥掉，自定义部分原样保留。
	assert.doesNotMatch(prompt, /type=execution, taskId exactly task-a/u);
	assert.match(prompt, /自定义：摘要必须列出改动文件。/u);
	assert.match(prompt, /Authoritative report envelope/u);
});

test("only a final review receives global acceptance", async () => {
	const plan = structuredClone(PLAN);
	plan.tasks = [plan.tasks[0]];
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember.reviewer = reviewReport("final-review", [{ taskId: "task-a", verdict: "VERIFIED" }]);
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx, plan);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	assert.doesNotMatch(compatibility.clients[0].promptCalls[0], /Global acceptance marker/u);
	await runtime.execute({ action: "review", reviewRoundId: "final-review", taskIds: ["task-a"], background: false }, ctx);
	assert.match(compatibility.clients[1].promptCalls[0], /\*\*Global acceptance\*\*/u);
	assert.match(compatibility.clients[1].promptCalls[0], /Global acceptance marker/u);
	assert.deepEqual(runtime.getState().teams.default.plan?.acceptance, ["Global acceptance marker."]);
});

test("background planned review and expert dispatches terminate while their members remain RUNNING", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember.reviewer = reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]);
	compatibility.outputsByMember.optimizer = expertReport("expert-1");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);

	compatibility.blockIdle = true;
	const review = await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"] }, ctx);
	assert.equal(review.terminate, true);
	assert.equal(review.details.results?.[0].status, "RUNNING");
	assert.equal(runtime.getState().teams.default.members.reviewer.status, "RUNNING");
	compatibility.clients[1].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "VERIFIED");

	const expert = await runtime.execute({
		action: "expert",
		expertRoundId: "expert-1",
		expertId: "optimizer",
		taskIds: ["task-a"],
		objective: "Inspect verified evidence.",
	}, ctx);
	assert.equal(expert.terminate, true);
	assert.equal(expert.details.results?.[0].status, "RUNNING");
	assert.equal(runtime.getState().teams.default.members.optimizer.status, "RUNNING");
	compatibility.clients[2].completeIdle();
	await waitFor(() => runtime.getState().teams.default.expertRounds["expert-1"].status === "COMPLETED");
});

test("report parser accepts canonical and fenced envelopes and classifies invalid reports", () => {
	const execution = executionReport("task-a");
	assert.equal(parseReportEnvelope(execution, "execution").type, "execution");
	assert.equal(parseReportEnvelope(`  \n\`\`\`json\n${execution.split("\n").at(-1)}\n\`\`\`\n `, "execution").type, "execution");
	// 说明文字后跟最后一个 fenced 块也接受；块后还有内容仍拒绝。
	const line = execution.split("\n").at(-1)!;
	assert.equal(parseReportEnvelope(`说明。\n\`\`\`json\n${line}\n\`\`\``, "execution").type, "execution");
	assert.equal(parseReportEnvelope(`示例：\n\`\`\`\nnot json\n\`\`\`\n报告：\n\`\`\`json\n${line}\n\`\`\``, "execution").type, "execution");
	assert.throws(() => parseReportEnvelope(`说明。\n\`\`\`json\n${line}\n\`\`\`\ntrailing`, "execution"), (error: any) => error.code === "REPORT_ENVELOPE_MISSING");
	// 正文里出现示例代码块 + 末尾裸 JSON：按契约成立，曾因宽松判据被误判为二义。
	assert.equal(
		parseReportEnvelope(`复核说明：\n\`\`\`\nnot an envelope\n\`\`\`\n结论如下。\n${line}`, "execution").type,
		"execution",
	);
	assert.equal(parseReportEnvelope(reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]), "review").type, "review");
	assert.throws(() => parseReportEnvelope(`${execution}\ntrailing prose`, "execution"), (error: any) => error.code === "REPORT_ENVELOPE_MISSING");
	assert.equal(parseReportEnvelope(expertReport("expert-1"), "expert").type, "expert");
	assert.throws(() => parseReportEnvelope("", "execution"), (error: any) => error.code === "REPORT_NO_ASSISTANT_TEXT");
	assert.throws(() => parseReportEnvelope("prose only", "execution"), (error: any) => error.code === "REPORT_ENVELOPE_MISSING");
	assert.throws(() => parseReportEnvelope('{"agent_team_report":}', "execution"), (error: any) => error.code === "REPORT_JSON_INVALID");
	assert.throws(
		() => parseReportEnvelope(JSON.stringify({ agent_team_report: { type: "execution", taskId: "task-a", status: "VERIFIED", summary: "x", evidence: [], requests: [] } }), "execution"),
		/SUBMITTED or BLOCKED/u,
	);
	assert.throws(
		() => parseReportEnvelope(JSON.stringify({ agent_team_report: { type: "expert", expertRoundId: "x", summary: "x", evidence: [], requests: [], extra: true } }), "expert"),
		/unsupported fields/u,
	);
	assert.throws(
		() => parseReportEnvelope(JSON.stringify({ agent_team_report: { type: "expert", expertRoundId: "x", summary: "x".repeat(2001), evidence: [], requests: [] } }), "expert"),
		/1-2000/u,
	);
});

test("successful native retry clears the transient assistant failure", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.autoRetryByMember["coder-a"] = true;
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const team = runtime.getState().teams.default;
	assert.equal(team.executionTasks["task-a"].status, "SUBMITTED");
	assert.equal(team.members["coder-a"].status, "IDLE");
	assert.equal(team.members["coder-a"].health?.autoRetries, 1);
});

test("Loop uses same-task fix attempts and only Reviewer verifies and unlocks dependencies", async () => {
	const fixPrompt = "Fix only task-a boundary; keep API stable; report evidence.";
	const compatibility = new FakeCompatibility();
	compatibility.roundOutputsByMember["coder-a"] = [
		executionReport("task-a", "SUBMITTED", "attempt one"),
		executionReport("task-a", "SUBMITTED", "attempt two"),
	];
	compatibility.roundOutputsByMember.reviewer = [
		reviewReport("review-1", [{ taskId: "task-a", verdict: "FIX_REQUIRED", fix_prompt: fixPrompt }]),
		reviewReport("review-2", [{ taskId: "task-a", verdict: "VERIFIED" }]),
	];
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	assert.doesNotMatch(compatibility.clients[1].promptCalls[0], /globalAcceptance|Global acceptance marker/u);
	let task = runtime.getState().teams.default.executionTasks["task-a"];
	assert.equal(task.status, "FIX_REQUIRED");
	assert.equal(task.fixPrompt, fixPrompt);
	assert.equal(task.attempt, 1);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	assert.match(compatibility.clients[0].promptCalls[1], new RegExp(fixPrompt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
	await runtime.execute({ action: "review", reviewRoundId: "review-2", taskIds: ["task-a"], background: false }, ctx);
	task = runtime.getState().teams.default.executionTasks["task-a"];
	assert.equal(task.status, "VERIFIED");
	assert.equal(task.attempt, 2, "fix is an attempt on the original task");
	assert.equal(runtime.getState().teams.default.executionTasks["task-b"].status, "READY");
	assert.equal(Object.keys(runtime.getState().teams.default.executionTasks).length, PLAN.tasks.length);
});

test("invalid execution report holds ownership and requires explicit recovery", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = "Implementation prose without an envelope.";
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	const result = await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "REPORT_INVALID");
	assert.equal(result.details.results?.[0].delta?.changed.status, "REPORT_INVALID");
	assert.match(runtime.getState().teams.default.executionTasks["task-a"].lastIssue ?? "", /REPORT_ENVELOPE_MISSING/u);
	assert.ok(runtime.getState().teams.default.executionTasks["task-a"].outputPath, "invalid report keeps the full round output path");
	assert.equal(result.details.results?.[0].outputPath, runtime.getState().teams.default.executionTasks["task-a"].outputPath);
	assert.equal(runtime.getState().teams.default.executionTasks["task-b"].status, "PENDING");
});

test("no new assistant text becomes a classified REPORT_INVALID without reusing prior output", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = "";
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	const result = await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const task = runtime.getState().teams.default.executionTasks["task-a"];
	assert.equal(task.status, "REPORT_INVALID");
	assert.match(task.lastIssue ?? "", /REPORT_NO_ASSISTANT_TEXT/u);
	assert.equal(result.details.results?.[0].output, "");
	assert.equal(task.outputPath, undefined);
});

test("target mismatch is classified and preserves the member body", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("wrong-task");
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const task = runtime.getState().teams.default.executionTasks["task-a"];
	assert.match(task.lastIssue ?? "", /REPORT_TARGET_MISMATCH/u);
	assert.ok(task.outputPath);
	assert.match(await readFile(task.outputPath!, "utf8"), /wrong-task/u);
});

test("read-only ExpertRound records evidence without ownership or verdict changes", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember.reviewer = reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]);
	compatibility.outputsByMember.optimizer = expertReport("opt-1", "NO_CANDIDATE after scanning src/a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	await runtime.execute({ action: "expert", expertRoundId: "opt-1", expertId: "optimizer", taskIds: ["task-a"], objective: "Find low-risk candidates.", background: false }, ctx);
	const team = runtime.getState().teams.default;
	assert.equal(team.expertRounds["opt-1"].status, "COMPLETED");
	assert.equal(team.expertRounds["opt-1"].summary, "NO_CANDIDATE after scanning src/a");
	assert.equal(team.executionTasks["task-a"].status, "VERIFIED");
});

test("every dispatch ends with the literal envelope shell the member must copy", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember.reviewer = reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]);
	compatibility.outputsByMember.optimizer = expertReport("opt-1", "NO_CANDIDATE after scanning src/a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	await runtime.execute({ action: "expert", expertRoundId: "opt-1", expertId: "optimizer", taskIds: ["task-a"], objective: "Find low-risk candidates.", background: false }, ctx);
	const [execution, review, expert] = compatibility.clients.map((client) => client.promptCalls[0]);
	// 汇报模板是成员读到的最后一段，只教 <report> 块，不再出现旧 JSON 外壳。
	assert.match(execution, /Authoritative report envelope/u);
	assert.equal(execution.includes("agent_team_report"), false);
	assert.equal(review.includes("agent_team_report"), false);
	assert.equal(expert.includes("agent_team_report"), false);
	assert.ok(execution.trimEnd().endsWith("</report>"));
	assert.match(execution, /<report>\nstatus: SUBMITTED\nsummary:/u);
	assert.ok(review.trimEnd().endsWith("</report>"));
	assert.match(review, /<report>\nsummary:[\s\S]*verdict: pipe VERIFIED/u);
	assert.ok(expert.trimEnd().endsWith("</report>"));
	assert.match(expert, /<report>\nsummary:/u);
	assert.doesNotMatch(expert, /<report>\nstatus:/u);
	// 旧的一段式字段枚举已被 <report> 块模板取代。
	assert.doesNotMatch(review, /type=review, reviewRoundId exactly/u);
	assert.doesNotMatch(expert, /type=expert, expertRoundId exactly/u);
});

test("planned background completion sends compact delta and compact/full status split", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = `PRIVATE BODY MUST NOT BE IN DELTA\n${JSON.stringify({ agent_team_report: { type: "execution", taskId: "task-a", status: "SUBMITTED", summary: "short public summary", evidence: [], requests: [{ kind: "question", text: "Leader choose next review batch." }] } })}`;
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	const dispatch = await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
	assert.equal(dispatch.terminate, true);
	await waitFor(() => ctx.messages.length === 1);
	assert.deepEqual(ctx.messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(ctx.snapshots.at(-1)?.teams.default.executionTasks["task-a"].status, "SUBMITTED", "completion is persisted before notification");
	assert.match(ctx.messages[0].message.content, /execution\/task-a -> SUBMITTED/u);
	assert.match(ctx.messages[0].message.content, /short public summary/u);
	assert.match(ctx.messages[0].message.content, /Leader choose next review batch/u);
	assert.doesNotMatch(ctx.messages[0].message.content, /PRIVATE BODY/u);
	assert.deepEqual(Object.keys(ctx.messages[0].message.details as object), ["delta"]);
	const compact = await runtime.execute({ action: "status" }, ctx);
	assert.equal(compact.details.state, undefined);
	assert.match(compact.content[0].text, /Task counts/u);
	assert.doesNotMatch(compact.content[0].text, /Implement task A objective/u);
	const full = await runtime.execute({ action: "status", full: true }, ctx);
	assert.ok(full.details.state);
	assert.match(full.content[0].text, /Implement task A objective/u);
	assert.match(full.content[0].text, /ownedPaths/u);
	const waited = await runtime.execute({ action: "wait", member: { id: "coder-a" } }, ctx);
	assert.equal(waited.terminate, undefined);
	assert.match(waited.details.results?.[0].output ?? "", /PRIVATE BODY/u, "wait explicitly collects the full result");
});

test("parallel background completions share one parent follow-up", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember["coder-b"] = executionReport("task-b");
	const plan = structuredClone(PLAN);
	plan.tasks[1].dependsOn = [];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx, plan);
	await runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b"], background: true }, ctx);
	await waitFor(() => ctx.messages.length === 1);
	assert.equal((ctx.messages[0].message.details as { completions: unknown[] }).completions.length, 2);
	assert.match(ctx.messages[0].message.content, /execution\/task-a/u);
	assert.match(ctx.messages[0].message.content, /execution\/task-b/u);
});

test("planned workspace is minimal and only Pi native auto-compaction remains wired", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-agent-team-planned-workspace-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.contextUsage = { tokens: 9_000, contextWindow: 10_000, percent: 90 };
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({ cwd: dir, mode: "json" });
	await registerPlan(runtime, ctx);
	const workspace = join(dir, ".pi", "agent-team", "default");
	assert.match(await readFile(join(workspace, "leader", "plan.md"), "utf8"), /Revision: 1/u);
	for (const member of PLAN.members) assert.ok((await stat(join(workspace, "members", member.id, "identity.md"))).isFile());
	await assert.rejects(readFile(join(workspace, "brief.md")), /ENOENT/u);
	await assert.rejects(readFile(join(workspace, "leader", "roster.md")), /ENOENT/u);
	await assert.rejects(stat(join(workspace, "notes")), /ENOENT/u);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const client = compatibility.clients[0];
	assert.deepEqual(client.setAutoCompactionCalls, [true]);
	assert.equal(client.manualCompactionCalls.length, 0, "settled runs never invoke orchestrator-side compaction");
	assert.deepEqual(await readdir(join(workspace, "members", "coder-a")), ["identity.md"]);
});

test("four explicit canonical models remain distinct in state and client creation", async () => {
	const models = ["alpha/a", "beta/b", "gamma/c", "delta/d"];
	const plan: PlanInput = {
		members: [
			{ id: "coder-a", kind: "coder", role: "Coder A", instructions: "Implement A.", model: models[0] },
			{ id: "coder-b", kind: "coder", role: "Coder B", instructions: "Implement B.", model: models[1] },
			{ id: "coder-c", kind: "coder", role: "Coder C", instructions: "Implement C.", model: models[2] },
			{ id: "reviewer", kind: "reviewer", role: "Reviewer", instructions: "Review only.", model: models[3], tools: ["read"] },
		],
		reviewerId: "reviewer",
		tasks: [
			{ id: "task-a", memberId: "coder-a", objective: "A", ownedPaths: ["src/a"], acceptance: ["A done"] },
			{ id: "task-b", memberId: "coder-b", objective: "B", ownedPaths: ["src/b"], acceptance: ["B done"] },
			{ id: "task-c", memberId: "coder-c", objective: "C", ownedPaths: ["src/c"], acceptance: ["C done"] },
		],
		acceptance: ["All done"],
	};
	const compatibility = new FakeCompatibility();
	for (const taskId of ["task-a", "task-b", "task-c"]) {
		compatibility.outputsByMember[`coder-${taskId.at(-1)}`] = executionReport(taskId);
	}
	compatibility.outputsByMember.reviewer = reviewReport("review-models", [
		{ taskId: "task-a", verdict: "VERIFIED" },
		{ taskId: "task-b", verdict: "VERIFIED" },
		{ taskId: "task-c", verdict: "VERIFIED" },
	]);
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `model-session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({
		model: { provider: "root", id: "main" },
		listModels: () => models.map((value) => {
			const slash = value.indexOf("/");
			return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
		}),
	});
	await registerPlan(runtime, ctx, plan);
	assert.deepEqual(
		Object.values(runtime.getState().teams.default.members).map((member) => `${member.model.provider}/${member.model.id}`),
		models,
	);
	await runtime.execute({ action: "parallel", taskIds: ["task-a", "task-b", "task-c"], background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-models", taskIds: ["task-a", "task-b", "task-c"], background: false }, ctx);
	assert.deepEqual(
		Object.fromEntries(compatibility.membersSeen.map((member) => [member.id, `${member.model.provider}/${member.model.id}`])),
		{ "coder-a": models[0], "coder-b": models[1], "coder-c": models[2], reviewer: models[3] },
	);
});

test("invalid explicit plan model fails before every observable side effect", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-agent-team-invalid-model-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const compatibility = new FakeCompatibility();
	let uuid = 0;
	let dashboardCreates = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `invalid-session-${++uuid}`, () => {
		dashboardCreates++;
		return new FakeDashboard();
	});
	const ctx = context({
		cwd: dir,
		listModels: () => [{ provider: "valid", id: "model" }],
	});
	const plan: PlanInput = {
		members: [
			{ id: "coder-a", kind: "coder", role: "Coder", instructions: "Code.", model: "missing/model" },
			{ id: "reviewer", kind: "reviewer", role: "Reviewer", instructions: "Review.", tools: ["read"] },
		],
		reviewerId: "reviewer",
		tasks: [{ id: "task-a", memberId: "coder-a", objective: "A", ownedPaths: ["src/a"], acceptance: ["Done"] }],
		acceptance: ["Done"],
	};
	await assert.rejects(runtime.execute({ action: "plan", plan }, ctx), /Member coder-a requested unavailable model missing\/model.*no exact canonical/u);
	assert.deepEqual(runtime.getState().teams, {});
	assert.equal(uuid, 0);
	assert.equal(ctx.snapshots.length, 0);
	assert.equal(compatibility.createCalls, 0);
	assert.equal(dashboardCreates, 0);
	await assert.rejects(stat(join(dir, ".pi", "agent-team", "default")), /ENOENT/u);
});

test("new member omission inherits parent while amendment omission preserves switched model", async () => {
	const compatibility = new FakeCompatibility();
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `inherit-session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({
		listModels: () => [
			{ provider: "test", id: "model" },
			{ provider: "test", id: "other" },
		],
	});
	await registerPlan(runtime, ctx);
	assert.equal(runtime.getState().teams.default.members["coder-a"].model.id, "model");
	await runtime.execute({ action: "set-model", member: { id: "coder-a", model: "test/other" } }, ctx);
	const stagedHealth = runtime.getState().teams.default.members["coder-a"].health!;
	assert.equal(stagedHealth.configModel, "test/other");
	assert.equal(stagedHealth.rpcModel, undefined, "a staged switch without a live child must not invent RPC evidence");
	await runtime.execute({ action: "plan", expectedRevision: 1, plan: PLAN }, ctx);
	assert.deepEqual(runtime.getState().teams.default.members["coder-a"].model, { provider: "test", id: "other" });
	assert.equal(runtime.getState().teams.default.plan?.revision, 2);
});

test("tool and Dashboard reject model changes while a member is active", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.blockIdle = true;
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `active-session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({
		listModels: () => [
			{ provider: "test", id: "model" },
			{ provider: "test", id: "other" },
		],
	});
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: true }, ctx);
	await waitFor(() => runtime.getState().teams.default.members["coder-a"].status === "RUNNING");
	await assert.rejects(
		runtime.execute({ action: "set-model", member: { id: "coder-a", model: "test/other", thinking: "high" } }, ctx),
		/call stop first/u,
	);
	await assert.rejects(runtime.setModelFromDashboard("default", "coder-a", "test/other", "high", ctx), /call stop first/u);
	assert.deepEqual(runtime.getState().teams.default.members["coder-a"].model, { provider: "test", id: "model" });
	assert.equal(runtime.getState().teams.default.members["coder-a"].thinking, "medium");
	await runtime.execute({ action: "stop", member: { id: "coder-a" } }, ctx);
});

test("idle live switch persists only after model and thinking RPC verification", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `switch-session-${++uuid}`, () => new FakeDashboard());
	const ctx = context({
		listModels: () => [
			{ provider: "test", id: "model" },
			{ provider: "test", id: "other" },
		],
	});
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "set-model", member: { id: "coder-a", model: "test/other", thinking: "high" } }, ctx);
	assert.deepEqual(runtime.getState().teams.default.members["coder-a"].model, { provider: "test", id: "other" });
	assert.equal(runtime.getState().teams.default.members["coder-a"].thinking, "high");
	let health = runtime.getState().teams.default.members["coder-a"].health!;
	assert.equal(health.configModel, "test/other");
	assert.equal(health.rpcModel, "test/other", "verified live switch refreshes RPC model evidence");
	assert.equal(health.firstReplyModel, undefined, "old-model reply evidence is cleared until the next real response");
	assert.deepEqual(runtime.getState().teams.default.members["coder-a"].approvedModel, { provider: "test", id: "model" }, "plan 批准模型不随 set-model 改变");
	assert.equal(health.modelDrift, true, "授权漂移在健康快照里可见");
	compatibility.clients[0].ignoreModelUpdates = true;
	await assert.rejects(
		runtime.execute({ action: "set-model", member: { id: "coder-a", model: "test/model", thinking: "low" } }, ctx),
		/verification failed/u,
	);
	assert.deepEqual(runtime.getState().teams.default.members["coder-a"].model, { provider: "test", id: "other" });
	assert.equal(runtime.getState().teams.default.members["coder-a"].thinking, "high");
	health = runtime.getState().teams.default.members["coder-a"].health!;
	assert.equal(health.configModel, "test/other");
	assert.equal(health.rpcModel, "test/other", "failed switch preserves prior verified evidence");
});

test("child startup requires an observable exact model before prompt", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.stateModel = "";
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `startup-session-${++uuid}`, () => new FakeDashboard());
	const ctx = context();
	await registerPlan(runtime, ctx);
	await assert.rejects(runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx), /Child model mismatch: expected test\/model, got <missing>/u);
	assert.equal(compatibility.clients[0].promptCalls.length, 0);
	assert.equal(runtime.getState().teams.default.members["coder-a"].status, "ERROR");
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "READY");
});

test("first assistant model mismatch or missing metadata fails without replay", async (t) => {
	for (const [label, responseModel] of [["mismatch", "other/model"], ["missing", null]] as const) {
		await t.test(label, async () => {
			const compatibility = new FakeCompatibility();
			compatibility.responseModel = responseModel;
			compatibility.outputsByMember["coder-a"] = executionReport("task-a");
			let uuid = 0;
			const runtime = new TeamRuntime(compatibility, () => NOW, () => `${label}-session-${++uuid}`, () => new FakeDashboard());
			const ctx = context();
			await registerPlan(runtime, ctx);
			await assert.rejects(runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx), /First assistant response model mismatch/u);
			const team = runtime.getState().teams.default;
			assert.equal(team.members["coder-a"].status, "ERROR");
			assert.equal(team.executionTasks["task-a"].status, "BLOCKED");
			assert.match(team.executionTasks["task-a"].lastIssue ?? "", /Prompt accepted; not replayed/u);
			assert.equal(compatibility.clients[0].promptCalls.length, 1);
			assert.equal(compatibility.clients[0].stopCalls, 1);
		});
	}
});

test("inline markdown renderer keeps fences, envelopes, list numbering, and quotes", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	const extractSource = (name: string): string => {
		const at = html.indexOf(`const ${name} = `);
		assert.ok(at >= 0, `extracts ${name} from inline script`);
		let depth = 0;
		let end = -1;
		for (let i = html.indexOf("{", at); i < html.length; i += 1) {
			if (html[i] === "{") depth += 1;
			else if (html[i] === "}") {
				depth -= 1;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		assert.ok(end > at, `closes ${name}`);
		return html.slice(at, end + 1);
	};
	const shimText = (value: string): any => ({
		nodeType: 3,
		text: value,
		childNodes: [],
		append: () => {},
		get textContent() {
			return this.text;
		},
	});
	const shimElement = (tagName: string): any => {
		const el: any = {
			tagName: tagName.toUpperCase(),
			className: "",
			dataset: {},
			childNodes: [],
			append(...kids: any[]) {
				el.childNodes.push(...kids);
			},
		};
		Object.defineProperty(el, "lastChild", { get: () => el.childNodes.at(-1) ?? null });
		Object.defineProperty(el, "textContent", {
			get: () => el.childNodes.map((child: any) => child.textContent).join(""),
			set: (value: string) => {
				el.childNodes.push(shimText(value));
			},
		});
		return el;
	};
	const shimDocument = {
		createElement: (tag: string) => shimElement(tag),
		createTextNode: (value: string) => shimText(value),
	};
	const loadRenderer = () => {
		const source = ["splitInline", "appendInline", "renderMarkdown"].map(extractSource).join("\n");
		return new Function("document", `"use strict";\n${source}\nreturn { splitInline, appendInline, renderMarkdown };`)(shimDocument);
	};
	const render = (input: string) => loadRenderer().renderMarkdown(input).childNodes;

	// (a) fenced json block becomes pre>code.lang-json with indentation preserved verbatim
	const fenced = render("before\n```json\n{\n  \"kept\": \"  indent\"\n}\n```\nafter");
	assert.equal(fenced.length, 3);
	assert.equal(fenced[0].tagName, "P");
	assert.equal(fenced[1].tagName, "PRE");
	assert.equal(fenced[1].childNodes[0].tagName, "CODE");
	assert.equal(fenced[1].dataset.lang, "json", "语言标签写在 pre 上，代码仍是第一个子节点");
	assert.equal(fenced[1].childNodes[0].className, "lang-json");
	assert.equal(fenced[1].childNodes[0].textContent, '{\n  "kept": "  indent"\n}\n');
	assert.equal(fenced[2].tagName, "P");

	// (b) single-line agent_team_report envelope becomes pre>code.lang-json; unparseable lookalike stays prose
	const envelopeLine = '{"agent_team_report":{"type":"execution","taskId":"task-a","status":"SUBMITTED","summary":"s","evidence":[],"requests":[]}}';
	const enveloped = render(`body line\n${envelopeLine}`);
	assert.equal(enveloped.length, 2);
	assert.equal(enveloped[1].tagName, "PRE");
	assert.equal(enveloped[1].childNodes[0].className, "lang-json");
	assert.equal(enveloped[1].dataset.lang, "json", "envelope 也带语言标签");
	assert.equal(enveloped[1].childNodes[0].textContent, envelopeLine);
	const malformed = render('{"agent_team_report": definitely not json}');
	assert.equal(malformed.length, 1);
	assert.equal(malformed[0].tagName, "P");

	// (b2) <report>...</report> block also renders as a code block
	const reportBlock = render("short note\n<report>\nstatus: SUBMITTED\nsummary: 完成了\n</report>");
	assert.equal(reportBlock.length, 2);
	assert.equal(reportBlock[0].tagName, "P");
	assert.equal(reportBlock[1].tagName, "PRE");
	assert.equal(reportBlock[1].dataset.lang, "report");
	assert.equal(reportBlock[1].childNodes[0].className, "lang-report");
	assert.equal(reportBlock[1].childNodes[0].textContent, "<report>\nstatus: SUBMITTED\nsummary: 完成了\n</report>");

	// (c) ordered lists keep source numbering via start; plain prose terminates the list
	const ordered = render("intro\n3. third\n4. fourth\nprose breaks it\n9. ninth");
	assert.equal(ordered.length, 4);
	assert.equal(ordered[0].tagName, "P");
	assert.equal(ordered[1].tagName, "OL");
	assert.equal(ordered[1].start, 3);
	assert.deepEqual(ordered[1].childNodes.map((li: any) => li.textContent), ["third", "fourth"]);
	assert.equal(ordered[2].tagName, "P");
	assert.equal(ordered[3].tagName, "OL");
	assert.equal(ordered[3].start, 9);

	// (e) an info string with a path still opens one block and the closing fence still closes it
	const info = render("```ts:src/app.ts\nconst x = 1;\n```\ntail");
	assert.equal(info.length, 2);
	assert.equal(info[0].tagName, "PRE");
	assert.equal(info[0].dataset.lang, undefined, "非标识符信息串不作为语言标签");
	assert.equal(info[0].childNodes[0].textContent, "const x = 1;\n");
	assert.equal(info[1].tagName, "P");
	assert.equal(info[1].textContent, "tail", "闭合围栏不会再吞掉后文");

	// (d) consecutive "> " lines merge into a single blockquote
	const quoted = render("> first quoted\n> second quoted");
	assert.equal(quoted.length, 1);
	assert.equal(quoted[0].tagName, "BLOCKQUOTE");
	assert.equal(quoted[0].textContent, "first quoted\nsecond quoted");
});

// ---------------------------------------------------------------------------
// Leader control-plane regression: steer (only active members), pause/resume soft
// interrupt, controlled member messages, pending request lifecycle, health alerts.
// ---------------------------------------------------------------------------

test("steer injects only into an active member run via the public steer RPC", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.blockIdle = true;
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	assert.equal(runtime.getState().teams.default.members["coder-a"].status, "RUNNING");

	const result = await runtime.execute({ action: "steer", member: { id: "coder-a" }, message: "缩小范围,只修契约" }, ctx);
	assert.match(result.content[0].text, /Steered default\/coder-a/u);
	assert.deepEqual(compatibility.clients[0].steerCalls, ["缩小范围,只修契约"]);

	await assert.rejects(
		runtime.execute({ action: "steer", member: { id: "coder-b" }, message: "不该注入" }, ctx),
		/is not running; steer only injects into an active run/u,
	);
	assert.equal(compatibility.clients[0].steerCalls.length, 1, "rejected steer never touches the RPC");

	compatibility.clients[0].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
});

test("steer refuses a client without the public steer surface instead of faking a freeze RPC", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.steerMissing = true;
	compatibility.blockIdle = true;
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	await assert.rejects(
		runtime.execute({ action: "steer", member: { id: "coder-a" }, message: "hi" }, ctx),
		/does not expose public steer/u,
	);
	compatibility.clients[0].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
});

test("pause is a soft interrupt that keeps the child and resume explicitly re-dispatches the same task", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.roundOutputsByMember["coder-a"] = [
		executionReport("task-a"),
		executionReport("task-a", "SUBMITTED", "resumed execution summary"),
	];
	compatibility.blockIdle = true;
	let uuid = 0;
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	const sessionId = runtime.getState().teams.default.members["coder-a"].sessionId;
	const client = compatibility.clients[0];

	const paused = await runtime.execute({ action: "pause", taskId: "task-a" }, ctx);
	assert.match(paused.content[0].text, /Paused task-a \(coder-a\): BLOCKED/u);
	assert.match(paused.content[0].text, /resume with taskId to explicitly re-dispatch \(attempt 2\); nothing is replayed automatically/u);
	assert.equal(client.abortCalls, 1, "pause reuses the soft-abort control");
	assert.equal(client.stopCalls, 0, "child client survives the pause");
	let state = runtime.getState();
	assert.equal(state.teams.default.members["coder-a"].sessionId, sessionId, "session is preserved");
	assert.equal(state.teams.default.members["coder-a"].status, "INTERRUPTED");
	assert.equal(state.teams.default.executionTasks["task-a"].status, "BLOCKED");
	assert.match(state.teams.default.executionTasks["task-a"].lastIssue ?? "", /not replayed/u);

	await assert.rejects(runtime.execute({ action: "pause", taskId: "task-a" }, ctx), /only a RUNNING task can be paused/u);

	// resume is run's explicit dispatch path: same task, next attempt, same session.
	const resumed = await runtime.execute({ action: "resume", taskId: "task-a", background: true }, ctx);
	assert.equal(resumed.details.results?.[0]?.status, "RUNNING");
	state = runtime.getState();
	assert.equal(state.teams.default.executionTasks["task-a"].status, "RUNNING");
	assert.equal(state.teams.default.executionTasks["task-a"].attempt, 2);
	assert.equal(state.teams.default.members["coder-a"].sessionId, sessionId);
	assert.match(client.promptCalls[1], /Execute planned task task-a, attempt 2/u);
	client.completeIdle();
	await runtime.execute({ action: "wait", member: { id: "coder-a" }, timeout: 1_000 }, ctx);
	state = runtime.getState();
	assert.equal(state.teams.default.executionTasks["task-a"].status, "SUBMITTED");

	await assert.rejects(runtime.execute({ action: "resume", taskId: "task-a" }, ctx), /cannot start from SUBMITTED/u);
});

test("pending request lifecycle: OPEN, answered, injected on the source's next dispatch, then RESOLVED", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.roundOutputsByMember["coder-a"] = [
		executionReportWith("task-a", {
			requests: [
				{ kind: "question", text: "范围是否含迁移脚本?" },
				{ kind: "scope", text: "可以扩展测试吗?" },
			],
		}),
		executionReportWith("task-a", { summary: "attempt two" }),
	];
	compatibility.roundOutputsByMember.reviewer = [
		reviewReport("review-1", [{ taskId: "task-a", verdict: "FIX_REQUIRED", fix_prompt: "请按答复收敛范围。" }]),
		reviewReport("review-2", [{ taskId: "task-a", verdict: "VERIFIED" }]),
	];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	let requests = runtime.getState().teams.default.pendingRequests;
	assert.equal(requests.length, 2);
	assert.equal(requests.every((request) => request.status === "OPEN"), true);
	const [answeredId, closedId] = requests.map((request) => request.id);

	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	const answered = await runtime.execute({ action: "answer-request", requestId: answeredId, answer: "包含迁移脚本" }, ctx);
	assert.match(answered.content[0].text, /injected only into that source's next explicit dispatch/u);
	const closed = await runtime.execute({ action: "resolve-request", requestId: closedId }, ctx);
	assert.match(closed.content[0].text, /will not be injected or re-raised/u);
	requests = runtime.getState().teams.default.pendingRequests;
	assert.equal(requests.find((request) => request.id === answeredId)?.status, "ANSWERED");
	assert.equal(requests.find((request) => request.id === answeredId)?.answer, "包含迁移脚本");
	assert.equal(requests.find((request) => request.id === closedId)?.status, "RESOLVED");

	await assert.rejects(
		runtime.execute({ action: "answer-request", requestId: closedId, answer: "迟到答复" }, ctx),
		/only OPEN requests can be answered/u,
	);

	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const prompt = compatibility.clients[0].promptCalls[1];
	assert.match(prompt, /Leader answers to your earlier requests/u);
	assert.match(prompt, /包含迁移脚本/u);
	assert.doesNotMatch(prompt, /扩展测试|迟到答复/u, "resolved requests are never injected");
	requests = runtime.getState().teams.default.pendingRequests;
	assert.equal(requests.find((request) => request.id === answeredId)?.status, "RESOLVED", "injection consumes the answer");
	assert.equal(requests.find((request) => request.id === closedId)?.status, "RESOLVED");
	await assert.rejects(
		runtime.execute({ action: "resolve-request", requestId: answeredId }, ctx),
		/already RESOLVED/u,
	);

	await runtime.execute({ action: "review", reviewRoundId: "review-2", taskIds: ["task-a"], background: false }, ctx);
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "VERIFIED");
});

test("answered review requests are consumed by the reviewer's next explicit round, not stranded on the old round id", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.roundOutputsByMember["coder-a"] = [
		executionReport("task-a", "SUBMITTED", "first submission"),
		executionReport("task-a", "SUBMITTED", "fixed submission"),
	];
	compatibility.roundOutputsByMember.reviewer = [
		reviewReportWith(
			"review-1",
			[{ taskId: "task-a", verdict: "FIX_REQUIRED", fix_prompt: "按答复修正。" }],
			[{ kind: "question", text: "下一轮是否检查迁移兼容?" }],
		),
		reviewReport("review-2", [{ taskId: "task-a", verdict: "VERIFIED" }]),
	];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard());
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	const request = runtime.getState().teams.default.pendingRequests.find((candidate) => candidate.fromType === "review")!;
	assert.equal(request.status, "OPEN");
	await runtime.execute({ action: "answer-request", requestId: request.id, answer: "需要检查迁移兼容" }, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	await runtime.execute({ action: "review", reviewRoundId: "review-2", taskIds: ["task-a"], background: false }, ctx);
	const reviewerClient = compatibility.clients[1];
	assert.match(reviewerClient.promptCalls[1], /Leader answers to your earlier requests/u);
	assert.match(reviewerClient.promptCalls[1], /需要检查迁移兼容/u);
	assert.equal(runtime.getState().teams.default.pendingRequests.find((candidate) => candidate.id === request.id)?.status, "RESOLVED");
});

test("health snapshot records three-layer model evidence and gradual alerts without any automatic intervention", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.blockIdle = true;
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	const client = compatibility.clients[0];
	const snapshotsBefore = ctx.snapshots.length;
	for (let index = 0; index < 5; index++) {
		client.emit({ type: "tool_execution_start", toolName: "read" });
		if (index < 4) client.emit({ type: "tool_execution_start", toolName: "grep" });
	}
	client.emit({ type: "tool_execution_end", toolName: "read", isError: true });
	client.emit({ type: "tool_execution_end", toolName: "read", isError: true });
	client.emit({ type: "tool_execution_end", toolName: "read", isError: false });
	client.emit({ type: "tool_execution_end", toolName: "read", isError: true });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(ctx.snapshots.length, snapshotsBefore, "streaming tool events never append delta snapshots");

	client.completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
	assert.equal(ctx.snapshots.length, snapshotsBefore + 1, "health persists once with finalization");
	const health = runtime.getState().teams.default.members["coder-a"].health!;
	assert.equal(health.configModel, "test/model");
	assert.equal(health.rpcModel, "test/model");
	assert.equal(health.firstReplyModel, "test/model");
	assert.equal(health.lastTool, "read");
	assert.equal(health.consecutiveToolErrors, 2);
	assert.equal(health.repeatedTool, "read");
	assert.equal(health.repeatedToolRuns, 5);
	assert.equal(health.level, "ELEVATED");
	assert.match(health.levelReason ?? "", /no auto steer\/stop\/kill/u);
	// Alert-only: no abort/stop, no extra dispatch, and the task settles normally.
	assert.equal(client.abortCalls, 0);
	assert.equal(client.stopCalls, 0);
	assert.equal(compatibility.clients.length, 1);
	assert.equal(client.promptCalls.length, 1);
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "SUBMITTED");
});

// ---------------------------------------------------------------------------
// Dashboard progress mirror, per-member soft stop/continue, and same-round
// resume for review/expert targets.
// ---------------------------------------------------------------------------

test("dashboard mirrors bounded progress stages and restores them through a reconnecting bootstrap", async () => {
	let url = "";
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "f".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
			viewer = await connectViewer(value);
		},
	});
	try {
		const handles = await dashboard.prepare([SPECS[0]]);
		const handle = handles.get("default\u0000reviewer")!;
		handle.write({ type: "task", task: "review task-a" });
		handle.write({ type: "status", status: "RUNNING" });
		const forwarded = [
			{ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { file_path: "raw/secret.txt" } },
			{ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "raw secret", isError: false },
		].flatMap((event) => dashboardEventsFromRpc(event));
		for (const event of forwarded) handle.write(event as DashboardEvent);
		assert.equal(forwarded.length, 3, "thinking/tool start/tool end all surface as progress");

		// A reconnecting page must rebuild the same visible state from the server mirror.
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const bootstrap = payloads.find((item) => item.kind === "bootstrap");
		const state = bootstrap.members.find((member: any) => member.id === "reviewer").state;
		assert.equal(state.task, "review task-a");
		assert.equal(state.status, "RUNNING");
		assert.deepEqual(
			state.activities.map((activity: any) => `${activity.label}:${activity.detail}`),
			["思考中:", "执行工具:read", "工具完成:read"],
		);
		// The mirror keeps stage names only: no args, no partial/final tool payload.
		assert.doesNotMatch(JSON.stringify(payloads), /raw secret|file_path|raw\/secret/u);
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("Dashboard control endpoint forwards one member's stop/continue and serializes same-member requests", async () => {
	let viewer!: ConnectedViewer;
	const calls: Array<{ team: string; id: string; action: string }> = [];
	let release: (() => void) | undefined;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "d".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
		controlMember: async (team, id, action) => {
			calls.push({ team, id, action });
			if (calls.length === 1 && action === "stop") {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			}
			if (team === "default" && id === "scout") return { ok: false, error: "not resumable" };
			return { ok: true, text: `${action} ${team}/${id}` };
		},
	});
	const post = (body: string, origin = viewer?.origin ?? "") =>
		fetch(new URL("control", viewer.url), {
			method: "POST",
			headers: { Origin: origin, "Content-Type": "application/json" },
			body,
		});
	try {
		await dashboard.prepare([SPECS[0], SPECS[1]]);
		assert.equal((await post("{")).status, 400);
		assert.equal((await post(JSON.stringify({ team: "default", id: "reviewer", action: "kill" }))).status, 400);
		assert.equal(
			(await post(JSON.stringify({ team: "default", id: "reviewer", action: "stop" }), "https://attacker.invalid")).status,
			403,
		);
		assert.equal((await fetch(new URL("control", viewer.url), { headers: { Origin: viewer.origin } })).status, 405);

		const first = post(JSON.stringify({ team: "default", id: "reviewer", action: "stop" }));
		await waitFor(() => calls.length === 1);
		const second = post(JSON.stringify({ team: "default", id: "reviewer", action: "resume" }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(calls.length, 1, "same-member control requests are serialized, never raced");
		release?.();
		const [firstResponse, secondResponse] = await Promise.all([first, second]);
		assert.deepEqual(await firstResponse.json(), { ok: true, text: "stop default/reviewer" });
		assert.deepEqual(await secondResponse.json(), { ok: true, text: "resume default/reviewer" });
		assert.deepEqual(calls, [
			{ team: "default", id: "reviewer", action: "stop" },
			{ team: "default", id: "reviewer", action: "resume" },
		]);

		// A different member is a different control path and gets its own failure feedback.
		const failed = await post(JSON.stringify({ team: "default", id: "scout", action: "resume" }));
		assert.equal(failed.status, 200);
		assert.deepEqual(await failed.json(), { ok: false, error: "not resumable" });
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("reviewer capability snapshots follow the live run and never trust the page", async () => {
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "a".repeat(63) + "b",
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
		controlLookup: (team, id) => ({ canStop: team === "default" && id === "reviewer", canResume: id === "scout", target: `${team}/${id}` }),
	});
	try {
		await dashboard.prepare(SPECS);
		// The lookup wins over the prepare-time snapshot: a page refresh during a run
		// must still show the true stop/continue capability.
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const bootstrap = payloads.find((item) => item.kind === "bootstrap");
		const reviewer = bootstrap.members.find((member: any) => member.id === "reviewer");
		const scout = bootstrap.members.find((member: any) => member.id === "scout");
		assert.deepEqual(reviewer.control, { canStop: true, canResume: false, target: "default/reviewer" });
		assert.deepEqual(scout.control, { canStop: false, canResume: true, target: "default/scout" });
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("review resume re-runs the same BLOCKED round instead of creating a new one", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.roundOutputsByMember.reviewer = [
		reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]),
		reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }], "resumed review summary"),
	];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	compatibility.clients[0].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");

	compatibility.blockIdle = true;
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"] }, ctx);
	let team = runtime.getState().teams.default;
	assert.equal(team.reviewRounds["review-1"].status, "RUNNING");
	assert.equal(team.reviewRounds["review-1"].attempt, 1);
	assert.equal(team.executionTasks["task-a"].status, "AUDITING");
	const reviewerClient = compatibility.clients.at(-1)!;

	const stopped = await runtime.execute({ action: "stop", member: { id: "reviewer" } }, ctx);
	assert.match(stopped.content[0].text, /default\/reviewer/u);
	team = runtime.getState().teams.default;
	assert.equal(team.reviewRounds["review-1"].status, "BLOCKED");
	assert.equal(team.executionTasks["task-a"].status, "SUBMITTED", "an interrupted audit releases the target back to SUBMITTED");

	await assert.rejects(runtime.execute({ action: "resume", reviewRoundId: "ghost" }, ctx), /Unknown ReviewRound/u);
	// resume is not a "new round" API: the caller cannot hand over fresh targets.
	await assert.rejects(
		runtime.execute({ action: "resume", reviewRoundId: "review-1", taskIds: ["task-a"] }, ctx),
		/resume forbids .*taskIds/u,
	);

	const resumed = await runtime.execute({ action: "resume", reviewRoundId: "review-1", background: true }, ctx);
	assert.equal(resumed.details.results?.[0]?.status, "RUNNING");
	team = runtime.getState().teams.default;
	assert.equal(Object.keys(team.reviewRounds).length, 1, "no new round id was created");
	assert.equal(team.reviewRounds["review-1"].attempt, 2);
	assert.equal(team.reviewRounds["review-1"].status, "RUNNING");
	assert.equal(team.reviewRounds["review-1"].lastIssue, undefined);
	assert.deepEqual(team.reviewRounds["review-1"].targetTaskIds, ["task-a"]);
	assert.equal(team.executionTasks["task-a"].status, "AUDITING");
	assert.equal(reviewerClient.promptCalls.length, 2);
	assert.match(reviewerClient.promptCalls[1], /Review planned tasks in ReviewRound review-1/u);
	await assert.rejects(runtime.execute({ action: "resume", reviewRoundId: "review-1" }, ctx), /is RUNNING; only a BLOCKED round can be resumed/u);

	reviewerClient.completeIdle();
	await waitFor(() => runtime.getState().teams.default.reviewRounds["review-1"].status === "COMPLETED");
	team = runtime.getState().teams.default;
	assert.equal(team.reviewRounds["review-1"].summary, "resumed review summary");
	assert.equal(team.executionTasks["task-a"].status, "VERIFIED");
});

test("expert resume re-runs the same BLOCKED read-only round with its original objective", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.outputsByMember.reviewer = reviewReport("review-1", [{ taskId: "task-a", verdict: "VERIFIED" }]);
	compatibility.roundOutputsByMember.optimizer = [expertReport("expert-1"), expertReport("expert-1", "OPTIMIZED")];
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	compatibility.clients[0].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
	await runtime.execute({ action: "review", reviewRoundId: "review-1", taskIds: ["task-a"], background: false }, ctx);
	assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "VERIFIED");

	compatibility.blockIdle = true;
	await runtime.execute(
		{ action: "expert", expertRoundId: "expert-1", expertId: "optimizer", taskIds: ["task-a"], objective: "检查缓存命中率" },
		ctx,
	);
	let team = runtime.getState().teams.default;
	assert.equal(team.expertRounds["expert-1"].status, "RUNNING");
	const expertClient = compatibility.clients.at(-1)!;

	await runtime.execute({ action: "stop", member: { id: "optimizer" } }, ctx);
	team = runtime.getState().teams.default;
	assert.equal(team.expertRounds["expert-1"].status, "BLOCKED");
	assert.equal(team.executionTasks["task-a"].status, "VERIFIED", "a read-only round never changes verification state");

	const resumed = await runtime.execute({ action: "resume", expertRoundId: "expert-1", background: true }, ctx);
	assert.equal(resumed.details.results?.[0]?.status, "RUNNING");
	team = runtime.getState().teams.default;
	assert.equal(Object.keys(team.expertRounds).length, 1);
	assert.equal(team.expertRounds["expert-1"].attempt, 2);
	assert.equal(team.expertRounds["expert-1"].objective, "检查缓存命中率");
	assert.equal(team.expertRounds["expert-1"].kind, "optimizer");
	assert.equal(expertClient.promptCalls.length, 2);
	assert.match(expertClient.promptCalls[1], /Perform read-only optimizer ExpertRound expert-1/u);
	assert.match(expertClient.promptCalls[1], /检查缓存命中率/u);

	expertClient.completeIdle();
	await waitFor(() => runtime.getState().teams.default.expertRounds["expert-1"].status === "COMPLETED");
	team = runtime.getState().teams.default;
	assert.equal(team.expertRounds["expert-1"].summary, "OPTIMIZED");
	assert.equal(team.executionTasks["task-a"].status, "VERIFIED");
});

test("Dashboard stop records a resumable manual pause, notifies the Leader, and only that pause is continuable", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReport("task-a");
	compatibility.roundOutputsByMember["coder-a"] = [
		executionReport("task-a"),
		executionReport("task-a", "SUBMITTED", "resumed from dashboard"),
	];
	compatibility.blockIdle = true;
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
	const ctx = context({ mode: "json" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);

	assert.deepEqual(runtime.dashboardControlFor("default", "coder-a"), { canStop: true, canResume: false, target: "execution/task-a" });
	assert.deepEqual(runtime.dashboardControlFor("default", "ghost"), undefined);

	// Only a Dashboard stop is continuable from the page.
	await assert.rejects(runtime.resumeFromDashboard("default", "coder-a", ctx), /has no Dashboard-paused target to resume/u);
	await assert.rejects(runtime.stopFromDashboard("default", "coder-b", ctx), /has no active run to stop/u);

	const stopped = await runtime.stopFromDashboard("default", "coder-a", ctx);
	assert.match(stopped.content[0].text, /execution\/task-a -> BLOCKED/u);
	let team = runtime.getState().teams.default;
	assert.deepEqual(team.manualPauses?.["coder-a"], {
		memberId: "coder-a",
		targetType: "execution",
		targetId: "task-a",
		at: NOW,
	});
	assert.equal(team.executionTasks["task-a"].status, "BLOCKED");
	// The target is resolved server-side and bound to the member's real run.
	assert.deepEqual(runtime.dashboardControlFor("default", "coder-a"), { canStop: false, canResume: true, target: "execution/task-a" });

	await waitFor(() => ctx.messages.length === 1);
	assert.match(ctx.messages[0].message.content, /用户从 Dashboard 手动停止/u);
	assert.match(ctx.messages[0].message.content, /不要因这条通知自动调度、重试或重复派发/u);
	assert.deepEqual(ctx.messages[0].options, { triggerTurn: true, deliverAs: "followUp" });

	// A second stop has nothing left to interrupt, and a repeated resume cannot double-dispatch.
	await assert.rejects(runtime.stopFromDashboard("default", "coder-a", ctx), /has no active run to stop/u);

	const resumed = await runtime.resumeFromDashboard("default", "coder-a", ctx);
	assert.equal(resumed.details.results?.[0]?.status, "RUNNING");
	team = runtime.getState().teams.default;
	assert.equal(team.manualPauses?.["coder-a"], undefined, "resume clears the manual pause marker");
	assert.equal(team.executionTasks["task-a"].status, "RUNNING");
	assert.equal(team.executionTasks["task-a"].attempt, 2);
	assert.deepEqual(runtime.dashboardControlFor("default", "coder-a"), { canStop: true, canResume: false, target: "execution/task-a" });
	assert.equal(compatibility.clients[0].promptCalls.length, 2);
	assert.match(compatibility.clients[0].promptCalls[1], /attempt 2/u);

	await waitFor(() => ctx.messages.length === 2);
	assert.match(ctx.messages[1].message.content, /手动继续/u);
	assert.match(ctx.messages[1].message.content, /不要因这条通知自动调度、重试或重复派发/u);

	await assert.rejects(runtime.resumeFromDashboard("default", "coder-a", ctx), /has no Dashboard-paused target to resume/u);

	compatibility.clients[0].completeIdle();
	await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
	// canStop 由活体 run tracker 推导，而 tracker 在 settle 收尾阶段清理；
	// 断言必须等真实能力翻转，而不是等任务状态（两者之间有毫秒级窗口，不能当作契约）。
	await waitFor(() => runtime.dashboardControlFor("default", "coder-a")?.canStop === false);
	assert.equal(runtime.dashboardControlFor("default", "coder-a")?.canStop, false, "a settled run drops its stop capability");
	assert.equal(runtime.getState().teams.default.manualPauses?.["coder-a"], undefined);
});

test("a cancel or a Leader resume clears the Dashboard manual-pause marker", async (t) => {
	const build = () => {
		const compatibility = new FakeCompatibility();
		compatibility.outputsByMember["coder-a"] = executionReport("task-a");
		compatibility.roundOutputsByMember["coder-a"] = [
			executionReport("task-a"),
			executionReport("task-a", "SUBMITTED", "leader resumed"),
		];
		compatibility.blockIdle = true;
		const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => new FakeDashboard(), () => 60_000);
		return { compatibility, runtime, ctx: context({ mode: "json" }) };
	};

	await t.test("cancel", async () => {
		const { runtime, ctx } = build();
		await registerPlan(runtime, ctx);
		await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
		await runtime.stopFromDashboard("default", "coder-a", ctx);
		assert.equal(runtime.getState().teams.default.manualPauses?.["coder-a"]?.targetId, "task-a");
		await runtime.execute({ action: "cancel", taskIds: ["task-a"] }, ctx);
		assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "CANCELED");
		assert.equal(
			runtime.getState().teams.default.manualPauses?.["coder-a"],
			undefined,
			"cancel leaves no stale resumable marker",
		);
	});

	await t.test("explicit Leader resume", async () => {
		const { compatibility, runtime, ctx } = build();
		await registerPlan(runtime, ctx);
		await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
		await runtime.stopFromDashboard("default", "coder-a", ctx);
		assert.equal(runtime.getState().teams.default.manualPauses?.["coder-a"]?.targetId, "task-a");
		await runtime.execute({ action: "resume", taskId: "task-a", background: true }, ctx);
		assert.equal(
			runtime.getState().teams.default.manualPauses?.["coder-a"],
			undefined,
			"an explicit Leader resume also clears the marker",
		);
		assert.equal(runtime.getState().teams.default.executionTasks["task-a"].attempt, 2);
		compatibility.clients[0].completeIdle();
		await waitFor(() => runtime.getState().teams.default.executionTasks["task-a"].status === "SUBMITTED");
	});
});

test("the front-end restores a live view from the mirror only on bootstrap", async () => {
	const html = await readFile(new URL("./web-dashboard.html", import.meta.url), "utf8");
	// Only a (re)connecting bootstrap may adopt the server mirror; incremental member
	// updates must not clobber newer streamed text.
	assert.match(html, /mergeMembers\(payload\.members, payload\.kind === "bootstrap"\)/u);
	assert.match(html, /if \(adoptState && state\) adoptMemberState\(current, state\);/u);
	const at = html.indexOf("const adoptMemberState = ");
	assert.ok(at >= 0, "extracts adoptMemberState");
	const end = html.indexOf("\n\t\t\t};", at);
	const source = html.slice(at, end + 5);
	const adoptMemberState = new Function(`${source}; return adoptMemberState;`)() as (member: any, restored: any) => any;
	const live = {
		key: "default\u0000reviewer",
		status: "INTERRUPTED",
		task: "old task",
		assistant: "stale",
		activities: [],
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		startedAt: 1,
	};
	const restored = adoptMemberState(live, {
		status: "RUNNING",
		task: "review task-a",
		assistant: "server text",
		assistantStarted: true,
		activities: [{ label: "执行工具", detail: "read", at: 7 }],
		usage: { input: 9, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.1, turns: 2 },
		startedAt: 2,
	});
	assert.equal(restored, live, "adoption mutates the existing member view");
	assert.equal(live.status, "RUNNING");
	assert.equal(live.task, "review task-a");
	assert.equal(live.assistant, "server text");
	assert.equal(live.startedAt, 2);
	assert.equal(live.usage.turns, 2);
	assert.deepEqual(live.activities, [{ label: "执行工具", detail: "read", at: 7 }]);
	// A missing mirror leaves the view untouched (no accidental wipe).
	const untouched = adoptMemberState({ status: "IDLE", task: "kept" }, undefined);
	assert.equal(untouched.task, "kept");
});

test("plan registration syncs the full roster read-only without starting any child", async () => {
	const compatibility = new FakeCompatibility();
	const dashboard = new FakeDashboard();
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard);
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	assert.equal(dashboard.prepareCalls.length, 1, "registration opens exactly one read-only roster view");
	assert.deepEqual(
		dashboard.prepareCalls[0].map((member) => member.id).sort(),
		["coder-a", "coder-b", "optimizer", "reviewer"],
	);
	assert.deepEqual(dashboard.reactivateCalls[0], [], "the read-only sync never reactivates a run handle");
	assert.equal(compatibility.createCalls, 0, "seating the roster never creates a child");
	assert.equal(compatibility.clients.length, 0, "client start/prompt stay at zero for a displayed roster");
});

test("validateOnly, a rejected gate, and a no-UI mode never open the dashboard", async (t) => {
	await t.test("validateOnly", async () => {
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "session-1", () => dashboard);
		await runtime.execute({ action: "plan", plan: PLAN, validateOnly: true }, context({ mode: "rpc" }));
		assert.equal(dashboard.prepareCalls.length, 0);
	});
	await t.test("rejected", async () => {
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "session-1", () => dashboard);
		const result = await runtime.execute({ action: "plan", plan: PLAN }, context({ mode: "rpc", confirm: async () => false }));
		assert.equal(result.details.cancelled, true);
		assert.equal(dashboard.prepareCalls.length, 0);
	});
	await t.test("no-ui", async () => {
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(new FakeCompatibility(), () => NOW, () => "session-1", () => dashboard);
		await runtime.execute({ action: "plan", plan: PLAN }, context({ mode: "rpc", hasUI: false }));
		assert.equal(dashboard.prepareCalls.length, 0);
	});
});

test("a Dashboard open failure after persistence is a display warning, never a failed plan", async () => {
	const compatibility = new FakeCompatibility();
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		readyTimeoutMs: 100,
		openBrowser: async () => {
			throw new Error("browser unavailable");
		},
	});
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard);
	const ctx = context({ mode: "rpc" });
	const result = await runtime.execute({ action: "plan", plan: PLAN }, ctx);
	assert.equal(result.details.cancelled, undefined);
	assert.match(result.content[0]?.text ?? "", /Registered team default plan revision 1/u);
	assert.match(String(result.details.warning ?? ""), /Plan persisted, but the Dashboard could not be opened/u);
	assert.equal(runtime.getState().teams.default.plan?.revision, 1, "the plan stayed persisted");
	assert.equal(ctx.snapshots.length, 1);
	assert.equal(compatibility.createCalls, 0);
	await dashboard.shutdown();
});

test("a dispatch syncs the full roster and reactivates only the dispatched member", async () => {
	let uuid = 0;
	const compatibility = new FakeCompatibility();
	const dashboard = new FakeDashboard();
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	assert.equal(dashboard.prepareCalls.length, 2);
	assert.deepEqual(
		dashboard.prepareCalls[1].map((member) => member.id).sort(),
		["coder-a", "coder-b", "optimizer", "reviewer"],
	);
	assert.deepEqual(dashboard.reactivateCalls[1], ["default\u0000coder-a"]);
});

test("dispatch_started fires exactly once per accepted prompt and never for a rejected preflight", async () => {
	let uuid = 0;
	const compatibility = new FakeCompatibility();
	const dashboard = new FakeDashboard();
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
	const view = dashboard.views.get("default\u0000coder-a")!;
	const started = view.events.filter((event) => event.type === "dispatch_started");
	assert.equal(started.length, 1, "exactly one boss gesture per accepted dispatch");
	const dispatchId = (started[0] as { dispatchId: string }).dispatchId;
	assert.equal(typeof dispatchId, "string");
	assert.ok(dispatchId.length > 0 && dispatchId.length <= 128);

	const rejected = new FakeCompatibility();
	rejected.preflightRejectByMember["coder-a"] = true;
	const rejectedDashboard = new FakeDashboard();
	const rejectedRuntime = new TeamRuntime(rejected, () => NOW, () => `session-${++uuid}`, () => rejectedDashboard);
	const rejectedCtx = context({ mode: "rpc" });
	await registerPlan(rejectedRuntime, rejectedCtx);
	await assert.rejects(
		rejectedRuntime.execute({ action: "run", taskId: "task-a", background: false }, rejectedCtx),
		/preflight rejected/u,
	);
	assert.equal(
		rejectedDashboard.views.get("default\u0000coder-a")!.events.filter((event) => event.type === "dispatch_started").length,
		0,
		"a rejected preflight earns no gesture and no animation event",
	);
});

test("dispatch_started is transient: it streams once and never enters a reconnect snapshot", async () => {
	let url = "";
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "8".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
			viewer = await connectViewer(value);
		},
	});
	try {
		const handles = await dashboard.prepare([SPECS[0]]);
		const handle = handles.get("default\u0000reviewer")!;
		handle.write({ type: "dispatch_started", dispatchId: `run\u202E\x1b${`x`.repeat(300)}` });
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "event" && item.event?.type === "dispatch_started"));
		const started = payloads.find((item) => item.kind === "event" && item.event?.type === "dispatch_started");
		assert.ok(started.event.dispatchId.length <= 128, "the dispatch id is bounded");
		assert.doesNotMatch(JSON.stringify(payloads), /\u202E|\x1b/u);

		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const reconnect = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const bootstrap = reconnect.filter((item) => item.kind === "bootstrap");
		assert.doesNotMatch(JSON.stringify(bootstrap), /dispatch_started/u, "a reconnect snapshot never replays a boss gesture");
		assert.equal(bootstrap[0].members.find((member: any) => member.id === "reviewer").state.startedAt, 0, "an unstarted roster seat has no run start time");
		viewer.controller.abort();
		await dashboard.shutdown();
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("a later roster sync never overwrites a live execution mirror", async () => {
	let url = "";
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "7".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
			viewer = await connectViewer(value);
		},
	});
	try {
		const handles = await dashboard.prepare([SPECS[0]]);
		const handle = handles.get("default\u0000reviewer")!;
		handle.write({ type: "assistant_text", delta: "live-stream" });
		const merged = await dashboard.prepare(SPECS);
		assert.equal(merged.get("default\u0000reviewer"), handle, "the live handle is reused, never rebuilt");
		assert.ok(merged.get("default\u0000scout"), "the new roster seat is added");
		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const state = payloads.find((item) => item.kind === "bootstrap").members.find((member: any) => member.id === "reviewer").state;
		assert.equal(state.assistant, "live-stream", "the live mirror survived the roster sync");
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("real runtime communication lifecycle reaches real HTTP/SSE and restores metadata without message bodies", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.outputsByMember["coder-a"] = executionReportWith("task-a");
	compatibility.blockIdle = true;
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({ readHtml: async () => HTML, readyTimeoutMs: 2000, heartbeatTimeoutMs: 10000, openBrowser: async (url) => { viewer = await connectViewer(url); } });
	const runtime = new TeamRuntime(compatibility, () => NOW, undefined, () => dashboard, () => 60000);
	const ctx = context({ mode: "rpc" });
	try {
		await registerPlan(runtime, ctx);
		const work = runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
		const start = await readSseUntil(viewer.reader, (items) => items.some((p) => p.kind === "communications" && p.messages?.some((m: any) => m.kind === "dispatch" && m.status === "ACCEPTED")));
		assert.ok(start.some((p) => p.kind === "communications"));
		const team = runtime.getState().teams.default;
		const taskBefore = JSON.stringify(team.executionTasks["task-a"].packet);
		const taskBStatusBefore = team.executionTasks["task-b"].status;
		const liveTeam = (runtime as any).state.teams.default;
		await (runtime as any).channelPost(liveTeam, liveTeam.members["coder-a"], { text: "@coder-b secret-channel-body-must-not-leak" }, ctx);
		const started = await readSseUntil(viewer.reader, (items) => items.some((p) => p.kind === "communication_phase" && p.memberKey === "default\u0000coder-b" && p.phase.active));
		compatibility.clients[0].completeIdle();
		await work;
		const live = [...started, ...(await readSseUntil(viewer.reader, (items) => items.some((p) => p.kind === "communications" && p.messages?.some((m: any) => m.kind === "report" && m.status === "SUBMITTED"))))];
		assert.ok(live.some((p) => p.kind === "communications" && p.messages?.some((m: any) => m.from === "coder-a" && m.to === "coder-b")), "成员发帖在看板留一条 from→to 连线");
		assert.ok(live.some((p) => p.kind === "channel" && p.posts?.some((post: any) => post.seq === 1)), "帖子正文只走群聊那条 stream");
		assert.ok(live.some((p) => p.kind === "communication_phase" && p.memberKey === "default\u0000coder-b" && p.phase.active));
		await runtime.execute({ action: "stop", member: { id: "coder-b" } }, ctx);
		const stopped = await readSseUntil(viewer.reader, (items) => items.some((p) => p.kind === "communication_phase" && p.memberKey === "default\u0000coder-b" && !p.phase.active));
		assert.equal(runtime.getState().teams.default.executionTasks["task-b"].status, taskBStatusBefore);
		const projected = [...live, ...stopped].filter((p) => p.kind === "communications" || p.kind === "communication_phase");
		assert.doesNotMatch(JSON.stringify(projected), /secret-channel-body|PI_AGENT_TEAM_CHANNEL_TOKEN/u);
		assert.equal(JSON.stringify(runtime.getState().teams.default.executionTasks["task-a"].packet), taskBefore);
		viewer.controller.abort();
		await waitFor(() => !(dashboard as any).viewerResponse || (dashboard as any).viewerResponse.destroyed);
		viewer = await connectViewer(viewer.url);
		const restored = await readSseUntil(viewer.reader, (items) => items.some((p) => p.kind === "bootstrap"));
		assert.ok(restored.find((p) => p.kind === "bootstrap").communications.some((m: any) => m.kind === "report" && m.from === "coder-a"));
	} finally { viewer?.controller.abort(); await runtime.shutdown(ctx); }
});

test("graph script is nonce-gated; every removed office asset and alternate path is denied", async () => {
	const graphFiles: Record<string, Buffer> = { "collaboration-graph.js": Buffer.from("window.CollaborationGraph = {};") };
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "6".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		readAsset: async (name) => {
			if (!graphFiles[name]) throw new Error(`missing asset ${name}`);
			return graphFiles[name];
		},
		openBrowser: async (url) => {
			viewer = await connectViewer(url);
		},
	});
	try {
		await dashboard.prepare([SPECS[0]]);
		const bare = new URL(viewer.url);
		const redirect = await fetch(bare.origin + bare.pathname.replace(/\/$/u, ""), { redirect: "manual" });
		assert.equal(redirect.status, 302, "缺少尾斜杠时重定向");
		assert.equal(redirect.headers.get("location"), bare.pathname, "重定向到带斜杠的规范路径，相对地址才不会 404");
		const html = await fetch(viewer.url);
		const csp = html.headers.get("content-security-policy") ?? "";
		assert.match(csp, /default-src 'none'/u);
		assert.match(csp, /script-src 'nonce-[^']+'/u);
		assert.doesNotMatch(csp, /script-src[^;]*'self'/u, "the script source is nonce-gated, not same-origin-wide");

		const script = await fetch(new URL("collaboration-graph.js", viewer.url));
		assert.equal(script.status, 200);
		assert.match(script.headers.get("content-type") ?? "", /text\/javascript/u);
		assert.match(await script.text(), /CollaborationGraph/u);
		for (const name of ["mouse", "cat", "rabbit", "bear", "fox", "penguin", "desk", "boss-desk", "chair", "baked/cat-workstation"]) {
			assert.equal((await fetch(new URL(`assets/office/${name}.png`, viewer.url))).status, 404, name);
		}
		// The directory itself and every non-whitelisted name resolve to 404.
		assert.equal((await fetch(new URL("assets/office/README.md", viewer.url))).status, 404);
		assert.equal((await fetch(new URL("assets/office/", viewer.url))).status, 404);
		assert.equal((await fetch(new URL(`assets/office/${`a`.repeat(64)}.png`, viewer.url))).status, 404);
		assert.equal((await fetch(new URL("office-scene.js.map", viewer.url))).status, 404);
		assert.equal((await fetch(new URL(`assets/office/${`%2e%2e`.repeat(2)}/mouse.png`, viewer.url))).status, 404);
		assert.equal((await fetch(new URL(`${`b`.repeat(64)}/assets/office/mouse.png`, new URL(viewer.url).origin))).status, 404);
		assert.equal((await fetch(new URL("office-scene.js", viewer.url))).status, 404);
		for (const path of ["collaboration-graph.js.map", "%63ollaboration-graph.js", "sub/collaboration-graph.js", "../collaboration-graph.js", "web-dashboard.ts", "assets/"]) assert.equal((await fetch(new URL(path, viewer.url))).status, 404, path);
		// fetch/new URL 会规范化点段；用真实原始 HTTP 路径验证服务器而不是误测客户端。
		const parsed = new URL(viewer.url);
		for (const path of ["assets/%2e%2e/collaboration-graph.js", "assets/../collaboration-graph.js", "%63ollaboration-graph.js"]) {
			const code = await new Promise<number | undefined>((resolve, reject) => {
				const req = request({ host: "127.0.0.1", port: parsed.port, path: `${parsed.pathname}${path}`, method: "GET" }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
				req.on("error", reject); req.end();
			});
			assert.equal(code, 404, path);
		}
		assert.equal((await fetch(new URL("collaboration-graph.js", viewer.url), { method: "POST" })).status, 405);
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("kill keeps a stopped roster seat with a closed handle that a later roster sync cannot revive", async () => {
	const compatibility = new FakeCompatibility();
	compatibility.blockIdle = true;
	let uuid = 0;
	const dashboard = new FakeDashboard();
	const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard, () => 60_000);
	const ctx = context({ mode: "rpc" });
	await registerPlan(runtime, ctx);
	const seat = dashboard.views.get("default\u0000coder-a")!;
	await runtime.execute({ action: "run", taskId: "task-a" }, ctx);
	await runtime.execute({ action: "kill", member: { id: "coder-a" } }, ctx);
	assert.equal(runtime.getState().teams.default.members["coder-a"].status, "STOPPED");
	assert.equal(seat.isOpen(), false, "the closed execution handle is not revived by the kill itself");

	const amended = structuredClone(PLAN);
	amended.tasks.push({
		id: "task-c",
		memberId: "coder-b",
		objective: "Additional confirmed task C.",
		dependsOn: [],
		ownedPaths: ["src/c"],
		acceptance: ["C is complete."],
	});
	await runtime.execute({ action: "plan", expectedRevision: 1, plan: amended }, ctx);
	assert.equal(dashboard.views.get("default\u0000coder-a"), seat, "the stopped roster seat is retained");
	assert.equal(seat.isOpen(), false, "a plain roster sync after kill never revives the closed handle");
	assert.equal(runtime.getState().teams.default.members["coder-a"].status, "STOPPED");
	assert.equal(compatibility.createCalls, 1, "the amendment created no extra child");
});

test("dispatch_started fires at the first preflight(true) acceptance point, not after prompt settlement", async (t) => {
	await t.test("accepted then blocked", async () => {
		let uuid = 0;
		const compatibility = new FakeCompatibility();
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard, () => 60_000);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx);
		let release!: () => void;
		compatibility.promptGatesByMember["coder-a"] = () => new Promise<void>((resolve) => { release = resolve; });
		const pending = runtime.execute({ action: "run", taskId: "task-a" }, ctx);
		const view = dashboard.views.get("default\u0000coder-a")!;
		await waitFor(() => view.events.some((event) => event.type === "dispatch_started"));
		assert.equal(view.events.filter((event) => event.type === "dispatch_started").length, 1);
		assert.equal(
			view.events.some((event) => event.type === "status" && event.status === "SETTLED"),
			false,
			"the gesture precedes settlement, so it cannot wait for the prompt Promise",
		);
		release();
		await pending;
		await runtime.shutdown(ctx);
	});

	await t.test("accepted then prompt throws", async () => {
		let uuid = 0;
		const compatibility = new FakeCompatibility();
		compatibility.promptErrorsByMember["coder-a"] = new Error("provider failed after acceptance");
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx);
		await assert.rejects(
			runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx),
			/provider failed after acceptance/u,
		);
		assert.equal(
			dashboard.views.get("default\u0000coder-a")!.events.filter((event) => event.type === "dispatch_started").length,
			1,
		);
		assert.equal(compatibility.clients[0].promptCalls.length, 1, "an accepted prompt is never replayed");
	});

	await t.test("duplicate preflight callback", async () => {
		let uuid = 0;
		const compatibility = new FakeCompatibility();
		compatibility.duplicatePreflightByMember["coder-a"] = true;
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx);
		await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
		assert.equal(compatibility.clients[0].preflightCalls, 2, "the fake called preflight twice");
		assert.equal(
			dashboard.views.get("default\u0000coder-a")!.events.filter((event) => event.type === "dispatch_started").length,
			1,
			"a duplicate acceptance still emits exactly one gesture",
		);
	});

	await t.test("unknown acceptance", async () => {
		let uuid = 0;
		const compatibility = new FakeCompatibility();
		compatibility.skipPreflightByMember["coder-a"] = true;
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx);
		await assert.rejects(
			runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx),
			/acceptance is unknown/u,
		);
		assert.equal(
			dashboard.views.get("default\u0000coder-a")!.events.filter((event) => event.type === "dispatch_started").length,
			0,
		);
	});

	await t.test("display write throws", async () => {
		let uuid = 0;
		const compatibility = new FakeCompatibility();
		compatibility.outputsByMember["coder-a"] = executionReport("task-a");
		const dashboard = new FakeDashboard();
		const runtime = new TeamRuntime(compatibility, () => NOW, () => `session-${++uuid}`, () => dashboard);
		const ctx = context({ mode: "rpc" });
		await registerPlan(runtime, ctx);
		dashboard.views.get("default\u0000coder-a")!.throwOnDispatchStarted = true;
		await runtime.execute({ action: "run", taskId: "task-a", background: false }, ctx);
		assert.equal(compatibility.clients[0].promptCalls.length, 1, "a display exception never replays the prompt");
		assert.equal(runtime.getState().teams.default.executionTasks["task-a"].status, "SUBMITTED");
	});
});

test("a later roster sync updates existing display specs without touching the live mirror or handle identity", async () => {
	let url = "";
	let viewer!: ConnectedViewer;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "5".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
			viewer = await connectViewer(value);
		},
	});
	try {
		const first = { ...SPECS[0], role: "Coder A", model: "test/model", thinking: "medium", sessionId: "s1" };
		const handles = await dashboard.prepare([first]);
		const handle = handles.get("default\u0000reviewer")!;
		const internal = (dashboard as unknown as { members: Map<string, { spec: any; state: any; handle: unknown }> }).members.get("default\u0000reviewer")!;
		handle.write({ type: "assistant_text", delta: "mirror-text" });
		const again = await dashboard.prepare([
			{ ...first, role: "Updated Role", model: "test/model-2", thinking: "high", sessionId: "s2" },
		]);
		assert.equal(again.get("default\u0000reviewer"), handle, "handle identity is preserved");
		assert.equal(internal.spec.role, "Updated Role");
		assert.equal(internal.spec.model, "test/model-2");
		assert.equal(internal.spec.thinking, "high");
		assert.equal(internal.spec.sessionId, "s2");
		assert.equal(internal.state.assistant, "mirror-text", "the run mirror is not overwritten");

		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "reviewer", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const member = payloads.find((item) => item.kind === "bootstrap").members.find((entry: any) => entry.id === "reviewer");
		assert.equal(member.role, "Updated Role");
		assert.equal(member.model, "test/model-2");
		assert.equal(member.thinking, "high");
		assert.equal(member.sessionId, "s2");
		assert.equal(member.state.assistant, "mirror-text");
	} finally {
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("a restored STOPPED seat shows stopped with a closed handle that only an explicit dispatch can reactivate", async () => {
	let viewer!: ConnectedViewer;
	const compatibility = new FakeCompatibility();
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "4".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			viewer = await connectViewer(value);
		},
	});
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard, () => 60_000);
	try {
		const noUi = context({ mode: "rpc", hasUI: false });
		await runtime.execute({ action: "set-auto", auto: true }, noUi);
		await registerPlan(runtime, noUi);
		await runtime.execute({ action: "kill", member: { id: "coder-a" } }, noUi);
		assert.equal(runtime.getState().teams.default.members["coder-a"].status, "STOPPED");
		assert.equal(viewer, undefined, "no page is opened without UI");

		const amended = structuredClone(PLAN);
		amended.members = amended.members.map((entry) => (entry.id === "coder-a" ? { ...entry, role: "Updated Coder A" } : entry));
		const ui = context({ mode: "rpc", hasUI: true });
		await runtime.execute({ action: "plan", expectedRevision: 1, plan: amended }, ui);
		assert.equal(runtime.getState().teams.default.members["coder-a"].status, "STOPPED");
		const seat = (dashboard as unknown as { members: Map<string, { closed: boolean; handle: { isOpen(): boolean } }> }).members.get("default\u0000coder-a")!;
		assert.equal(seat.closed, true, "the restored STOPPED seat is created with a closed handle");
		assert.equal(seat.handle.isOpen(), false);

		const payloads = await readSseUntil(
			viewer.reader,
			(items) => items.some((item) => item.kind === "bootstrap") || items.some((item) => item.kind === "members" && item.members?.some((entry: any) => entry.id === "coder-a")),
		);
		const coder = payloads
			.flatMap((item) => (item.kind === "bootstrap" || item.kind === "members" ? item.members : []))
			.find((entry: any) => entry.id === "coder-a");
		assert.equal(coder.role, "Updated Coder A");
		assert.equal(coder.state.status, "STOPPED", "the bootstrap never mislabels a stopped seat as APPROVED");

		// A second plain sync still does not revive the closed handle.
		await runtime.execute(
			{ action: "plan", expectedRevision: 2, plan: { ...amended, acceptance: [...amended.acceptance, "second"] } },
			ui,
		);
		assert.equal(seat.handle.isOpen(), false);
		assert.equal(runtime.getState().teams.default.members["coder-a"].status, "STOPPED");
		assert.equal(compatibility.createCalls, 0, "no child was ever created while seating the roster");

		// Only an explicit dispatch may reactivate the stopped seat: a fresh handle is
		// built and the old closed handle stays closed forever.
		compatibility.blockIdle = true;
		await runtime.execute({ action: "run", team: "default", taskId: "task-a" }, ui);
		assert.equal(seat.handle.isOpen(), false, "the old closed handle is not revived");
		const reactivated = (dashboard as unknown as { members: Map<string, { closed: boolean; handle: { isOpen(): boolean } }> }).members.get("default\u0000coder-a")!;
		assert.notEqual(reactivated, seat);
		assert.equal(reactivated.closed, false);
		assert.equal(reactivated.handle.isOpen(), true, "an explicit dispatch reactivates the seat");
	} finally {
		viewer?.controller.abort();
		await runtime.shutdown(context({ mode: "rpc", hasUI: false }));
		await dashboard.shutdown();
	}
});

test("dispatch ids stay unique and bounded over SSE for long ids, distinct targets, and consecutive attempts", async () => {
	const team = "t".repeat(64);
	const memberA = "a".repeat(64);
	const memberB = "b".repeat(64);
	const plan: PlanInput = {
		members: [
			{ id: memberA, kind: "coder", role: "A", instructions: "A." },
			{ id: memberB, kind: "coder", role: "B", instructions: "B." },
			{ id: "reviewer", kind: "reviewer", role: "R", instructions: "R.", tools: ["read"] },
		],
		reviewerId: "reviewer",
		tasks: [
			{ id: "task-a", memberId: memberA, objective: "o", dependsOn: [], ownedPaths: ["src/a"], acceptance: ["ok"] },
			{ id: "task-b", memberId: memberB, objective: "o", dependsOn: [], ownedPaths: ["src/b"], acceptance: ["ok"] },
		],
		acceptance: ["done"],
	};
	let viewer!: ConnectedViewer;
	const compatibility = new FakeCompatibility();
	compatibility.blockIdle = true;
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "3".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			viewer = await connectViewer(value);
		},
	});
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard, () => 60_000);
	const ctx = context({ mode: "rpc" });
	try {
		await runtime.execute({ action: "plan", team, plan }, ctx);
		const reading = readSseUntil(
			viewer.reader,
			(items) => items.filter((item) => item.kind === "event" && item.event?.type === "dispatch_started").length >= 3,
		);
		await runtime.execute({ action: "run", team, taskId: "task-a" }, ctx);
		await runtime.execute({ action: "stop", team, member: { id: memberA } }, ctx);
		await runtime.execute({ action: "resume", team, taskId: "task-a", background: true }, ctx);
		await runtime.execute({ action: "run", team, taskId: "task-b" }, ctx);
		const payloads = await reading;
		const ids = payloads
			.filter((item) => item.kind === "event" && item.event?.type === "dispatch_started")
			.map((item) => item.event.dispatchId as string);
		assert.equal(ids.length, 3);
		assert.equal(new Set(ids).size, ids.length, "every dispatch id is unique over the wire");
		for (const id of ids) assert.ok(id.length > 0 && id.length <= 128, `bounded dispatch id: ${id}`);
	} finally {
		await runtime.shutdown(ctx);
		viewer?.controller.abort();
		await dashboard.shutdown();
	}
});

test("a runtime plan amendment refreshes an open seat spec while preserving its run mirror over SSE", async () => {
	let url = "";
	let viewer!: ConnectedViewer;
	const compatibility = new FakeCompatibility();
	const dashboard = new WebDashboard({
		readHtml: async () => HTML,
		randomToken: () => "2".repeat(64),
		readyTimeoutMs: 2_000,
		heartbeatTimeoutMs: 10_000,
		openBrowser: async (value) => {
			url = value;
			viewer = await connectViewer(value);
		},
	});
	const runtime = new TeamRuntime(compatibility, () => NOW, () => "session-1", () => dashboard, () => 60_000);
	const ctx = context({
		mode: "rpc",
		listModels: () => [
			{ provider: "test", id: "model", name: "model", contextWindow: 1 },
			{ provider: "test", id: "model-2", name: "model-2", contextWindow: 1 },
		],
	});
	try {
		await registerPlan(runtime, ctx);
		const seat = (dashboard as unknown as { members: Map<string, { spec: any; state: any; handle: DashboardMemberHandle }> }).members.get("default\u0000coder-a")!;
		const handle = seat.handle;
		handle.write({ type: "assistant_text", delta: "keep-me" });

		const amended = structuredClone(PLAN);
		amended.members = amended.members.map((entry) =>
			entry.id === "coder-a" ? { ...entry, role: "Updated Coder A", model: "test/model-2", thinking: "high" } : entry,
		);
		await runtime.execute({ action: "plan", expectedRevision: 1, plan: amended }, ctx);
		assert.equal(seat.handle, handle, "the open handle is reused, never rebuilt");
		assert.equal(seat.spec.role, "Updated Coder A");
		assert.equal(seat.spec.model, "test/model-2");
		assert.equal(seat.spec.thinking, "high");
		assert.equal(seat.spec.sessionId, runtime.getState().teams.default.members["coder-a"].sessionId);
		assert.equal(seat.state.assistant, "keep-me", "the run mirror is not overwritten by the roster sync");

		viewer.controller.abort();
		await waitFor(() => dashboard.status("default", "coder-a", "tui").visibility === "DETACHED");
		viewer = await connectViewer(url);
		const payloads = await readSseUntil(viewer.reader, (items) => items.some((item) => item.kind === "bootstrap"));
		const member = payloads.find((item) => item.kind === "bootstrap").members.find((entry: any) => entry.id === "coder-a");
		assert.equal(member.role, "Updated Coder A");
		assert.equal(member.model, "test/model-2");
		assert.equal(member.thinking, "high");
		assert.equal(member.state.assistant, "keep-me");
	} finally {
		viewer?.controller.abort();
		await runtime.shutdown(context({ mode: "rpc", hasUI: false }));
		await dashboard.shutdown();
	}
});
