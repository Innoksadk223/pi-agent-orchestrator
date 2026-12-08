import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { MAX_POST_TEXT_CHARS, MAX_READ_POSTS } from "./channel-protocol.ts";
import { MAX_PARALLEL_TASKS, THINKING_LEVELS, type ToolParams } from "./runtime.ts";

const Id = Type.String({
	minLength: 1,
	maxLength: 64,
	pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$",
});
// Runtime-generated request IDs include their source tuple, e.g. execution:task-a:1.
const RequestId = Type.String({
	minLength: 1,
	maxLength: 200,
	pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]*$",
});
const ToolName = Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-zA-Z0-9_-]+$" });
const Prompt = Type.String({ minLength: 1, maxLength: 8000 });
// Member 与 PlanMember 共用同一份模型/思考文案：只写一次，避免两处长句各自漂移。
const MODEL_HINT =
	"Omit to inherit; amendments keep the model. Only set an exact provider/model.";
const THINKING_HINT = "Omit to inherit.";
const Member = Type.Object(
	{
		id: Id,
		role: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
		instructions: Type.Optional(Prompt),
		headPrompt: Type.Optional(Prompt),
		tailPrompt: Type.Optional(Prompt),
		model: Type.Optional(Type.String({ minLength: 3, maxLength: 200, description: MODEL_HINT })),
		thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: THINKING_HINT })),
		tools: Type.Optional(Type.Array(ToolName, { minItems: 1, maxItems: 20, uniqueItems: true })),
	},
	{ additionalProperties: false },
);
const PlanMember = Type.Object(
	{
		id: Id,
		kind: StringEnum(["coder", "reviewer", "debugger", "product", "optimizer"] as const),
		role: Type.String({ minLength: 1, maxLength: 500 }),
		instructions: Prompt,
		headPrompt: Type.Optional(Prompt),
		tailPrompt: Type.Optional(Prompt),
		model: Member.properties.model,
		thinking: Member.properties.thinking,
		tools: Member.properties.tools,
	},
	{ additionalProperties: false },
);
const PlannedTask = Type.Object(
	{
		id: Id,
		memberId: Id,
		objective: Prompt,
		constraints: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 30 })),
		dependsOn: Type.Optional(Type.Array(Id, { maxItems: 30, uniqueItems: true })),
		ownedPaths: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 100, uniqueItems: true }),
		acceptance: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { minItems: 1, maxItems: 30 }),
		relevantPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 100, uniqueItems: true })),
		headPrompt: Type.Optional(Prompt),
		tailPrompt: Type.Optional(Prompt),
		outputContract: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
	},
	{ additionalProperties: false },
);
const Plan = Type.Object(
	{
		// 成员数不设下限 2：单成员计划由 Leader 直接 verify，不再强制先凑一个 reviewer。
		members: Type.Array(PlanMember, { minItems: 1, maxItems: 32 }),
		// 可选：缺省时 Leader 是唯一终裁者（verify）；显式给出时保留原 review 轮次。
		reviewerId: Type.Optional(Id),
		tasks: Type.Array(PlannedTask, { minItems: 1, maxItems: 200 }),
		acceptance: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { minItems: 1, maxItems: 50 }),
	},
	{ additionalProperties: false },
);

// Keep one transport-compatible object at the harness boundary. Action-specific
// requiredness and cross-field permissions stay in validateToolRequest(), where
// the runtime can return precise errors without relying on JSON Schema unions.
export const AgentTeamParams = Type.Object(
	{
		action: StringEnum([
			"plan", "run", "parallel", "review", "verify", "expert", "consult", "wait", "status", "stop", "kill", "cancel",
			"close", "set-model", "set-auto", "drive", "steer", "pause", "resume", "answer-request", "resolve-request",
			"post", "read",
		] as const),
		team: Type.Optional(Id),
		member: Type.Optional(Member),
		plan: Type.Optional(Plan),
		expectedRevision: Type.Optional(Type.Integer({ minimum: 1 })),
		validateOnly: Type.Optional(Type.Boolean()),
		taskId: Type.Optional({
			...Id,
			description: "run/pause: the task; resume: a target id.",
		}),
		taskIds: Type.Optional(Type.Array(Id, { minItems: 1, maxItems: MAX_PARALLEL_TASKS, uniqueItems: true })),
		reviewRoundId: Type.Optional({
			...Id,
			description: "review: new round id.",
		}),
		// Leader 直审：只对 SUBMITTED 任务生效，fixPrompt 仅在 FIX_REQUIRED 时必填。
		verdict: Type.Optional(StringEnum(["VERIFIED", "FIX_REQUIRED"] as const)),
		fixPrompt: Type.Optional(Prompt),
		expertRoundId: Type.Optional({
			...Id,
			description: "expert: new round id; consult: optional.",
		}),
		expertId: Type.Optional(Id),
		objective: Type.Optional(Prompt),
		full: Type.Optional(Type.Boolean()),
		background: Type.Optional(Type.Boolean()),
		// wait 的等待上限，单位毫秒；下限与运行时夹取一致，传更小的值在 schema 层直接拒绝。
		timeout: Type.Optional(
			Type.Integer({ minimum: 1000, description: "wait: 等待上限，单位毫秒（>= 1000）。" }),
		),
		auto: Type.Optional(Type.Boolean()),
		// drive: 团队级自动推进开关。taskIds 对 verify 是批量验收。
		on: Type.Optional(Type.Boolean({ description: "drive: enable automatic dispatch." })),
		message: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_POST_TEXT_CHARS })),
		requestId: Type.Optional(RequestId),
		answer: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
		// read: 从哪条 seq 之后读、最多读几条；不填则从成员自己未读的位置开始。
		since: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_READ_POSTS })),
	},
	{ additionalProperties: false },
);

// The public schema is intentionally transport-compatible; runtime validation
// remains the second line of defense for action-specific fields and state.
type SchemaParams = Static<typeof AgentTeamParams>;
const _typeCheck: SchemaParams extends ToolParams ? true : never = true;
void _typeCheck;
