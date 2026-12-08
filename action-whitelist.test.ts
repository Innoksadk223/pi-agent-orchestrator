// 契约缺口回归：动作字段白名单是唯一权威，新增字段不可能再漏禁。
//
// 背景（卡片 c_m6i2g6 第 2、4 点）：
// 1. schema 的 timeout 只写 minimum: 1，与运行时 Math.max(1000, …) 夹取矛盾，
//    按秒传 150 会被夹成 1 秒后立刻返回 RUNNING，看起来像成员卡死。
// 2. runtime 里 12 个 action 手写 forbid(...) 名单，全部漏禁 since/limit，
//    set-model 还漏禁 headPrompt/tailPrompt，且 ToolParams 的 action 联合类型漏了 "close"。
//    现在校验由 ACTION_FIELDS 一张表生成，本文件逐 action × 逐字段证明表即契约。
import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { ACTION_FIELDS, CONTROL_FIELDS, STATE_SCHEMA_VERSION, TeamInputError, validateToolRequest } from "./runtime.ts";
import type { ToolParams } from "./runtime.ts";
import { AgentTeamParams } from "./schema.ts";

const ACTIONS = Object.keys(ACTION_FIELDS) as Array<ToolParams["action"]>;

// 每个控制字段一个最小占位值：只为证明白名单判定，不要求整条请求语义合法。
const SAMPLE: Record<string, unknown> = {
	member: { id: "coder-a" },
	plan: { members: [], tasks: [], acceptance: [] },
	expectedRevision: 1,
	validateOnly: true,
	taskId: "task-a",
	taskIds: ["task-a"],
	reviewRoundId: "review-1",
	verdict: "VERIFIED",
	fixPrompt: "修复",
	expertRoundId: "expert-1",
	expertId: "coder-a",
	objective: "只读问题",
	background: true,
	timeout: 1_000,
	auto: true,
	on: true,
	full: true,
	message: "正文",
	requestId: "execution:task-a:1",
	answer: "答复",
	since: 0,
	limit: 1,
};

// validateToolRequest 只读 teams；这里只要成员存在，不涉状态校验。
const stateWithMember = () =>
	({
		schemaVersion: STATE_SCHEMA_VERSION,
		updatedAt: new Date(0).toISOString(),
		teams: {
			default: {
				id: "default",
				members: { "coder-a": { id: "coder-a", team: "default" } },
				plan: { reviewerId: "reviewer" },
			},
		},
	}) as never;

const schemaActions = () =>
	(AgentTeamParams as unknown as { properties: { action: { enum: string[] } } }).properties.action.enum;

test("每个 schema action 都有白名单，且表里没有 schema 之外的 action", () => {
	assert.deepEqual([...ACTIONS].sort(), [...schemaActions()].sort());
	for (const action of ACTIONS) {
		for (const field of ACTION_FIELDS[action]) {
			assert.ok((CONTROL_FIELDS as readonly string[]).includes(field), `${action} 的 ${field} 不在控制字段总表里`);
		}
	}
});

test("控制字段总表没有死字段：每个字段至少被一个 action 允许", () => {
	const claimed = new Set<string>(ACTIONS.flatMap((action) => ACTION_FIELDS[action]));
	for (const field of CONTROL_FIELDS) {
		assert.ok(claimed.has(field), `${field} 没有任何 action 允许，应移出总表`);
	}
});

test("逐 action × 逐字段：不在白名单里的控制字段一律在副作用前拒绝", () => {
	for (const action of ACTIONS) {
		for (const field of CONTROL_FIELDS) {
			if (ACTION_FIELDS[action].includes(field)) continue;
			if (field === "validateOnly") continue; // 先由 validateOnly 专属检查报错，见下一条。
			const params = { action, [field]: SAMPLE[field] } as never as ToolParams;
			assert.throws(
				() => validateToolRequest(params, stateWithMember()),
				(error: unknown) => error instanceof TeamInputError && new RegExp(`${action} forbids`, "u").test(error.message),
				`${action} 必须拒绝 ${field}`,
			);
		}
	}
});

test("曾经漏禁的具体组合：since/limit 与 set-model 的 headPrompt/tailPrompt", () => {
	const cases: Array<[string, ToolParams, RegExp]> = [
		["run + since", { action: "run", taskId: "task-a", since: 3 } as ToolParams, /run forbids since/u],
		["status + limit", { action: "status", limit: 5 } as ToolParams, /status forbids limit/u],
		["close + since", { action: "close", since: 0 } as ToolParams, /close forbids since/u],
		["post + limit", { action: "post", message: "hi", limit: 2 } as ToolParams, /post forbids limit/u],
		["wait + since", { action: "wait", member: { id: "coder-a" }, since: 1 } as ToolParams, /wait forbids since/u],
		["steer + since", { action: "steer", member: { id: "coder-a" }, message: "hi", since: 1 } as ToolParams, /steer forbids since/u],
	];
	for (const [label, params, pattern] of cases) {
		assert.throws(() => validateToolRequest(params, stateWithMember()), pattern, label);
	}
	assert.throws(
		() => validateToolRequest({ action: "set-model", member: { id: "coder-a", model: "m", headPrompt: "x" } }, stateWithMember()),
		/set-model accepts member id, model, and optional thinking only; forbids headPrompt/u,
	);
	assert.throws(
		() => validateToolRequest({ action: "set-model", member: { id: "coder-a", model: "m", tailPrompt: "x" } }, stateWithMember()),
		/set-model accepts member id, model, and optional thinking only; forbids tailPrompt/u,
	);
});

test("白名单以内的字段不会被 forbid 拦截，只有动作本身的要求报错", () => {
	for (const action of ACTIONS) {
		const params = { action } as Record<string, unknown>;
		for (const field of ACTION_FIELDS[action]) params[field] = SAMPLE[field];
		let message = "";
		try {
			validateToolRequest(params as unknown as ToolParams, stateWithMember());
		} catch (error) {
			message = (error as Error).message;
		}
		assert.ok(!message.startsWith(`${action} forbids`), `${action} 不应把白名单字段当成越界：${message}`);
	}
});

test("close 是运行时 action 联合类型的一员，不再落到 Unknown action", () => {
	assert.ok("close" in ACTION_FIELDS);
	assert.doesNotThrow(() => validateToolRequest({ action: "close" }, stateWithMember()));
	assert.throws(
		() => validateToolRequest({ action: "close" } as never, { schemaVersion: STATE_SCHEMA_VERSION, updatedAt: "", teams: {} } as never),
		/Unknown team default; nothing to close/u,
	);
});

test("timeout 的单位与下限和运行时夹取一致：毫秒，小于 1000 在 schema 层直接拒绝", () => {
	const timeout = (AgentTeamParams as unknown as { properties: Record<string, { minimum?: number; description?: string }> })
		.properties.timeout;
	assert.equal(timeout.minimum, 1000, "schema 下限必须与运行时 Math.max(1000, …) 一致");
	assert.match(String(timeout.description), /毫秒/u, "schema 必须写明单位是毫秒");
	assert.doesNotThrow(() => Value.Parse(AgentTeamParams, { action: "wait", member: { id: "coder-a" }, timeout: 1_000 }));
	assert.throws(() => Value.Parse(AgentTeamParams, { action: "wait", member: { id: "coder-a" }, timeout: 150 }));
	assert.throws(() => Value.Parse(AgentTeamParams, { action: "wait", member: { id: "coder-a" }, timeout: 1 }));
});
