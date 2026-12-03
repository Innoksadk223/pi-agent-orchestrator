import assert from "node:assert/strict";
import test from "node:test";
import { parseReportEnvelope, type ReportEnvelopeError } from "./runtime.ts";

test("1. 标准执行块：解析 status/summary/evidence/request 并填入派发 taskId", () => {
	const output = [
		"<report>",
		"status: SUBMITTED",
		"summary: 完成了汇报解析改造",
		"evidence: runtime.ts:1900",
		"evidence: web-dashboard.html:2445",
		"request: question | 是否保留旧字段",
		"request: scope | 确认边界",
		"unknown_key: 忽略不报错",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(output, "execution", "t1-format"), {
		type: "execution",
		taskId: "t1-format",
		status: "SUBMITTED",
		summary: "完成了汇报解析改造",
		evidence: ["runtime.ts:1900", "web-dashboard.html:2445"],
		requests: [
			{ kind: "question", text: "是否保留旧字段" },
			{ kind: "scope", text: "确认边界" },
		],
	});
});

test("2. 全角冒号、大写键名、成对引号/反引号与大小写不敏感值", () => {
	const output = [
		"前置正文不限。",
		"<REPORT>",
		"STATUS： `blocked`",
		'SUMMARY： "等待接口确认"',
		"EVIDENCE： 'runtime.ts:650'",
		"REQUEST： QUESTION | “要问的事”",
		"</REPORT>",
		"   ",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(output, "execution", "task-a"), {
		type: "execution",
		taskId: "task-a",
		status: "BLOCKED",
		summary: "等待接口确认",
		evidence: ["runtime.ts:650"],
		requests: [{ kind: "question", text: "要问的事" }],
	});
});

test("3. 缺 summary 抛 ReportEnvelopeError", () => {
	const output = "<report>\nstatus: SUBMITTED\n</report>";
	assert.throws(
		() => parseReportEnvelope(output, "execution", "task-a"),
		(error: ReportEnvelopeError) => error.code === "REPORT_FIELDS_INVALID" && /summary/u.test(error.message),
	);
});

test("4. 执行任务缺 status 抛 ReportEnvelopeError", () => {
	const output = "<report>\nsummary: 改完了\n</report>";
	assert.throws(
		() => parseReportEnvelope(output, "execution", "task-a"),
		(error: ReportEnvelopeError) => error.code === "REPORT_FIELDS_INVALID" && /status/u.test(error.message),
	);
});

test("5. 审查 FIX_REQUIRED 缺对应 <fix> 块抛错，有 <fix> 时正确收下多行正文", () => {
	const missingFix = [
		"<report>",
		"summary: docs 需返工",
		"verdict: pipe VERIFIED",
		"verdict: docs FIX_REQUIRED",
		"</report>",
	].join("\n");
	assert.throws(
		() => parseReportEnvelope(missingFix, "review", "rev-1"),
		(error: ReportEnvelopeError) => error.code === "REPORT_FIELDS_INVALID" && /docs/u.test(error.message),
	);

	const withFix = [
		"<report>",
		"summary: pipe 通过，docs 需返工",
		"verdict: pipe verified",
		"verdict: docs fix_required",
		"<fix docs>",
		"第一行修改意见",
		"第二行修改意见",
		"</fix>",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(withFix, "review", "rev-1"), {
		type: "review",
		reviewRoundId: "rev-1",
		summary: "pipe 通过，docs 需返工",
		evidence: [],
		requests: [],
		decisions: [
			{ taskId: "pipe", verdict: "VERIFIED" },
			{ taskId: "docs", verdict: "FIX_REQUIRED", fix_prompt: "第一行修改意见\n第二行修改意见" },
		],
	});
});

test("6. 审查 VERIFIED 带同名 <fix> 块时忽略该块", () => {
	const output = [
		"<report>",
		"summary: 全部通过",
		"verdict: pipe VERIFIED",
		"<fix pipe>",
		"这条应被忽略",
		"</fix>",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(output, "review", "rev-2"), {
		type: "review",
		reviewRoundId: "rev-2",
		summary: "全部通过",
		evidence: [],
		requests: [],
		decisions: [{ taskId: "pipe", verdict: "VERIFIED" }],
	});
});

test("7. summary 超 2000 字截断收下，不判废", () => {
	const longSummary = "甲".repeat(2500);
	const output = `<report>\nstatus: SUBMITTED\nsummary: ${longSummary}\n</report>`;
	const parsed = parseReportEnvelope(output, "execution", "task-long");
	assert.equal(parsed.summary.length, 2000);
	assert.equal(parsed.summary, "甲".repeat(2000));
});

test("8. evidence 超 40 条与 request 超 10 条截断收下，不判废", () => {
	const lines = ["<report>", "status: SUBMITTED", "summary: 批量结果"];
	for (let i = 1; i <= 45; i++) lines.push(`evidence: src/f${i}.ts:${i}`);
	for (let i = 1; i <= 12; i++) lines.push(`request: question | 问题 ${i}`);
	lines.push("</report>");
	const parsed = parseReportEnvelope(lines.join("\n"), "execution", "task-many");
	assert.equal(parsed.evidence.length, 40);
	assert.equal(parsed.evidence[0], "src/f1.ts:1");
	assert.equal(parsed.evidence[39], "src/f40.ts:40");
	assert.equal(parsed.requests.length, 10);
	assert.equal(parsed.requests[9]?.text, "问题 10");
});

test("9. 非法 request kind 判错", () => {
	const output = [
		"<report>",
		"status: SUBMITTED",
		"summary: 完成了",
		"request: urgent | 立刻看",
		"</report>",
	].join("\n");
	assert.throws(
		() => parseReportEnvelope(output, "execution", "task-a"),
		(error: ReportEnvelopeError) => error.code === "REPORT_FIELDS_INVALID" && /urgent/u.test(error.message),
	);
});

test("10. <report> 块后还有非空正文判缺失", () => {
	const output = [
		"<report>",
		"status: SUBMITTED",
		"summary: 完成了",
		"</report>",
		"顺便再说一句",
	].join("\n");
	assert.throws(
		() => parseReportEnvelope(output, "execution", "task-a"),
		(error: ReportEnvelopeError) => error.code === "REPORT_ENVELOPE_MISSING",
	);
});

test("11. 多个 <report> 块取最后一个解析", () => {
	const output = [
		"前面示例块：",
		"<report>",
		"status: BLOCKED",
		"summary: 这是示例",
		"</report>",
		"最终结果：",
		"<report>",
		"status: SUBMITTED",
		"summary: 这是最终结论",
		"evidence: runtime.ts:10",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(output, "execution", "task-final"), {
		type: "execution",
		taskId: "task-final",
		status: "SUBMITTED",
		summary: "这是最终结论",
		evidence: ["runtime.ts:10"],
		requests: [],
	});
});

test("12. 旧 JSON 信封完整兼容", () => {
	const output = `正文。\n${JSON.stringify({
		agent_team_report: {
			type: "execution",
			taskId: "task-legacy",
			status: "SUBMITTED",
			summary: "旧格式仍可解析",
			evidence: ["a.ts:1"],
			requests: [{ kind: "human", text: "确认发布" }],
		},
	})}`;
	assert.deepEqual(parseReportEnvelope(output, "execution", "task-legacy"), {
		type: "execution",
		taskId: "task-legacy",
		status: "SUBMITTED",
		summary: "旧格式仍可解析",
		evidence: ["a.ts:1"],
		requests: [{ kind: "human", text: "确认发布" }],
	});
});

test("13. 旧 JSON 信封缺 evidence 与 requests 时缺省按 [] 收", () => {
	const output = JSON.stringify({
		agent_team_report: {
			type: "execution",
			taskId: "task-min",
			status: "SUBMITTED",
			summary: "省略可选数组",
		},
	});
	assert.deepEqual(parseReportEnvelope(output, "execution", "task-min"), {
		type: "execution",
		taskId: "task-min",
		status: "SUBMITTED",
		summary: "省略可选数组",
		evidence: [],
		requests: [],
	});
});

test("14. expert 块：无 status，填入 expertRoundId", () => {
	const output = [
		"<report>",
		"summary: 排查完毕，根因在超时配置",
		"evidence: runtime.ts:420",
		"request: dependency | 需要先升级上游超时",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(output, "expert", "exp-1"), {
		type: "expert",
		expertRoundId: "exp-1",
		summary: "排查完毕，根因在超时配置",
		evidence: ["runtime.ts:420"],
		requests: [{ kind: "dependency", text: "需要先升级上游超时" }],
	});
});

test("15. 回归：旧 JSON 的 summary 含 <report>...</report>，以及前文示例块 + 末尾旧 JSON", () => {
	const inSummary = JSON.stringify({
		agent_team_report: {
			type: "execution",
			taskId: "t1",
			status: "SUBMITTED",
			summary: "支持 <report>...</report> 与旧 JSON",
			evidence: [],
			requests: [],
		},
	});
	assert.deepEqual(parseReportEnvelope(inSummary, "execution", "t1"), {
		type: "execution",
		taskId: "t1",
		status: "SUBMITTED",
		summary: "支持 <report>...</report> 与旧 JSON",
		evidence: [],
		requests: [],
	});

	const sampleThenJson = [
		"示例如下：",
		"<report>",
		"status: SUBMITTED",
		"summary: 示例",
		"</report>",
		"本轮仍按旧格式交活：",
		inSummary,
	].join("\n");
	assert.equal(parseReportEnvelope(sampleThenJson, "execution", "t1").summary, "支持 <report>...</report> 与旧 JSON");
});

test("16. 回归：返工正文含 </report> 与 </fix> 不误截断、不判废", () => {
	const output = [
		"<report>",
		"summary: docs 需返工",
		"verdict: docs FIX_REQUIRED",
		"<fix docs>",
		"请确认解析遇到 </report> 行时不提前截断。",
		"遇到行内 </fix> 也要继续收集。",
		"甚至单独提到：",
		"</report>",
		"</fix>",
		"这一行后续修改意见不能丢。",
		"</fix>",
		"</report>",
	].join("\n");
	const parsed = parseReportEnvelope(output, "review", "rev-fix");
	assert.equal(parsed.type, "review");
	assert.equal(parsed.decisions.length, 1);
	assert.equal(parsed.decisions[0]?.verdict, "FIX_REQUIRED");
	assert.match(parsed.decisions[0]?.fix_prompt ?? "", /遇到 <\/report> 行时不提前截断/u);
	assert.match(parsed.decisions[0]?.fix_prompt ?? "", /这一行后续修改意见不能丢/u);
});

test("17. 回归：完整代码围栏包住的 <report> 接受；无开围栏的孤立 ``` 与真正尾随正文仍判缺失", () => {
	const fenced = [
		"```",
		"<report>",
		"status: SUBMITTED",
		"summary: 代码围栏包住的汇报",
		"</report>",
		"```",
	].join("\n");
	assert.equal(parseReportEnvelope(fenced, "execution", "t-fence").summary, "代码围栏包住的汇报");

	const fencedWithLang = [
		"```xml",
		"<report>",
		"status: SUBMITTED",
		"summary: 带语言标记的围栏汇报",
		"</report>",
		"```",
	].join("\n");
	assert.equal(parseReportEnvelope(fencedWithLang, "execution", "t-fence").summary, "带语言标记的围栏汇报");

	const strayClosingFence = [
		"<report>",
		"status: SUBMITTED",
		"summary: 无开围栏",
		"</report>",
		"```",
	].join("\n");
	assert.throws(
		() => parseReportEnvelope(strayClosingFence, "execution", "t-fence"),
		(error: ReportEnvelopeError) => error.code === "REPORT_ENVELOPE_MISSING",
	);

	const fencedWithTrailing = [
		"```",
		"<report>",
		"status: SUBMITTED",
		"summary: 围栏后还有正文",
		"</report>",
		"```",
		"尾随废话",
	].join("\n");
	assert.throws(
		() => parseReportEnvelope(fencedWithTrailing, "execution", "t-fence"),
		(error: ReportEnvelopeError) => error.code === "REPORT_ENVELOPE_MISSING",
	);
});

test("18. 回归：request 两端分别加引号可解析；超过 10 条后第 11 条写坏不作废", () => {
	const quoted = [
		"<report>",
		"status: SUBMITTED",
		"summary: 引号拆分测试",
		'request: "question" | "需要确认范围"',
		"request: `scope` | `是否含脚本`",
		"</report>",
	].join("\n");
	assert.deepEqual(parseReportEnvelope(quoted, "execution", "t-q").requests, [
		{ kind: "question", text: "需要确认范围" },
		{ kind: "scope", text: "是否含脚本" },
	]);

	const lines = ["<report>", "status: SUBMITTED", "summary: 10 条满后忽略第 11 条"];
	for (let i = 1; i <= 10; i++) lines.push(`request: question | 问题 ${i}`);
	lines.push("request: badkind | 第 11 条故意写坏");
	lines.push("request: 缺分隔符");
	lines.push("</report>");
	const parsed = parseReportEnvelope(lines.join("\n"), "execution", "t-over");
	assert.equal(parsed.requests.length, 10);
	assert.equal(parsed.requests[9]?.text, "问题 10");
});
