import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmAgentTeam } from "./agent-team-confirm.ts";
import { PiCompatibilityAdapter } from "./compat.ts";
import { AgentTeamParams } from "./schema.ts";
import { WebDashboard, type DashboardLeaderState } from "./web-dashboard.ts";
import {
	STATE_ENTRY_TYPE,
	TeamRuntime,
	type DashboardOpenResult,
	type MemberConfig,
	type RuntimeContext,
	type TeamState,
	type ToolParams,
	readAutoApproveDefault,
	writeAutoApproveDefault,
} from "./runtime.ts";

function runtimeContext(pi: ExtensionAPI, ctx: ExtensionContext): RuntimeContext {
	const sessionManager = ctx.sessionManager as unknown as Record<string, unknown>;
	return {
		cwd: ctx.cwd,
		mode: ctx.mode,
		model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
		thinking: ctx.thinkingLevel as MemberConfig["thinking"] | undefined,
		trusted: ctx.isProjectTrusted(),
		hasUI: ctx.hasUI,
		parentPersisted: Boolean(ctx.sessionManager.getSessionFile()),
		capabilities: {
			appendEntry: typeof (pi as unknown as Record<string, unknown>).appendEntry === "function",
			getBranch: typeof sessionManager.getBranch === "function",
		},
		confirm: (title, message, options) => confirmAgentTeam(ctx.mode, ctx.ui, title, message, options),
		appendSnapshot: (snapshot: TeamState) => pi.appendEntry(STATE_ENTRY_TYPE, structuredClone(snapshot)),
		// Detached member completions report themselves back into the main Pi's
		// session: a custom message that participates in LLM context, delivered as
		// followUp (never steers an in-flight tool chain) with triggerTurn (starts
		// a new main-agent turn when idle). The Dashboard is not involved in this
		// path, so the main agent never depends on the viewer to learn a result.
		sendParentMessage: (message, options) => pi.sendMessage(message, options),
		isIdle: () => ctx.isIdle(),
		// Model catalogue for the Dashboard switcher: the parent's registry snapshot
		// (public ExtensionContext.modelRegistry.getAvailable).
		listModels: () =>
			ctx.modelRegistry.getAvailable().map((model) => ({
				provider: model.provider,
				id: model.id,
				name: model.name,
				contextWindow: model.contextWindow,
			})),
	};
}

function errorText(error: unknown): string {
	if (error && typeof error === "object" && "report" in error) {
		const report = (error as { report?: { code?: string; message?: string } }).report;
		if (report) return `${report.code ?? "COMPATIBILITY_ERROR"}: ${report.message ?? String(error)}`;
	}
	return error instanceof Error ? error.message : String(error);
}

// 复用主 Pi 生命周期，只向网页发状态和有界工具名；不会访问消息/提示/参数/结果。
export function observeLeaderStatus(
	pi: Pick<ExtensionAPI, "on">,
	publish: (state: DashboardLeaderState) => void,
	onSettled?: (ctx: ExtensionContext) => void,
): () => DashboardLeaderState {
	let state: DashboardLeaderState = { status: "UNKNOWN", tools: [] };
	const activeTools = new Map<string, string>();
	const formatModel = (model: { provider?: unknown; id?: unknown } | undefined): string | undefined => {
		if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
		const provider = model.provider.trim();
		const id = model.id.trim();
		return provider && id ? `${provider}/${id}` : undefined;
	};
	const formatThinking = (level: unknown): string | undefined => {
		if (typeof level !== "string") return undefined;
		const trimmed = level.trim();
		return trimmed || undefined;
	};
	const snapshot = (): DashboardLeaderState => ({
		status: state.status,
		tools: [...state.tools],
		...(state.model ? { model: state.model } : {}),
		...(state.thinking ? { thinking: state.thinking } : {}),
	});
	const update = (
		status: DashboardLeaderState["status"],
		meta?: { model?: string; thinking?: string; resetMeta?: boolean },
	) => {
		const model = meta?.resetMeta ? undefined : meta && "model" in meta ? meta.model : state.model;
		const thinking = meta?.resetMeta ? undefined : meta && "thinking" in meta ? meta.thinking : state.thinking;
		state = {
			status,
			tools: status === "TOOL" ? [...new Set(activeTools.values())].slice(0, 3) : [],
			...(model ? { model } : {}),
			...(thinking ? { thinking } : {}),
		};
		publish(snapshot());
	};
	const syncFromContext = (
		status: DashboardLeaderState["status"],
		ctx?: { model?: { provider?: unknown; id?: unknown }; thinkingLevel?: unknown },
	) => {
		const meta: { model?: string; thinking?: string } = {};
		if (ctx && "model" in ctx) meta.model = formatModel(ctx.model);
		if (ctx && "thinkingLevel" in ctx) meta.thinking = formatThinking(ctx.thinkingLevel);
		update(status, meta);
	};
	pi.on("session_start", (_event, ctx) => {
		activeTools.clear();
		syncFromContext(ctx.isIdle() ? "IDLE" : "RUNNING", ctx);
	});
	pi.on("agent_start", (_event, ctx) => {
		activeTools.clear();
		syncFromContext("RUNNING", ctx);
	});
	pi.on("tool_execution_start", (event) => {
		activeTools.set(event.toolCallId, event.toolName.slice(0, 64));
		update("TOOL");
	});
	pi.on("tool_execution_end", (event) => {
		if (!activeTools.delete(event.toolCallId)) return;
		update(activeTools.size ? "TOOL" : "RUNNING");
	});
	// agent_end 后仍可能压缩、重试或继续；真正停止以 agent_settled 为准。
	pi.on("agent_settled", (_event, ctx) => {
		activeTools.clear();
		syncFromContext("IDLE", ctx);
		onSettled?.(ctx);
	});
	pi.on("model_select", (event, ctx) => {
		const model = formatModel(event?.model ?? ctx?.model);
		const thinking = ctx && "thinkingLevel" in ctx ? formatThinking(ctx.thinkingLevel) : state.thinking;
		update(state.status, { model, thinking });
	});
	pi.on("thinking_level_select", (event, ctx) => {
		const thinking = formatThinking(event?.level ?? ctx?.thinkingLevel);
		const model = ctx && "model" in ctx ? formatModel(ctx.model) : state.model;
		update(state.status, { model, thinking });
	});
	pi.on("session_shutdown", () => {
		activeTools.clear();
		update("UNKNOWN", { resetMeta: true });
	});
	return snapshot;
}

/**
 * Leader 会话的按需工具面：agent_team 以 deferred 注册，注册本身不会声明它；
 * 新会话只激活内置 tool_search，由模型检索后声明，或用 /team activate 手动声明。
 * 这两个名字同时出现在补全、命令与注册处，写成常量避免第二份拼写。
 */
export const AGENT_TEAM_TOOL_NAME = "agent_team";
export const TOOL_SEARCH_TOOL_NAME = "tool_search";

/**
 * 只向当前会话追加工具名。Pi 会静默忽略未注册/隐藏的工具名，所以写完后重新读一次
 * 真实 active 集合作为返回值；调用方据此判断请求的工具是否真的生效。
 * 成员 child 在默认导出开头早退，永远不会执行到这里，也就不背 tool_search 的开销。
 */
export function activateTools(
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
	names: readonly string[],
): string[] {
	const active = pi.getActiveTools();
	const missing = names.filter((name) => !active.includes(name));
	if (missing.length === 0) return pi.getActiveTools();
	pi.setActiveTools([...active, ...missing]);
	return pi.getActiveTools();
}

/** `/tree` 有未收尾工作时的固定提示；测试与命令共用同一文案。 */
export const BRANCH_SWITCH_BLOCKED =
	"Branch switch blocked: the Agent Team still has running members or pending reports. Wait for them, or stop the team, before using /tree.";

/** 有未收尾工作时明确阻止 /tree，避免跨分支复用 child、串结果或把迟到回报带进新分支。 */
export function registerBranchSwitchGuard(
	pi: Pick<ExtensionAPI, "on">,
	runtime: Pick<TeamRuntime, "hasUnfinishedWork">,
): void {
	pi.on("session_before_tree", (_event, ctx) => {
		if (!runtime.hasUnfinishedWork()) return;
		ctx.ui.notify(BRANCH_SWITCH_BLOCKED, "warning");
		return { cancel: true };
	});
}

/**
 * 提示词分节表：五处提示词各自只有一处归属，生命周期与缓存前缀资格写在这里。
 * 测试据此锁住「能进缓存前缀的稳定段不得含易变 token」，避免提示词表面再次膨胀。
 * owner 用 <file>:<symbol>，测试会打开文件确认符号确实存在。
 */
export interface PromptSection {
	/** 稳定标识，测试与报告都引用它。 */
	id: "tool-description" | "tool-guidelines" | "member-identity" | "dispatch-prompt" | "report-envelope";
	/** 唯一生成处。 */
	owner: string;
	/** global：扩展常量；client-start：每个成员 child 启动写一次；dispatch：每次派发整块重建；attempt：每个 attempt 的轮次 id。 */
	lifecycle: "global" | "client-start" | "dispatch" | "attempt";
	/** true = 同一成员跨 attempt 完全不变，可进缓存前缀；false = 每次派发都变。 */
	cachePrefix: boolean;
	/** 谁消费这一段，以及它为什么存在。 */
	consumer: string;
}

export const PROMPT_SECTION_TABLE: readonly PromptSection[] = [
	{
		id: "tool-description",
		owner: "index.ts:AGENT_TEAM_DESCRIPTION",
		lifecycle: "global",
		cachePrefix: true,
		consumer: "主 Pi 通过 tool_search 声明 agent_team 后看到的工具描述（deferred，注册时不注入）",
	},
	{
		id: "tool-guidelines",
		owner: "index.ts:AGENT_TEAM_GUIDELINES",
		lifecycle: "global",
		cachePrefix: true,
		consumer: "主 Pi 的 promptGuidelines：按需加载后只给 skill 名与操作入口，不写安装绝对路径",
	},
	{
		id: "member-identity",
		owner: "compat.ts:MEMBER_IDENTITY_RULE",
		lifecycle: "client-start",
		cachePrefix: true,
		consumer: "成员 child 的系统提示词，每个 client 启动写一次",
	},
	{
		id: "dispatch-prompt",
		owner: "runtime.ts:preflightExecutionDispatch",
		lifecycle: "dispatch",
		cachePrefix: false,
		consumer: "四条派发构造器：preflightExecutionDispatch / reviewDispatchTask / expertDispatchTask / consultDispatchTask",
	},
	{
		id: "report-envelope",
		owner: "runtime.ts:envelopeContract",
		lifecycle: "attempt",
		cachePrefix: false,
		consumer: "成员回报外壳，每次尝试都带真实轮次 id",
	},
];

/**
 * 稳定段：跨会话不变，可进缓存前缀。只写 schema 表达不了、且运行时确实强制的语义；
 * UI 细节（面板、协作图、动画、浏览器关闭）不属于工具契约，不进提示词。
 */
export const AGENT_TEAM_DESCRIPTION =
	"Plan and run agent teams. Amendments need expectedRevision; with set-auto off, new plans and wider authorization need USER_GATE. The runtime never selects or dispatches work. Any member may own tasks; kind limits neither tools nor task assignment. Leader verify gives a submitted task its verdict; reviewerId is optional. Close after human acceptance. Members share one channel via team_chat, never agent_team; the Leader posts and reads actively — progress, findings, not only blockers. Experts are read-only; consult blocks all but read-only tools. status is compact; wait returns full output.";

/** 工具列表里的一行摘要，不与 description 重复同一句话。 */
export const AGENT_TEAM_PROMPT_SNIPPET =
	"Plan, dispatch and review work with a persistent agent team.";

/**
 * 普通任务只见手册入口：技能随插件包安装并按名字发现，不再把本机绝对路径写进提示词，
 * 否则换机器/换安装位置都会让稳定段漂移。
 */
export const AGENT_TEAM_GUIDELINES: readonly string[] = [
	"**Agent Team.** When using agent_team, read the pi-agent-team skill; it carries the plan → run → review → close loop.",
];

/** `/team` 的唯一子命令表：解析、补全与帮助文案都从这里生成。 */
export const TEAM_SUBCOMMANDS = ["status", "open", "stop", "auto", "close", "doctor", "activate"] as const;
export type TeamSubcommand = (typeof TEAM_SUBCOMMANDS)[number];

const TEAM_SUBCOMMAND_HELP: Record<TeamSubcommand, string> = {
	status: "Show team members and child session UUIDs (default)",
	open: "Open or refocus the Dashboard without touching any run",
	stop: "Soft-stop one member or the whole team",
	auto: "Toggle the persisted automatic plan authorization",
	close: "Close the team after human acceptance",
	doctor: "Verify Pi RPC and child-session recovery without a model",
	activate: "Declare agent_team in this session",
};

export interface TeamCommandCompletion {
	value: string;
	label: string;
	description?: string;
}

/**
 * 唯一解析入口：第一个词是已知子命令才当子命令，否则整串按 status 参数处理。
 * 因此 `/team` 与旧 `/team-status default reviewer` 走同一条路径，不会出现两套解析。
 */
export function parseTeamCommand(args: string): { subcommand: TeamSubcommand; args: string[] } {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const head = words[0];
	if (head && (TEAM_SUBCOMMANDS as readonly string[]).includes(head)) {
		return { subcommand: head as TeamSubcommand, args: words.slice(1) };
	}
	return { subcommand: "status", args: words };
}

/** 动态补全的数据源；由 registerTeamCommands 用 runtime.getState() 闭环，测试可注入 stub。 */
export interface TeamCompletionSource {
	teamIds(): string[];
	memberIds(team: string): string[];
}

const NO_TEAMS: TeamCompletionSource = { teamIds: () => [], memberIds: () => [] };

function subcommandCompletions(token: string): TeamCommandCompletion[] {
	return TEAM_SUBCOMMANDS.filter((name) => name.startsWith(token)).map((name) => ({
		value: `${name} `,
		label: name,
		description: TEAM_SUBCOMMAND_HELP[name],
	}));
}

/**
 * Tab 补全：第 1 参数补子命令；第 2/3 参数按实时团队名册动态补 teamId / memberId，
 * auto 补 on/off。prefix 是整段参数文本，因此按空格分段定位当前正在输入的位置。
 * 空名册不报错：第 2 参数回退为当前子命令本身。
 */
export function teamArgumentCompletions(
	prefix: string,
	source: TeamCompletionSource = NO_TEAMS,
): TeamCommandCompletion[] | null {
	const trimmed = prefix.trimStart();
	const words = trimmed.trimEnd() === "" ? [] : trimmed.trimEnd().split(/\s+/);
	const trailingSpace = /\s$/u.test(trimmed);

	// 第 1 参数：子命令。空输入与未完成的单词都留在这一层。
	if (words.length === 0) return subcommandCompletions("");
	if (words.length === 1 && !trailingSpace) {
		const items = subcommandCompletions(words[0]!);
		return items.length > 0 ? items : null;
	}

	const head = words[0]!;
	if (!(TEAM_SUBCOMMANDS as readonly string[]).includes(head)) return null;
	const subcommand = head as TeamSubcommand;
	// trailingSpace 表示上一个参数已输完，正在开新参数；否则正在补最后一个词。
	const argumentIndex = trailingSpace ? words.length + 1 : words.length;
	const token = trailingSpace ? "" : words[words.length - 1]!;

	if (argumentIndex === 2) {
		if (subcommand === "auto") {
			const items = [
				{ value: "auto on", label: "on", description: "Skip USER_GATE for new plans and widening amendments (persisted)" },
				{ value: "auto off", label: "off", description: "Require USER_GATE for new plans and widening amendments (persisted)" },
			].filter((item) => item.label.startsWith(token));
			return items.length > 0 ? items : null;
		}
		if (!["status", "open", "stop", "close"].includes(subcommand)) return null;
		const registered = source.teamIds();
		if (registered.length === 0) {
			const fallback = subcommandCompletions(subcommand);
			return fallback.length > 0 ? fallback : null;
		}
		const teams = ["default", ...registered.filter((id) => id !== "default").sort()];
		const needsMember = subcommand === "status" || subcommand === "stop";
		const items = teams.filter((id) => id.startsWith(token)).map((id) => ({
			value: `${subcommand} ${id}${needsMember ? " " : ""}`,
			label: id,
			description: registered.includes(id) ? `Team ${id}` : "Default team",
		}));
		return items.length > 0 ? items : null;
	}

	if (argumentIndex === 3) {
		if (subcommand !== "status" && subcommand !== "stop") return null;
		const team = words[1]!;
		const members = [...source.memberIds(team)].sort();
		const items = members.filter((id) => id.startsWith(token)).map((id) => ({
			value: `${subcommand} ${team} ${id} `,
			label: id,
			description: `Member ${team}/${id}`,
		}));
		return items.length > 0 ? items : null;
	}

	return null;
}

/** 用 runtime 的实时 TeamState 构造补全回调；每次补全都重新读，名册变化立即生效。 */
export function createTeamArgumentCompletions(
	runtime: Pick<TeamRuntime, "getState">,
): (prefix: string) => TeamCommandCompletion[] | null {
	const source: TeamCompletionSource = {
		teamIds: () => Object.keys(runtime.getState().teams),
		memberIds: (team) => Object.keys(runtime.getState().teams[team]?.members ?? {}),
	};
	return (prefix) => teamArgumentCompletions(prefix, source);
}

/** 子命令实现只依赖这四项只读/受控能力；测试可用最小 stub 覆盖全部分支。 */
export interface TeamCommandRuntime {
	execute(params: ToolParams, ctx: RuntimeContext): Promise<{ content: Array<{ text?: string }> }>;
	doctor(ctx: RuntimeContext): Promise<{ code: string; message: string }>;
	openDashboard(team: string, ctx: RuntimeContext): Promise<DashboardOpenResult>;
	/** 当前会话实际用于 USER_GATE 的自动授权值。 */
	autoApproveEnabled(): boolean;
}

/** 旧 /team-status 与 /team-doctor 只做参数适配，子命令实现只有这一份。 */
export async function runTeamSubcommand(
	pi: ExtensionAPI,
	runtime: TeamCommandRuntime,
	subcommand: TeamSubcommand,
	args: readonly string[],
	ctx: ExtensionContext,
): Promise<void> {
	const [first, second] = args;
	const team = first ?? "default";
	try {
		switch (subcommand) {
			case "status": {
				const result = await runtime.execute(
					{ action: "status", team, member: second ? { id: second } : undefined },
					runtimeContext(pi, ctx),
				);
				ctx.ui.notify(result.content[0]?.text ?? "No team state.", "info");
				return;
			}
			case "open": {
				const result = await runtime.openDashboard(team, runtimeContext(pi, ctx));
				if (result.opened) {
					const count = `${result.members} member${result.members === 1 ? "" : "s"}`;
					ctx.ui.notify(`Dashboard ready for team ${team} (${count}).`, "info");
				} else {
					ctx.ui.notify(result.warning ?? "Dashboard unavailable.", "warning");
				}
				return;
			}
			case "stop": {
				const result = await runtime.execute(
					{ action: "stop", team, member: second ? { id: second } : undefined },
					runtimeContext(pi, ctx),
				);
				ctx.ui.notify(result.content[0]?.text ?? "No active run to stop.", "info");
				return;
			}
			case "auto": {
				const choice = first?.toLowerCase();
				if (!choice) {
					// 查当前会话真实用于 USER_GATE 的值，不重读磁盘默认值。
					const enabled = runtime.autoApproveEnabled();
					ctx.ui.notify(`Automatic plan authorization is ${enabled ? "ON" : "OFF"}; use /team auto on|off.`, "info");
					return;
				}
				if (choice !== "on" && choice !== "off") throw new Error("Usage: /team auto on|off");
				const result = await runtime.execute({ action: "set-auto", auto: choice === "on" }, runtimeContext(pi, ctx));
				ctx.ui.notify(result.content[0]?.text ?? `Automatic plan authorization ${choice.toUpperCase()}.`, "info");
				return;
			}
			case "close": {
				const result = await runtime.execute({ action: "close", team }, runtimeContext(pi, ctx));
				ctx.ui.notify(result.content[0]?.text ?? `Team ${team} closed.`, "info");
				return;
			}
			case "doctor": {
				const report = await runtime.doctor(runtimeContext(pi, ctx));
				ctx.ui.notify(`${report.code}: ${report.message}`, "info");
				return;
			}
			case "activate": {
				const active = activateTools(pi, [TOOL_SEARCH_TOOL_NAME, AGENT_TEAM_TOOL_NAME]);
				if (!active.includes(AGENT_TEAM_TOOL_NAME)) {
					ctx.ui.notify("agent_team is not available in this Pi build (the active tool set did not accept it).", "warning");
				} else if (!active.includes(TOOL_SEARCH_TOOL_NAME)) {
					ctx.ui.notify(
						"agent_team is declared, but tool_search is unavailable in this Pi build; later sessions cannot discover it automatically.",
						"warning",
					);
				} else {
					ctx.ui.notify("agent_team and tool_search are declared in this session.", "info");
				}
				return;
			}
		}
	} catch (error) {
		ctx.ui.notify(errorText(error), "error");
	}
}

function registerTeamCommands(pi: ExtensionAPI, runtime: TeamRuntime): void {
	pi.registerCommand("team", {
		description: "Agent Team: status | open | stop | auto | close | doctor | activate",
		getArgumentCompletions: createTeamArgumentCompletions(runtime),
		handler: async (args, ctx) => {
			const parsed = parseTeamCommand(args);
			await runTeamSubcommand(pi, runtime, parsed.subcommand, parsed.args, ctx);
		},
	});
	// 向后兼容：两个旧命令只把参数形状喂给同一实现，不再各自维护一份逻辑。
	pi.registerCommand("team-status", {
		description: "Show persistent Agent Team members and child session UUIDs",
		handler: async (args, ctx) => {
			await runTeamSubcommand(pi, runtime, "status", args.trim().split(/\s+/).filter(Boolean), ctx);
		},
	});
	pi.registerCommand("team-doctor", {
		description: "Verify Pi RPC and exact child-session recovery without calling a model",
		handler: async (_args, ctx) => {
			await runTeamSubcommand(pi, runtime, "doctor", [], ctx);
		},
	});
}

export default function agentOrchestrator(pi: ExtensionAPI) {
	// Code-level recursion guard: child team members do not register orchestration entry points.
	if (process.env.PI_AGENT_TEAM_MEMBER === "1") return;

	const compatibility = new PiCompatibilityAdapter();
	let dashboard: WebDashboard | undefined;
	let runtimeRef: TeamRuntime | undefined;
	const leaderState = observeLeaderStatus(
		pi,
		(state) => dashboard?.setLeaderState(state),
		(ctx) => runtimeRef?.flushParentCompletions(runtimeContext(pi, ctx)),
	);
	const runtime: TeamRuntime = new TeamRuntime(compatibility, undefined, undefined, (ctx) => {
		dashboard = new WebDashboard({
			openBrowser: async (url) => {
				if (process.platform !== "darwin") throw new Error("Automatic browser launch is currently supported on macOS.");
				const result = await pi.exec("/usr/bin/open", [url], { timeout: 10_000 });
				if (result.code !== 0) throw new Error("Default browser could not be opened.");
			},
			setMemberModel: async (team, id, model, thinking) => {
				try {
					const result = await runtime.setModelFromDashboard(team, id, model, thinking, ctx);
					return { ok: true, text: result.content[0]?.text };
				} catch (error) {
					return { ok: false, error: errorText(error) };
				}
			},
			// 网页停/续：只提交 team/id/action，真实目标由运行时解析并二次校验；
			// 成功且已落盘后运行时会向 Leader 发一条简短的「用户手动操作」通知。
			controlMember: async (team, id, action) => {
				try {
					const result =
						action === "stop"
							? await runtime.stopFromDashboard(team, id, ctx)
							: await runtime.resumeFromDashboard(team, id, ctx);
					return { ok: true, text: result.content[0]?.text };
				} catch (error) {
					return { ok: false, error: errorText(error) };
				}
			},
			// 每次序列化成员快照时都重算停/续能力，页面刷新/SSE 重连不会看到过期按钮状态。
			controlLookup: (team, id) => runtime.dashboardControlFor(team, id),
		});
		dashboard.setLeaderState(leaderState());
		return dashboard;
	}, undefined, readAutoApproveDefault(), writeAutoApproveDefault);
	runtimeRef = runtime;

	// /tree 切换分支：状态必须跟着所选分支重建，否则 status 仍在读上一个分支。
	// 同一会话里 Pi 可能已把该分支的旧 loadout 恢复成没有 tool_search，这里补检索入口；
	// 新分支带有效 TeamState 且没有 agent_team 激活记录时，再补一次声明。
	const restoreSelectedBranch = async (ctx: ExtensionContext) => {
		const { stops } = runtime.restoreFromBranch(ctx.sessionManager.getBranch());
		activateTools(pi, [TOOL_SEARCH_TOOL_NAME]);
		if (runtime.hasPersistedTeams()) activateTools(pi, [AGENT_TEAM_TOOL_NAME]);
		const reports = await stops;
		const failed = reports.filter((report) => !report.ok);
		if (failed.length > 0) {
			ctx.ui.notify(
				`Old branch clients failed to stop: ${failed
					.map((report) => `${report.key.replace("\u0000", "/")} (${report.error ?? "unknown error"})`)
					.join(", ")}. They are no longer reused.`,
				"warning",
			);
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		const context = runtimeContext(pi, ctx);
		await restoreSelectedBranch(ctx);
		try {
			await runtime.featureCheck(context);
		} catch {
			// Status and doctor expose the structured failure; startup never spawns a child or calls a model.
		}
	});

	registerBranchSwitchGuard(pi, runtime);
	pi.on("session_tree", async (_event, ctx) => {
		await restoreSelectedBranch(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		await runtime.shutdown(runtimeContext(pi, ctx));
		dashboard = undefined;
	});

	pi.registerTool({
		name: AGENT_TEAM_TOOL_NAME,
		label: "Agent Team",
		description: AGENT_TEAM_DESCRIPTION,
		promptSnippet: AGENT_TEAM_PROMPT_SNIPPET,
		promptGuidelines: [...AGENT_TEAM_GUIDELINES],
		parameters: AgentTeamParams,
		// 按需加载：注册不声明；由内置 tool_search 或 /team activate 加入 active tools。
		exposure: "deferred",
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			return runtime.execute(params as ToolParams, runtimeContext(pi, ctx), signal, onUpdate);
		},
	});

	registerTeamCommands(pi, runtime);
}
