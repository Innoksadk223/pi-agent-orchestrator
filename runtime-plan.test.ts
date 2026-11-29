import assert from "node:assert/strict";
import test from "node:test";
import {
	type CompatibilityPort,
	type ExecutionTask,
	type ExecutionTaskStatus,
	healthLevelFor,
	MEMBER_HEALTH_THRESHOLDS,
	migrateState,
	parseReportEnvelope,
	type PlanInput,
	planConfirmation,
	resolveTaskCancellation,
	runnableBatches,
	STATE_SCHEMA_VERSION,
	TeamRuntime,
	type RuntimeContext,
	type TeamRecord,
	type TeamState,
	validateToolRequest,
} from "./runtime.ts";
import { AgentTeamParams } from "./schema.ts";

function task(id: string, memberId: string, status: ExecutionTaskStatus, dependsOn: string[] = []): ExecutionTask {
	return {
		id,
		memberId,
		status,
		dependsOn,
		packet: {
			objective: `o-${id}`,
			constraints: [],
			dependencySummaries: {},
			ownedPaths: [`src/${id}`],
			acceptance: [`a-${id}`],
			relevantPaths: [],
			outputContract: "contract",
		},
		attempt: 0,
		updatedAt: "t",
	};
}

function member(id: string, role = `role-${id}`, instructions = `inst-${id}`) {
	return { id, kind: "coder" as const, role, instructions };
}

function stateWithPlan(tasks: Record<string, ExecutionTask> = {}): TeamState {
	return {
		schemaVersion: STATE_SCHEMA_VERSION,
		teams: {
			default: {
				id: "default",
				members: {},
				plan: {
					revision: 1,
					reviewerId: "rev",
					memberKinds: { rev: "reviewer" },
					acceptance: ["done"],
					registeredAt: "t0",
					updatedAt: "t0",
				},
				executionTasks: tasks,
				reviewRounds: {},
				expertRounds: {},
				pendingRequests: [],
			},
		},
		updatedAt: "t",
	};
}

test("cancel resolves every non-in-flight status directly", () => {
	const tasks = Object.fromEntries(
		(["PENDING", "READY", "BLOCKED", "REPORT_INVALID"] as ExecutionTaskStatus[]).map((status) => [status.toLowerCase(), task(status.toLowerCase(), "c", status)]),
	);
	const resolved = resolveTaskCancellation(tasks, ["pending", "ready", "blocked", "report_invalid"]);
	assert.deepEqual(
		resolved.map(({ id, direct }) => ({ id, direct })).sort((x, y) => x.id.localeCompare(y.id)),
		[
			{ id: "blocked", direct: true },
			{ id: "pending", direct: true },
			{ id: "ready", direct: true },
			{ id: "report_invalid", direct: true },
		],
	);
});

test("cancel rejects in-flight and review-loop statuses", () => {
	for (const status of ["RUNNING", "SUBMITTED", "FIX_REQUIRED", "VERIFIED", "CANCELED"] as ExecutionTaskStatus[]) {
		assert.throws(() => resolveTaskCancellation({ x: task("x", "c", status) }, ["x"]), /cannot be canceled from/u, status);
	}
});

test("cancel throws on unknown task ids", () => {
	assert.throws(() => resolveTaskCancellation({}, ["ghost"]), /Unknown execution task/u);
});

test("cancel cascades transitively through PENDING and READY dependents only", () => {
	const tasks = {
		a: task("a", "c1", "READY"),
		pendingChild: task("pendingChild", "c2", "PENDING", ["a"]),
		readyGrandchild: task("readyGrandchild", "c3", "PENDING", ["pendingChild"]),
		blockedSibling: task("blockedSibling", "c4", "BLOCKED", ["a"]),
		independent: task("independent", "c5", "PENDING"),
	};
	const resolved = resolveTaskCancellation(tasks, ["a"]);
	assert.deepEqual(
		resolved.map(({ id, direct }) => ({ id, direct })).sort((x, y) => x.id.localeCompare(y.id)),
		[
			{ id: "a", direct: true },
			{ id: "pendingChild", direct: false },
			{ id: "readyGrandchild", direct: false },
		],
	);
});

test("plan confirmation for initial registration renders the full view", () => {
	const text = planConfirmation(
		"t1",
		{
			configs: { coder: { ...member("coder"), model: { provider: "p", id: "m" }, thinking: "medium", tools: [] } },
			memberKinds: { coder: "coder" },
			tasks: { impl: task("impl", "coder", "READY") },
			acceptance: ["done"],
			reviewerId: "rev",
		},
		1,
	);
	assert.match(text, /## Roster \(1\)/u);
	assert.match(text, /## Execution DAG \(1 tasks\)/u);
	assert.match(text, /## Global acceptance \(1\)/u);
	// 门只在自动授权关闭时出现，所以正文必须说清楚这件事和跳过方式。
	assert.match(text, /\*\*Automatic authorization:\*\* OFF/u);
	assert.match(text, /set-auto \{auto:true\} before plan/u);
	assert.doesNotMatch(text, /Changes vs approved/u);
});

test("runnable batches group parallel-safe tasks and queue the rest with a reason", () => {
	const task = (id: string, memberId: string, paths: string[], status = "READY") => ({ id, memberId, status, dependsOn: [], packet: { ownedPaths: paths } });
	const team = {
		plan: { memberKinds: { a: "coder", b: "coder", rev: "reviewer" } },
		members: { a: { status: "IDLE" }, b: { status: "IDLE" }, rev: { status: "IDLE" } },
		executionTasks: {
			t1: task("t1", "a", ["src/a"]),
			t2: task("t2", "b", ["src/b"]),
			t3: task("t3", "b", ["docs"]),
			t4: task("t4", "a", ["src/a/deep"]),
			t5: task("t5", "rev", ["reports"]),
		},
	} as unknown as TeamRecord;
	const { batches, queued } = runnableBatches(team);
	assert.deepEqual(batches[0], ["t1", "t2", "t5"], "成员互异且路径不冲突的任务合成一批并行；kind 不再限制任务指派");
	assert.deepEqual(batches[1], ["t3", "t4"], "同一成员的第二件事排到下一批");
	assert.equal(queued.some((item) => item.reason.includes("not a coder")), false, "没有 kind 队列理由");
	team.members.a.status = "RUNNING";
	assert.equal(runnableBatches(team).queued.find((item) => item.id === "t1")?.reason, "a is busy");
});

function memberState(id: string, instructions: string): import("./runtime.ts").MemberState {
	const config = {
		...member(id, `role-${id}`, instructions),
		model: { provider: "p", id: "m" },
		thinking: "medium" as const,
		tools: ["read"],
	};
	return {
		...config,
		team: "t1",
		configHash: "hash-" + instructions,
		approvedAt: "t0",
		sessionId: "s-" + id,
		status: "APPROVED" as const,
	};
}

function amendedPlan() {
	return {
		configs: {
			coder: { ...member("coder", undefined, "inst-coder-v2"), model: { provider: "p", id: "m" }, thinking: "medium", tools: ["read"] },
			fixer: { ...member("fixer"), model: { provider: "p", id: "m" }, thinking: "medium", tools: [] },
		},
		memberKinds: { coder: "coder", fixer: "coder" } as Record<string, import("./runtime.ts").PlanMemberKind>,
		tasks: {
			impl: task("impl", "coder", "SUBMITTED"),
			rework: task("rework", "fixer", "PENDING", ["impl"]),
		},
		acceptance: ["done", "extra"],
		reviewerId: "rev-b",
	};
}

function approvedTeam(): import("./runtime.ts").TeamRecord {
	return {
		id: "t1",
		members: { coder: memberState("coder", "inst-coder-v1") },
		plan: {
			revision: 2,
			reviewerId: "rev-a",
			memberKinds: { coder: "coder" },
			acceptance: ["done", "obsolete"],
			registeredAt: "t0",
			updatedAt: "t0",
		},
		executionTasks: { impl: task("impl", "coder", "SUBMITTED") },
		reviewRounds: {},
		expertRounds: {},
		pendingRequests: [],
	};
}

// planConfirmation is called with the prepared plan and the approved team record.
test("amendment confirmation renders a delta view with reviewer highlight", () => {
	const text = planConfirmation("t1", amendedPlan(), 3, approvedTeam());
	assert.match(text, /⚠ Reviewer changed: rev-a → rev-b/u);
	assert.match(text, /## Changes vs approved revision 2/u);
	assert.match(text, /### Roster \(\+1 \/ ~1\)/u); // fixer added, coder edited
	assert.match(text, /- \+ \*\*fixer\*\*/u);
	assert.match(text, /~ \*\*coder\*\* — instructions changed/u);
	assert.match(text, /### Tasks \(\+1 \/ ~0 \/ =1 unchanged\)/u);
	assert.match(text, /- \+ \*\*rework\*\* → fixer/u);
	assert.doesNotMatch(text, /impl.*changed/u); // unchanged task definition stays silent
	assert.match(text, /### Global acceptance \(-1 \/ \+1\)/u);
	assert.match(text, /- − obsolete/u);
	assert.match(text, /- \+ extra/u);
});

test("validateToolRequest accepts cancel on planned teams and rejects bad payloads", () => {
	validateToolRequest({ action: "cancel", taskIds: ["a", "b"] }, stateWithPlan({ a: task("a", "c", "PENDING"), b: task("b", "d", "READY") }));
	const unplanned: TeamState = { schemaVersion: STATE_SCHEMA_VERSION, teams: {}, updatedAt: "t" };
	assert.throws(() => validateToolRequest({ action: "cancel", taskIds: ["a"] }, unplanned), /requires a registered plan/u);
	assert.throws(() => validateToolRequest({ action: "cancel", taskIds: [] }, stateWithPlan()), /unique taskIds/u);
	assert.throws(() => validateToolRequest({ action: "cancel", taskIds: ["a", "a"] }, stateWithPlan()), /unique taskIds/u);
	assert.throws(() => validateToolRequest({ action: "cancel", taskIds: ["a"], background: true }, stateWithPlan()), /forbids/u);
});

test("validateOnly is only valid with action plan", () => {
	assert.throws(() => validateToolRequest({ action: "run", taskId: "a", validateOnly: true }, stateWithPlan()), /only valid with action plan/u);
	assert.throws(() => validateToolRequest({ action: "status", validateOnly: false }, stateWithPlan()), /only valid with action plan/u);
	// plan itself accepts the flag; the amendment revision rule still applies underneath.
	const draft = {
		members: [member("a"), member("b")],
		reviewerId: "b",
		tasks: [{ id: "x", memberId: "a", objective: "o", ownedPaths: ["src/x"], acceptance: ["ok"] }],
		acceptance: ["done"],
	};
	validateToolRequest({ action: "plan", plan: draft, expectedRevision: 1, validateOnly: true }, stateWithPlan());
	assert.throws(
		() => validateToolRequest({ action: "plan", plan: draft, validateOnly: true }, stateWithPlan()),
		/amendment requires expectedRevision/u,
	);
});

test("public schema is one transport-compatible object with runtime-required fields optional", () => {
	const schema = AgentTeamParams as { type?: string; anyOf?: unknown; additionalProperties?: boolean; properties: Record<string, unknown>; required?: string[] };
	assert.equal(schema.type, "object");
	assert.equal(schema.anyOf, undefined);
	assert.equal(schema.additionalProperties, false);
	assert.deepEqual(schema.required, ["action"]);
	for (const field of [
		"plan", "taskId", "taskIds", "reviewRoundId", "verdict", "fixPrompt", "expertRoundId", "expertId", "objective", "member",
		"requestId", "answer", "message", "background", "timeout", "auto", "full", "expectedRevision", "validateOnly",
	]) assert.ok(field in schema.properties, `${field} remains available at the harness boundary`);
});


test("public requestId schema accepts runtime-generated source tuple ids", () => {
	const requestIdSchema = (AgentTeamParams as { properties: Record<string, unknown> }).properties.requestId as { pattern: string; maxLength: number };
	assert.ok(requestIdSchema);
	assert.equal(requestIdSchema.maxLength, 200);
	assert.match("execution:task-a:1", new RegExp(requestIdSchema.pattern, "u"));
	assert.match("review:review-1:99", new RegExp(requestIdSchema.pattern, "u"));
	assert.doesNotMatch("review id with spaces", new RegExp(requestIdSchema.pattern, "u"));
});

test("steer validates member id and message and forbids cross-action control fields", () => {
	const planned = stateWithPlan({ a: task("a", "c", "READY") });
	planned.teams.default.members.c = memberState("c", "inst-c");
	assert.throws(() => validateToolRequest({ action: "steer", member: { id: "c" } }, planned), /steer requires member\.id and message/u);
	assert.throws(() => validateToolRequest({ action: "steer", message: "hi" }, planned), /steer requires member\.id and message/u);
	assert.throws(
		() => validateToolRequest({ action: "steer", member: { id: "ghost" }, message: "hi" }, planned),
		/Unknown member/u,
	);
	assert.throws(
		() => validateToolRequest(
			{ action: "steer", member: { id: "c" }, message: "hi", taskId: "a" },
			planned,
		),
		/steer forbids .*taskId/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "steer", member: { id: "c" }, message: "hi", answer: "x" }, planned),
		/steer forbids .*answer/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "steer", member: { id: "c" }, message: "hi", background: true }, planned),
		/steer forbids .*background/u,
	);
	// member id only: extra member config is rejected by the shared assertMemberIdOnly path.
	assert.throws(
		() => validateToolRequest({ action: "steer", member: { id: "c", role: "x" }, message: "hi" }, planned),
		/accepts member id only/u,
	);
});

test("pause keeps the single-task contract while resume selects exactly one existing target", () => {
	const unplanned: TeamState = { schemaVersion: STATE_SCHEMA_VERSION, teams: {}, updatedAt: "t" };
	assert.throws(() => validateToolRequest({ action: "pause", taskId: "a" }, unplanned), /pause requires a registered plan/u);
	assert.throws(() => validateToolRequest({ action: "resume", taskId: "a" }, unplanned), /resume requires a registered plan/u);
	assert.throws(() => validateToolRequest({ action: "pause" }, stateWithPlan()), /pause requires taskId/u);
	assert.throws(
		() => validateToolRequest({ action: "resume" }, stateWithPlan()),
		/resume requires exactly one of taskId, reviewRoundId, or expertRoundId/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "resume", taskId: "a", reviewRoundId: "r" }, stateWithPlan()),
		/resume requires exactly one of taskId, reviewRoundId, or expertRoundId/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "pause", taskId: "a", background: true }, stateWithPlan()),
		/pause forbids background/u,
	);
	// resume keeps run's explicit dispatch semantics: background is allowed on all three selectors.
	validateToolRequest({ action: "resume", taskId: "a", background: false }, stateWithPlan());
	validateToolRequest({ action: "resume", reviewRoundId: "r", background: true }, stateWithPlan());
	validateToolRequest({ action: "resume", expertRoundId: "e", background: true }, stateWithPlan());
	assert.throws(
		() => validateToolRequest({ action: "pause", taskId: "a", requestId: "r" }, stateWithPlan()),
		/pause forbids .*requestId/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "resume", taskId: "a", member: { id: "c" } }, stateWithPlan()),
		/resume forbids .*member/u,
	);
});

test("answer-request and resolve-request accept only their own lifecycle fields", () => {
	assert.throws(
		() => validateToolRequest({ action: "answer-request", answer: "x" }, stateWithPlan()),
		/answer-request requires requestId/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "answer-request", requestId: "r" }, stateWithPlan()),
		/answer-request requires answer/u,
	);
	validateToolRequest({ action: "answer-request", requestId: "r", answer: "x" }, stateWithPlan());
	validateToolRequest({ action: "resolve-request", requestId: "r" }, stateWithPlan());
	assert.throws(
		() => validateToolRequest({ action: "resolve-request", requestId: "r", answer: "x" }, stateWithPlan()),
		/resolve-request forbids .*answer/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "answer-request", requestId: "r", answer: "x", message: "steer text" }, stateWithPlan()),
		/answer-request forbids .*message/u,
	);
	// Control fields stay confined: no other action may smuggle message/requestId/answer.
	assert.throws(() => validateToolRequest({ action: "run", taskId: "a", message: "x" }, stateWithPlan()), /run forbids .*message/u);
	assert.throws(() => validateToolRequest({ action: "status", requestId: "r" }, stateWithPlan()), /status forbids .*requestId/u);
});

test("legacy snapshots default missing requests to OPEN and keep pending messages undelivered", () => {
	const versionTwo = structuredClone(stateWithPlan());
	versionTwo.schemaVersion = 2 as unknown as typeof STATE_SCHEMA_VERSION;
	delete (versionTwo.teams.default as unknown as { memberMessages?: unknown }).memberMessages;
	assert.equal(migrateState(versionTwo, "t0").schemaVersion, STATE_SCHEMA_VERSION, "the immediately previous schema remains readable");

	const legacy = structuredClone(stateWithPlan());
	legacy.schemaVersion = 1 as unknown as typeof STATE_SCHEMA_VERSION;
	const team = legacy.teams.default;
	delete (team as unknown as { pendingRequests?: unknown }).pendingRequests;
	delete (team as unknown as { memberMessages?: unknown }).memberMessages;
	const recovered = migrateState(legacy, "t0");
	assert.deepEqual(recovered.teams.default.pendingRequests, []);
	assert.equal((recovered.teams.default as unknown as { memberMessages?: unknown }).memberMessages, undefined, "旧私信字段迁移后不再存在");

	const withState = structuredClone(stateWithPlan());
	withState.schemaVersion = 1 as unknown as typeof STATE_SCHEMA_VERSION;
	withState.teams.default.pendingRequests = [
		// 无 status 的旧请求:默认 OPEN,绝不凭空判定已答复/已解决。
		{ id: "r1", fromType: "execution", fromId: "t1", kind: "question", text: "旧问题", createdAt: "t0" },
		{ id: "r2", fromType: "execution", fromId: "t1", kind: "scope", text: "已答复", createdAt: "t0", status: "ANSWERED", answer: "a", answeredAt: "t0" },
		{ id: "r3", fromType: "execution", fromId: "t1", kind: "dependency", text: "已关闭", createdAt: "t0", status: "RESOLVED", resolvedAt: "t0" },
	];
	withState.teams.default.memberMessages = [
		{ id: "m1", to: "c", fromType: "review", fromId: "r1", text: "排队的旧消息", createdAt: "t0" },
		{ id: "m2", to: "leader", fromId: "r1", text: "给 Leader 的旧消息", createdAt: "t1" },
	];
	const migrated = migrateState(withState, "t0").teams.default;
	assert.equal(migrated.pendingRequests[0].status, "OPEN");
	assert.equal(migrated.pendingRequests[1].status, "ANSWERED");
	assert.equal(migrated.pendingRequests[1].answer, "a");
	assert.equal(migrated.pendingRequests[2].status, "RESOLVED");
	// 旧私信按时间顺序变成 answer 帖：收件人成为提及，发给 leader 的不算提及。
	const channel = migrated.channel ?? [];
	assert.equal(channel.length, 2, "旧消息逐条迁移成帖");
	assert.deepEqual(channel.map((post) => [post.seq, post.kind, post.mentions]), [
		[1, "answer", ["c"]],
		[2, "answer", []],
	]);
	assert.equal(channel[0].from, "r1", "没有 fromPeer 时用 fromId 作为作者");
	assert.equal((migrated as unknown as { memberMessages?: unknown }).memberMessages, undefined, "迁移后删除旧字段");
});

test("healthLevelFor applies fixed thresholds with the highest level and an alert-only reason", () => {
	const base = { toolErrors: 0, repeatedToolRuns: 0, autoRetries: 0 };
	const normal = healthLevelFor(base);
	assert.equal(normal.level, "NORMAL");
	assert.equal(normal.reason, undefined);
	const elevated = healthLevelFor({ ...base, toolErrors: MEMBER_HEALTH_THRESHOLDS.toolErrorElevated });
	assert.equal(elevated.level, "ELEVATED");
	assert.match(elevated.reason ?? "", /consecutive tool errors.*no auto steer\/stop\/kill/u);
	assert.equal(healthLevelFor({ ...base, toolErrors: MEMBER_HEALTH_THRESHOLDS.toolErrorDegraded }).level, "DEGRADED");
	assert.equal(healthLevelFor({ ...base, toolErrors: MEMBER_HEALTH_THRESHOLDS.toolErrorCritical }).level, "CRITICAL");
	const repeated = healthLevelFor({ ...base, repeatedTool: "edit", repeatedToolRuns: MEMBER_HEALTH_THRESHOLDS.repeatedToolDegraded });
	assert.equal(repeated.level, "DEGRADED");
	assert.match(repeated.reason ?? "", /tool edit ran .*x in the round/u);
	const retried = healthLevelFor({ ...base, autoRetries: MEMBER_HEALTH_THRESHOLDS.autoRetryCritical });
	assert.equal(retried.level, "CRITICAL");
	assert.match(retried.reason ?? "", /auto-retries.*no auto steer\/stop\/kill/u);
	// 多维度归一为最严重等级,reason 保留最高成因。
	const worst = healthLevelFor({
		...base,
		toolErrors: MEMBER_HEALTH_THRESHOLDS.toolErrorCritical + 1,
		repeatedTool: "read",
		repeatedToolRuns: MEMBER_HEALTH_THRESHOLDS.repeatedToolElevated,
	});
	assert.equal(worst.level, "CRITICAL");
	assert.match(worst.reason ?? "", /consecutive tool errors/u);
	// 低于阈值的噪音不抬级。
	assert.equal(healthLevelFor({ ...base, repeatedTool: "read", repeatedToolRuns: 2 }).level, "NORMAL");
});

test("report envelopes reject the removed messages field for all three kinds", () => {
	// 顶层 messages 曾是一条半死的写通道：现在它必须像任何未知字段一样被拒绝。
	const envelope = (report: Record<string, unknown>) => `body\n${JSON.stringify({ agent_team_report: report })}`;
	const legacy = [{ to: "coder", text: "hi" }];
	const execution = { type: "execution", taskId: "a", status: "SUBMITTED", summary: "s", evidence: [], requests: [], messages: legacy };
	assert.throws(() => parseReportEnvelope(envelope(execution), "execution"), /unsupported fields: messages/u);
	const review = { type: "review", reviewRoundId: "r", summary: "s", evidence: [], requests: [], messages: legacy, decisions: [{ taskId: "a", verdict: "VERIFIED" }] };
	assert.throws(() => parseReportEnvelope(envelope(review), "review"), /unsupported fields: messages/u);
	const expert = { type: "expert", expertRoundId: "e", summary: "s", evidence: [], requests: [], messages: legacy };
	assert.throws(() => parseReportEnvelope(envelope(expert), "expert"), /unsupported fields: messages/u);
	// 合法信封仍被接受，且不再带 messages 字段。
	const clean = envelope({ type: "execution", taskId: "a", status: "SUBMITTED", summary: "s", evidence: [], requests: [] });
	assert.equal("messages" in parseReportEnvelope(clean, "execution"), false);
});

test("plan confirmation renders the Leader as reviewer when reviewerId is absent", () => {
	const text = planConfirmation(
		"t1",
		{
			configs: { solo: { ...member("solo"), model: { provider: "p", id: "m" }, thinking: "medium", tools: [] } },
			memberKinds: { solo: "product" },
			tasks: { impl: task("impl", "solo", "READY") },
			acceptance: ["done"],
		},
		1,
	);
	assert.match(text, /## Roster \(1\)/u);
	assert.match(text, /\*\*Reviewer:\*\* leader/u);
	assert.doesNotMatch(text, /Reviewer changed/u);
});

test("validateToolRequest accepts one-member plans without reviewerId and rejects unknown reviewers", async () => {
	const context: RuntimeContext = {
		cwd: "/tmp",
		mode: "json",
		model: { provider: "p", id: "m" },
		thinking: "medium",
		trusted: true,
		hasUI: false,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: () => {},
	};
	const runtime = new TeamRuntime({} as CompatibilityPort, () => "t0");
	const plan: PlanInput = {
		members: [{ id: "solo", kind: "product", role: "全栈交付", instructions: "实现并自检。" }],
		tasks: [{ id: "x", memberId: "solo", objective: "交付 X。", ownedPaths: ["src/x"], acceptance: ["X 完成"] }],
		acceptance: ["done"],
	};
	// 单成员 + 非 coder 领任务 + 无 reviewerId：validateOnly 跑完全部语义校验。
	await runtime.execute({ action: "plan", plan, validateOnly: true }, context);
	await assert.rejects(
		runtime.execute({ action: "plan", plan: { ...plan, reviewerId: "ghost" }, validateOnly: true }, context),
		/reviewerId ghost must name a planned member/u,
	);
});

test("review needs a plan reviewer and points to verify when reviewerId is absent", () => {
	const planned = stateWithPlan({ a: task("a", "c", "SUBMITTED") });
	delete planned.teams.default.plan!.reviewerId;
	assert.throws(
		() => validateToolRequest({ action: "review", reviewRoundId: "r", taskIds: ["a"] }, planned),
		/use verify \{taskId, verdict\}/u,
	);
});

test("verify validates taskId, verdict and the fixPrompt rules, and no other action carries them", () => {
	const planned = stateWithPlan({ a: task("a", "c", "SUBMITTED") });
	assert.throws(() => validateToolRequest({ action: "verify", verdict: "VERIFIED" }, planned), /verify requires taskId/u);
	assert.throws(() => validateToolRequest({ action: "verify", taskId: "a" }, planned), /requires verdict/u);
	assert.throws(
		() => validateToolRequest({ action: "verify", taskId: "a", verdict: "VERIFIED", fixPrompt: "x" }, planned),
		/VERIFIED forbids fixPrompt/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "verify", taskId: "a", verdict: "FIX_REQUIRED" }, planned),
		/FIX_REQUIRED requires fixPrompt/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "verify", taskId: "a", verdict: "FIX_REQUIRED", fixPrompt: "   " }, planned),
		/FIX_REQUIRED requires fixPrompt/u,
	);
	validateToolRequest({ action: "verify", taskId: "a", verdict: "VERIFIED" }, planned);
	validateToolRequest({ action: "verify", taskId: "a", verdict: "FIX_REQUIRED", fixPrompt: "修复空输入" }, planned);
	assert.throws(
		() => validateToolRequest({ action: "verify", taskId: "a", verdict: "VERIFIED", member: { id: "c" } }, planned),
		/verify forbids member/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "run", taskId: "a", verdict: "VERIFIED" }, planned),
		/run forbids verdict\/fixPrompt/u,
	);
});

test("plan registration refuses the leader id reserved for member uplink", async () => {
	const ctx = {
		cwd: "/tmp",
		mode: "json" as const,
		model: { provider: "p", id: "m" },
		thinking: "medium" as const,
		trusted: true,
		hasUI: false,
		parentPersisted: true,
		capabilities: { appendEntry: true, getBranch: true },
		confirm: async () => true,
		appendSnapshot: () => {},
	};
	for (const id of ["leader", "Leader", "LEADER"]) {
		const runtime = new TeamRuntime({} as CompatibilityPort, () => "t0");
		const plan = {
			members: [
				{ id, kind: "coder" as const, role: "实现", instructions: "实现任务。" },
				{ id: "rev", kind: "reviewer" as const, role: "评审", instructions: "只读评审。", tools: ["read"] },
			],
			reviewerId: "rev",
			tasks: [{ id: "x", memberId: id, objective: "o", ownedPaths: ["src/x"], acceptance: ["ok"] }],
			acceptance: ["done"],
		};
		// 大小写不敏感：任何写法都不得占用成员上行保留收件人的名字。
		await assert.rejects(
			runtime.execute({ action: "plan", plan, validateOnly: true }, ctx),
			/reserved for the main agent/u,
			id,
		);
	}
});
