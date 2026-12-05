---
name: pi-agent-team
description: Use when the main Pi needs persistent multi-agent execution for a complex, multi-round, or cleanly decomposable task. Register one confirmed plan, then manually advance any planned member's tasks, Leader or Reviewer verdicts, fix attempts, read-only experts, read-only consult of any planned member, final verification, and human acceptance through agent_team. reviewerId is optional; the Leader can verify directly. If agent_team is not in the declared tools, call tool_search or run /team activate first. Do not use for simple tasks or treat runtime/Dashboard as an automatic scheduler.
---

# Pi Agent Team

> **按需加载**：`agent_team` 以 deferred 暴露，新会话默认不在当前声明工具中。首次使用前先调 `tool_search` 搜 `agent_team`（或由用户执行 `/team activate`）把工具加载出来，再按 plan → run → review → close 推进。成员 child 不加载 `agent_team`，一律走共享聊天板的 `team_chat`。

主 Pi 是唯一 Leader 和业务决策者。runtime 只保存实时事实、传递 settled 结果并约束授权、依赖、成员忙闲与 owned-path 冲突；它不选专家、不创建任务、不自动派发下一节点。

## 渐进开卷

| 阶段 | 读取 |
| --- | --- |
| PLAN / USER_GATE | 本文 + `references/shared-plan-template.md` |
| DISPATCH / FIX | 本文“手动循环”与 TeamState compact status |
| AUDIT / VERIFY / EXPERT | 当前 TaskPacket、目标摘要/证据和对应汇报块字段 |
| 恢复 / 交付 | `status`；确有必要才 `status full:true`；按需 handoff/output |

不要要求成员读取无关共享文件或完整历史正文。

## 注册一次计划

调用 `agent_team plan` 一次提交：

- 完整固定 roster；每个成员有 `kind`、`id`、`role`、`instructions`。新成员省略模型时继承主 Pi；只在用户明确指定时填写真实可用目录中的精确 canonical `provider/model`，显式无效值会报错且绝不回退。amendment 中既有成员省略模型会保留其当前持久化选择；
- **成员数 1–32，功能不限**：`kind` 只描述分工，不再限制成员能用的工具、能领的 ExecutionTask 或 MCP；显式 `tools` 原样下发，省略 `tools` 表示不限制，新成员不会再因为不是 `coder` 被自动塞一份只读工具表；
- **每个成员的 `instructions` 必须是一份专门的专业角色书**，禁止一句话敷衍。写清五要素：职责与专长、边界（不碰什么/不决策什么）、行事风格、输出要求、与其他成员的协作关系；用用户的语言书写；
- **先复用、后新增**：名册只增不减。注册或修订前先判断已有成员的 `kind`、角色书与权限边界能否覆盖新工作——能覆盖就把新的 ExecutionTask 派给既有成员，不要新建。只有现有成员的专业方向、边界或独立性确实不匹配（例如需要另一个技术领域，或需要一份全新的独立评审来源）才新增成员：每次新增都多一个 session、一份角色书和一次 USER_GATE，且永远无法删减。
- `instructions` 经 `--append-system-prompt` 原样注入成员进程，是该成员唯一的人格来源；可选 `headPrompt` 用于长期人设/方法补充，成员可选 `tailPrompt` 用于长期收尾检查；修订已建会话成员的 instructions 会被旧历史压制，需换替补才干净生效（见 Settled JSON Contract 节末）；
- ExecutionTask 可选 `headPrompt`/`tailPrompt` 作为当前任务的一次性追加提示词。组装顺序为成员默认提示词、任务 headPrompt、当前 TaskPacket、成员 tailPrompt、任务 tailPrompt、Runtime 强制报告协议；用户提示词不能覆盖权限边界或最终 `<report>` 汇报块；
- `reviewerId` **可选**：省略时 Leader 是唯一终裁者，用 `verify` 直接判定；显式给出时必须指向名册中已存在的成员，`review` 轮次保持原语义（不再要求该成员 `kind` 必为 `reviewer`）；
- 计划载荷中面向用户的业务文本（role、instructions、objective、constraints、acceptance 等）一律用简体中文书写，便于用户审阅确认门；runtime 结构标签（Team/Roster/Tasks/depends/acceptance）保持英文不动。
- 每个 action 都有独立的严格参数形状：`run` 只传 `taskId`，`parallel` 只传 `taskIds`，`review` 传 `reviewRoundId` 与 `taskIds`，`verify` 传 `taskId`、`verdict` 与可选的 `fixPrompt`，`expert` 传 `expertRoundId`、`expertId`、`taskIds`、`objective`；不要使用一个包含所有可选字段的扁平 payload；
- ExecutionTask DAG：`id/memberId/dependsOn`；
- 具体 cwd 相对 `ownedPaths`，以及 objective、constraints、acceptance、relevantPaths、output contract；
- 全局 acceptance。

auto 关闭时，初次注册、新增成员或扩大 `tools/kind/model/reviewerId/ownedPaths` 授权面均须 USER_GATE；不扩大授权的同名册修订不重新弹门。拒绝/取消必须零 UUID、状态、文件、Dashboard、child 副作用。改变角色配置、ownership、acceptance 或新增成员时，用完整新计划加实时 `expectedRevision` 提交；过期 revision 不重试、不猜测。

用户已授权自动模式且开关关闭时，**先** `set-auto {auto:true}` **再发 `plan`**。开关持久化，新会话沿用；Leader 仍须显式派工。门已经弹出来之后才补 `set-auto`，那一次确认无法撤销，用户已经点过了。

所有新派工都必须先注册 plan；未规划 team 不接受 ad-hoc `run/parallel`。旧 TeamState 仅保留 `status`、`wait`、`stop`、`kill`、`set-model` 与恢复路径，不以 inline payload 扩大范围。

## 成员能力

成员保留技能发现，并由 `<agent-dir>/member-capabilities.json` 决定额外能力：MCP 全部 server（`mcp__*` 工具）与 `<agent-dir>/extensions/` 下按 `exclude` 过滤的本地插件（默认含生图、项目记忆注入与 prompt-prefix）。`list` 模式还可 include `npm:` 包，例如 `npm:@ff-labs/pi-fff`。

加载 `pi-fff` 后，成员的工具名是 `ffgrep`/`fffind` 而不是 `grep`/`find`，写 plan 时成员 `tools` 要用新名字；`fff-multi-grep` 需要 `PI_FFF_MULTIGREP=1`，默认不可用。npm 包扩展、项目扩展、TUI 渲染类、编排器自身与 `artifacts` 默认不进成员。

派工时可以点名这些工具（如用 `context7` 查库文档，配额不足时改用 `anysearch` 联网核实；用 `codex_image` 生图），但不要在角色书里复述工具参数；需要新增能力时先改配置，再把任务派给既有成员。

## 修订先商量

收到修改诉求不要立刻提交 amendment。顺序固定：

1. 与用户讨论变更集：改什么、为什么、影响哪些任务与 owned paths；
2. 双方达成一致后，询问是否输出修订计划；
3. 明确同意后才调用 `agent_team plan`。可先用 `validateOnly:true` 预检草稿（跑全部语义校验但不触发确认门、不消耗 revision、不落盘）；
4. 提交后确认门对 amendment 只显示增量 diff（新增/变更成员与任务、acceptance 增删、reviewer 变更高亮）。

禁止在同一回合内「听改动 → 直接提交」。讨论中确定不要的任务用 `cancel {taskIds}` 显式放弃（释放 owned-path 锁，PENDING/READY 传递依赖自动级联取消）；RUNNING 用 stop/kill，SUBMITTED/FIX_REQUIRED 先走完 review 循环。

## 手动循环

Leader 按实时 TeamState 显式推进：

```text
plan -> run/parallel READY task -> SUBMITTED
     -> review batch (有 reviewerId) 或 Leader verify -> VERIFIED | FIX_REQUIRED
     -> same task next attempt -> SUBMITTED -> review/verify ...
     -> optional read-only expert -> FINAL_VERIFY -> HUMAN_ACCEPT
```

- `run {taskId}`：启动一个 READY、FIX_REQUIRED 或显式恢复节点。
- `parallel {taskIds}`：一次派一整批可并行任务，其余排队；同批成员互异、依赖已 VERIFIED、owned paths 两两不冲突。
- `cancel {taskIds}`：放弃 PENDING/READY/BLOCKED/REPORT_INVALID 任务并释放其路径锁；依赖它的 PENDING/READY 任务级联取消。RUNNING 用 stop/kill，SUBMITTED/FIX_REQUIRED 先走 review 循环。
- `review {reviewRoundId, taskIds}`：只审 SUBMITTED；仅在计划给了 `reviewerId` 时可用（没有 reviewerId 会明确报错并提示用 `verify`）；该 Reviewer 是轮次内唯一写 verdict 的成员。
- `verify {taskId, verdict, fixPrompt?}`：Leader 直接对 **SUBMITTED** 任务给出 `VERIFIED`/`FIX_REQUIRED`，不创建 review 轮次、不派发成员、不占 run slot。`VERIFIED` 清空 `fixPrompt`/`lastIssue`、释放 owned paths 并解锁下游；`FIX_REQUIRED` 必填 `fixPrompt`，写入 `fixPrompt`/`lastIssue` 且保持路径锁，下一轮 `run` 作为同一任务新 attempt 执行。
- `expert {expertRoundId, expertId, taskIds, objective}`：仅预批准 debugger/product/optimizer；只读、不取 ownership、不写 verdict。optimizer 只接 VERIFIED。
- `consult {member, objective, expertRoundId?}`：向任意已规划、空闲成员提一个只读短问题；不绑任务、不改任何 ExecutionTask 状态，该回合在工具层只读（按 plan 下发的写工具在 `tool_call` 处被拦掉），回答是纯文本（见本节 consult 一段）。
- `steer {member, message}`：只对**正在运行**成员注入一次受控短消息（Pi 公开 steer RPC）；无公开 steer 能力的 client 显式拒绝，不伪造冻结 RPC。
- `pause {taskId}`：软中断（与 Esc/stop 同一 abort 语义），child/Session/Dashboard 全保留；成员 `INTERRUPTED`、任务 `BLOCKED` 且不重放。`resume` 由 Leader 显式重派**同一目标** attempt+1，且必须给出 `taskId`/`reviewRoundId`/`expertRoundId` 三者之一：执行任务走 `run` 全部 preflight（命中续跑签名时只发增量正文，见「同会话续跑」）；审查/专家只接 `BLOCKED` 的既有轮次，复用原 reviewer/expert 与原 targetTaskIds（专家还复用原 objective）并重新锁为 `AUDITING`。不新建轮次、不重放已接受的提示，非法状态拒绝。
- `answer-request {requestId, answer}` / `resolve-request {requestId}`：请求 `OPEN` → 答复后 `ANSWERED` → 发起成员下一次显式 dispatch 注入答案后消费为 `RESOLVED`（review/expert 换用新 roundId 也不影响），或显式关闭；已 `RESOLVED` 拒绝重复操作。旧快照丢失状态的请求一律回 `OPEN`。
- `close {team}`：HUMAN_ACCEPT 后整队收尾。成员走与 `kill` 相同的硬终止（child 会话中止、`STOPPED`、逐成员移出页面），名册与 Session UUID 保留，需要时仍可懒重建；任一本成员仍 `RUNNING` 时拒绝。若除本队外还有其他团队在跑，Dashboard 保持打开并说明原因；否则关闭 Dashboard，页面收到 shutdown 先自关，浏览器不允许时退回显示「已结束」。
- 团队聊天板（共享频道）：成员 child 内带 `team_chat`（post/read/members），Leader 用 `agent_team` 的 `post` / `read`（运行中成员的实时插话仍走 `steer`，一次性只读短问答走 `consult`）。**队友间自行协作，不让 Leader 传话**：信息、口径、接口或分歧由成员之间在板上 `@成员id` 直接对齐，Leader 只接最终结果（`<report>`），或在必须由 Leader 拍板、扩大授权或需请用户决定时介入（成员发 `@leader`）。全队共用一条 append-only 的 `channel`（`#seq` 单调，最多保留最近 240 帖，单帖 ≤ 2000 字符）；发帖里按 `@成员id` 唤醒，未知 id 只当普通文本，`@all` 只有 Leader 能用。被 `@` 到：正在跑（无论是执行任务还是聊天回合）用 `steer` 在安全点注入；`APPROVED/IDLE`、无人为暂停且并发未满时起一轮全工具聊天回合（6 模型回合 / 300 秒，每轮最多 5 帖；不产出信封、不改任务/ownership、不写 `output.md`、不进 `wait`；没发过帖时最后回复作 `kind:"answer"` 帖入板，越界写按该成员任务的 ownedPaths 记警告）；正忙（如启动中）或并发槽满时登记待补拉队列，槽位释放且对方空闲后自动补拉一轮聊天回合，被人为暂停/停止的不补拉（仍留待下次派发按 `channelCursor` 最多 12 条引用块补读）。`answer` 帖不起聊天回合，只在提问的成员仍在运行时用 `steer` 回传给它（空闲则等下次派发补读），一问一答不会互相点火。`status` 给聊天板计数与正在聊天的成员，并固定一行通道状态（`Channel: ready` / `not started yet` / `unavailable - …`）；失败只发通知，不自动重试。
- `@leader` 上行（只在必须由 Leader 裁决、扩大权限或需请用户决定时用）：任何成员发帖带 `@leader` 即登记一条 `OPEN` 的 `question` 请求（来源绑定当前操作），发一条看板连线，并给主会话一条带 `requestId` 与过 `guardNote` 正文的通知；Leader 可 `steer`、`post` 回板或 `answer-request`。`leader` 是保留名，计划不允许成员取这个名字（大小写不敏感）。v3 旧快照里的 `memberMessages` 会在恢复时迁成 `kind:"answer"` 的帖并删除旧字段。
- runtime 永不自动调用下一动作。Leader 解释 Reviewer/专家意见并决定下一显式调用；需要自己拍板时用 `verify`。

Review 轮次的派发正文除 `**Targets**`/`**Submissions**` 外还带 `**Acceptance**` 与（目标有约束时才出现的）`**Constraints**`，按 `taskId: 条目` 逐条列出每个目标的验收标准与约束。Reviewer 不需要回头要验收标准，也不需要为盲审在板上发帖要标准；这两个字段名同时也是看板任务浮层能解析的字段头。

`FIX_REQUIRED` 保留判定者（计划 Reviewer 或 Leader `verify`）的 `fixPrompt` 原文。再次 `run` 是同一 task 的新 attempt，不创建“修复任务”，也不 amendment；同会话的这次返工走精简续跑，只补 `fix_prompt` 与增量，不再重发任务书。ownership 从 RUNNING 保持到 VERIFIED/CANCELED；SUBMITTED、AUDITING、FIX_REQUIRED、BLOCKED、REPORT_INVALID 都不释放。

### consult：一句话只读短问答

一次调用只给成员与问题，`expertRoundId` 可选作轮次 id（不给就生成 `consult-N`），`taskIds`/`taskId`/`expertId` 一律拒绝：

```ts
agent_team({ action: "consult", member: { id: "reviewer" }, objective: "为什么 task-a 的缓存命中率低？" })
```

派发正文短到只剩一问一答：首行是 harness 回合头 `[readonly-turn] 本轮是只读的 Leader 咨询回合：…`，接着一行 `Consult <id>: <objective>`，最后要求用简洁纯文本直接回答。不发 `[TEAM SCOPE]` 授权地图、不发成员 `tailPrompt`、不发多字段块，也不要报告信封；有未读聊天板帖尾与 Leader 答复时照旧一次性注入。

回合头就是工具层只读锁：成员侧 `isReadOnlyTurn` 认出首行后，`read/grep/find/ls/ffgrep/fffind/glob` 放行，`bash/edit/write/team_chat` 与未知工具在 `tool_call` 处硬拦截——被咨询成员即使按 plan 拥有写工具也用不了（member-chat.ts:isReadOnlyTurn）。

轮次完成不看信封：非空纯文本（trim 后）直接作为 `round.summary` 并置 `COMPLETED`、`evidence=[]`；超过 2000 字符截断，完整回答仍在本次运行结果里，超大输出另落盘到 `outputPath`。空回复进 `REPORT_INVALID`（`REPORT_NO_ASSISTANT_TEXT`）。默认后台派发：工具回合立即结束，`details.results[0].status` 是 `RUNNING`，文本形如 `default/reviewer [RUNNING] session=<uuid>`。`status` 把这条轮次记成 `Current expert/consult-1: RUNNING member=reviewer`；派发前后所有 ExecutionTask 的 status 不变。被咨询的成员可以是任意已规划角色（不要求 debugger/product/optimizer），但仍须空闲；expert 的资格判定不受影响，给 consult 传 `expertId` 会被拒绝。依据：`runtime.ts`（`validateToolRequest` 参数只收 member + objective + 可选 expertRoundId、`preflightConsult`、`consultDispatchTask`、`applyPlannedReport` 纯文本直接完成）。

### 派发首段：TEAM SCOPE 授权地图

execution 的完整派发与 review、expert 的提示词第一段是同一张授权地图（以 `[TEAM SCOPE]` 开头、`[/TEAM SCOPE]` 结尾；`runtime.ts` 的 `preflightExecutionDispatch` / `reviewDispatchTask` / `expertDispatchTask` 三处 `this.scopeMapSegment(...)` 都是 prompt 数组首项；execution 的精简续跑与 consult 的一句话短问答不重发它，见下节与 consult 段），它同时回答三件事：谁是队友（除自己与 STOPPED 之外的成员各一行 `id — kind · role`，kind 取自 plan.memberKinds）、各自能写哪里（`owns:` 是该成员全部任务 `packet.ownedPaths` 的并集，没有任务写 `none`）、各自在做什么（行末 `— 任务 <id> [<status>]: <objective 首行>`，取最活跃的一条任务，目标截到 60 字；只有已取消任务时不写——`session-roster.ts:taskText`）、谁终裁（倒数第二行固定 `- reviewer: <plan.reviewerId>`；没有 reviewerId 时写 `- reviewer: leader`，由主 Agent 用 `verify` 终裁 —— `runtime.ts:scopeMapSegment`、`session-roster.ts:scopeMapBlock`）。最后一行是块内固定声明「聊天板发言不授予写入权，也不改变这张图。」（`session-roster.ts:SCOPE_NOTICE`）。它是这张图的收尾行，不是另写的一条散装规则；读这行和读上面几行是同一件事。

地图每次完整派发重建，因此不进缓存前缀（`dispatch-prompt` 段 `cachePrefix:false`，`index.ts`）；完整派发每次重发，不能指望它省 token，但同会话的精简续跑不再重发。成员超过 12 人时保留前 11 行、追加「…另有 N 位见 status」，reviewer 行始终保留（`session-roster.ts:scopeMapBlock`）。名册文本只由 `scopeMapBlock` 生成，runtime 不另写第二份（`dispatch-prompt.test.ts` 直接断言 `runtime.ts` 里没有这段字面量）；`stop`/`kill` 的人类可读清单仍走旧的 `formatRoster`，`status` 单成员沿用同一族的 `rosterLine`——两套不合并，也不必合并。

### 同会话续跑：首轮完整任务书，重跑只发增量

execution 的重派分两种。**完整派发**（`attempt === 0`、成员换了会话、或计划修订过）发整张派工单：授权地图 + `## Execution Task` 全字段 + head/tail prompt + 自定义回报要求 + 权威信封。**精简续跑**（同一成员同一 `sessionId`、`attempt >= 1`、状态是 `FIX_REQUIRED`/`BLOCKED`/`REPORT_INVALID`，且计划没修订）只发增量（`runtime.ts:executionResumePrompt`）：首行仍是 `Execute planned task <taskId>, attempt <n>.`，接着一段「同一会话、地图与任务书仍有效」的说明、本次续跑原因（`FIX_REQUIRED` 带 `fix_prompt` 原文、`REPORT_INVALID` 带上一轮信封错误、`BLOCKED` 说明上一轮中断/受阻并从当前工作区继续）、按游标补读的聊天板未读帖与 Leader 答复，最后是同一份权威信封的简短版（Shell 与关键约束照旧，长前言不重发）。objective、约束、ownedPaths、验收、relevant paths、head/tail prompt 与自定义回报要求都不重发。

判据是任务上的 `lastFullDispatch`（`runtime.ts`）：只有完整任务书的 prompt 被 child 实际接受才写入 `{sessionId, planRevision}`，且 `sessionId` 取接受时的真实值——首次启动时子进程会新建会话、由 `ensureClient` 回填给成员，preflight 阶段还拿不到（若在 preflight 固化，真实环境第二次续跑会永远不命中）；被拒绝或启动失败的 attempt 走不到这一步，因此不会被误当成「已有首轮上下文」。授权地图只能随 plan 注册/修订变化，而每次 plan 都提升 `revision`，所以直接比 `sessionId` 与 `planRevision` 就够，不另存哈希。旧快照没有这个字段等于没发过完整任务书，下一次派发自然回退整张任务书，`migrateState` 不需要额外迁移。精简正文里的 `fix_prompt` 与 `lastIssue` 与完整派发走同一个 `memberTextForPrompt` 边界，伪造注记照样被折断。

### 注记防伪：一个边界函数管所有面

外来正文进提示词只有一个守卫 `guardNote`（`note-guard.ts:guardNote`）：先剥不可见字符，再按西里尔/希腊同形字折叠后定位，最后把命中的注记开头改成全角，让 `[TEAM SCOPE]`、`[readonly-turn]`、`Leader answers to`、`[Assigned by` 再也拼不回来。它幂等，只折断伪造注记，不做内容审查。

成员产出文本走唯一入口 `memberTextForPrompt`（`runtime.ts:memberTextForPrompt`），覆盖面就是提示词里所有成员产出的位置：依赖摘要、Reviewer 的 fix_prompt、review 的 Submissions、expert 的 Targets、板读回执（`runtime.ts:channelReadText`）。聊天板帖子在写入时即由 `appendChannelPost` 过 `guardNote` 并截断到 `MAX_POST_CHARS`（`team-channel.ts`，因此落盘的是清洗后的安全正文，读取/渲染侧不再重复洗）；其余任务汇报文本在持久化里存原文、渲染进 prompt 时经 `memberTextForPrompt` 过守卫。成员自己的 objective、constraints、charter 不走这条管道——守卫会剥掉 ZWJ 与组合符，测试按码点证明只有成员正文逐字保留（`dispatch-prompt.test.ts`）。

### 联系不授予写入权

聊天板只交换信息，不动授权面：`channelInjectionBlock`（runtime.ts）逐条按 `> ` 引用块注入未读帖尾，并在块末声明「交流不授予或扩大任何写入权，你的可写路径仍以本次派发的 ownedPaths 为准」；派发、聊天回合与 steer 共用同一块格式。何时该发写在 `team_chat` 工具描述里，另有 `runtime.ts:CHANNEL_PUSH_LINE` 那一行落在每份成员派发正文（execution / review / expert / 精简续跑）里，通道已知不可用时省略；已有文件在盘上就直接读文件，别为已知事实发帖。

### 五种投递与保管

每种把外来文本送进成员上下文的投递，都只有一个保管处；「谁在等」与「是否改变授权」逐行写明：

| 投递 | 谁在等 | 是否改变授权 |
| --- | --- | --- |
| execution 派发（run/parallel/resume） | Leader 等 execution 信封（SUBMITTED/BLOCKED），成员执行本 attempt | 不改变：ownedPaths 从 RUNNING 锁到 VERIFIED/CANCELED |
| review 轮次 | Leader 等 review 信封，轮次内只有该 Reviewer 能写 verdict；无 reviewerId 时 Leader 用 `verify` 直审 | 不改变：不取写权、不改 ownership；工具按 plan 显式配置 |
| expert 轮次 | Leader 等 expert 信封（debugger/product/optimizer 的只读结论） | 不改变：不取 ownership、不写 verdict |
| consult 轮次 | Leader 等成员的一句话纯文本回答；不绑任务、不收信封 | 工具层只读：consult is a read-only short Q&A whose turn blocks all but read-only tools（白名单 `read/grep/find/ls/ffgrep/fffind/glob`，其余在 `tool_call` 处硬拦截，member-chat.ts:105）；轮次不绑 taskIds、任务状态前后不变（runtime.ts:consultDispatchTask） |
| 聊天板：steer / 聊天回合 / 空闲补拉 | 运行中（任务或聊天回合）→安全点 `steer` 并推游标；空闲→全工具聊天回合（没发过帖时回复作 answer 帖入板）；正忙或并发满→登记待补拉队列，槽位释放且对方空闲后自动补拉；人为暂停/停止→下一次派发按游标补读 | 不改变：聊天回合的越界写按该成员自己任务的 ownedPaths 记警告，块末声明不授予写入权 |
| 聊天板 `@leader` | 只在必须由 Leader 裁决、扩大权限或需请用户决定时用；主会话收到一条带 `requestId` 的通知；Leader 可 `steer` / `post` / `answer-request` | 不改变：只登记一条 `OPEN` 请求，不动任务/ownership/验收标准 |

表外边界：只读锁只留给 `consult`（白名单 `read/grep/find/ls/ffgrep/fffind/glob`，其余在 `tool_call` 处硬拦截，member-chat.ts）；回合类型由 `isReadOnlyTurn` 只看首个非空行判定，普通材料里引用 `[readonly-turn]` 不会把回合翻成只读。聊天回合上限 6 个模型回合 / 300 秒（channel-protocol.ts），可用全部工具，但没有任务契约与报告信封。

### 本轮删掉的提示词

删的都是重复或越界的内容，删完的落点都能在代码里核对：

| 删掉 | 理由 | 现在在哪 |
| --- | --- | --- |
| 成员身份块里的六句旧限制（Do not consult legacy team files / Follow only the current runtime dispatch / You may exchange short messages / When a dispatch is marked as a peer communication turn / Do not create or coordinate agents / legacy shared coordination files） | 这些约束要么由本次派发自己给出，要么由通信回合的提示自己给出；留在身份块只是每轮重复（清单与计数见 dispatch-prompt.test.ts:865） | 身份块只剩 persona 加一行规则（compat.ts:19，装配在 compat.ts:395） |
| 工具描述里的 UI 细节（dashboard、协作图、动画、节点相位、浏览器关闭 fallback / window.close、browser） | 描述属于可进缓存前缀的稳定段，UI 细节不是工具契约（index.ts:200）；违禁词逐个断言（dispatch-prompt.test.ts:854） | 描述与指引只留运行时强制的语义（index.ts:200、211） |
| 派发首段里重复的 legacy/身份句 | 同一句话在提示词里出现两次，只浪费预算（dispatch-prompt.test.ts:863 断言 runtime.ts 不再含这句） | execution 首句现在只有 `Execute planned task <id>, attempt <n>.`（完整派发 runtime.ts:2381，精简续跑 runtime.ts:2315）；legacy 边界只剩工具描述一句（index.ts:200）与身份块的 leader/agent_team 一句（compat.ts:19） |
| 全局 guidelines 中的分阶段操作细则 | 不组队时不加载手册 | `AGENT_TEAM_GUIDELINES` 只指向本手册；按当前阶段读取 |

分节表把这条锁死：五段提示词各自只有一处生成处，只有 tool-description、tool-guidelines、member-identity 可进缓存前缀（index.ts:158），dispatch-prompt 与 report-envelope 每轮重建（index.ts:181、188）；稳定段不得含易变 token（dispatch-prompt.test.ts:792），description 不超过 600 字符，guidelines 仅一条且只点名 `pi-agent-team` 技能、不写安装路径（`dispatch-prompt.test.ts`）。

## Settled JSON Contract

本节讲最终汇报，节名沿用旧称。现在的主格式是回复末尾一个 `<report>…</report>` 块，块内逐行键值；旧版单行 JSON 信封（`{"agent_team_report":{…}}`）仍然兼容：找不到 `<report>` 块时按旧 JSON 解析，其中 `evidence`、`requests` 缺省按 `[]` 收。`type` 与 `taskId`/`reviewRoundId`/`expertRoundId` 由 runtime 按本次派发填入，成员不写。

常规完成的轮次块上方不写任何正文，最后一个非空内容是 `</report>` 即算交活；只有 BLOCKED、做了值得 Leader 知道的假设或需要人工操作时，才在块上方写不超过 3 行短要点。不得用代码围栏。runtime 对必备字段、数量、长度严格校验，不解析正文猜状态。

Execution：

```text
<report>
status: SUBMITTED
summary: 一句结论
evidence: 小说/x/运行/ch010.draft.md:1
</report>
```

Review：

```text
<report>
summary: pipe 通过，docs 需返工
verdict: pipe VERIFIED
verdict: docs FIX_REQUIRED
<fix docs>
多行修改意见
</fix>
</report>
```

Expert：

```text
<report>
summary: 一句结论
evidence: 小说/x/运行/ch010.draft.md:1
</report>
```

逐行键值：`status` 只有执行任务写，取 `SUBMITTED` 或 `BLOCKED`；`summary` 必填，一句结论；`evidence:` 与 `request:` 选填且可写多行，`request:` 写成 `kind | 正文`，kind 取 `question`/`scope`/`dependency`/`human`；审查轮每个目标一行 `verdict: <taskId> VERIFIED|FIX_REQUIRED`，判 `FIX_REQUIRED` 的目标必须带同名的 `<fix taskId>…</fix>` 块（`<fix>` 与 `</fix>` 各自独占一行）。不认识的键行忽略；键名大小写不敏感，冒号接受 `:` 与 `：`，值两侧成对的引号或反引号会去掉。缺 `summary`（执行任务还缺 `status`，审查轮缺 `verdict`）进 `REPORT_INVALID` 并指明缺什么；`summary` 超过 2000 字截断收下，`evidence` 超过 40 条、`request` 超过 10 条只收前面几条。

consult 例外：一句话只读短问答不要信封，也不查 `summary` 字段——直接把简洁纯文本作为本轮最终文本，runtime 取它写 `round.summary`。expert 的三种只读专家仍用上面的 Expert 汇报块。

Execution 不能自报 VERIFIED。Leader 直审不走成员信封：`verify {taskId, verdict, fixPrompt?}` 直接写任务状态；`VERIFIED` 不带 `fixPrompt`，`FIX_REQUIRED` 必须带。成员 review 的返工正文写进 `<fix taskId>…</fix>` 块，落到内部结构里仍叫 `fix_prompt`。`summary` 只写一句判定式结论（做了什么），与块上方那几行要点互不复述。Envelope 缺失/损坏/越界进入 `REPORT_INVALID`，保留正文与锁，通知 Leader；不自然语言猜测、不自动重试。所有协作请求随 envelope 交 Leader；成员之间与成员对 Leader 的信息交换只有 runtime 代管的共享聊天板 `team_chat`（与 Leader 的 `post`/`read`），没有自由 RPC、文件信箱或任务协商。

上面的外壳由 runtime 在每次派发时追加在提示词最末尾，是权威文本（报纸上只会多一段“Authoritative report envelope”）。plan 里的 `outputContract` 只写额外约束（篇幅、不得粘贴全文等），不要重写或改写外壳，也不要给成员另一套字段形状。

Evidence 内容规范（写入每个 dispatch prompt 的硬约束）：`evidence` 行只写纯中文的路径/行号描述，必须用 `path:line` 冒号格式（如 `src/a.ts:42`，一律用正斜杠 `/`），禁止散文式「第 N 行」写法；禁止反斜杠、禁止贴 Swift 或其他代码片段、禁止照抄示例内容。汇报块必须落在回复最后：`<report>` 与 `</report>` 各自独占一行，`</report>` 之后不再有非空正文，正文后不留空行或注释；禁止代码围栏/```，禁止 Markdown 包裹（整块被一对完整围栏包住时虽然也收，但不要这么写）。flash 类小模型会复制示例代码或围栏，违反即 `REPORT_INVALID`。

成员会话按 sessionId 复用：修订 instructions 后旧历史仍主导输出，重发同样 prompt 大概率复现同一错误。标准恢复流程：连续 REPORT_INVALID（或明显被旧上下文污染）时 kill 舍弃该成员，amendment 新增替补（新 sessionId + 新指令）并把 reviewerId/任务派发切过去；旧成员保留名册闲置。不要反复重试同一成员。

## 状态与恢复

- 默认 `status`：成员/任务计数、当前对象、阻塞、pendingRequests。
- `/tree` 切换分支：runtime 重新从所选分支恢复 TeamState，后续 `status`/`wait` 只读该分支；新分支含有效 TeamState 时自动声明 `agent_team`，无 TeamState 的旧分支也会补回 `tool_search`，不自动派发、不唤醒成员。有运行中成员、未收尾的通信回合或未 flush 的报告时 `/tree` 会被明确阻止；允许切换时会停掉旧分支的空闲 child 并清空未消费的后台结果，旧分支的迟到回报与聊天回合按分支代际退役：不写新分支的成员状态/越界告警、不删同名控制记录、不落盘也不发通知。
- `status full:true`：仅需完整 roster/DAG/TaskPacket 时使用。
- `wait`：显式收集完整结果；后台 planned completion 已自动发送精简 delta，不轮询。
- `stop`：软中断，保留 Session/授权，不重放。
- `kill`：终止 child；活动 execution attempt 取消，授权与 Session UUID 保留。
- `set-model {member:{id,model,thinking?}}`：只允许空闲成员调用；`STARTING/RUNNING` 必须先 `stop`。模型与可选思考程度走同一后端；live child 切换后核对两字段，不一致保持旧持久配置，无 live child 则下次 run 生效。下一轮首个真实 assistant 回复的 `provider/model` 还必须完全匹配，否则本轮失败、停止不可信 child、绝不自动重放。Dashboard 除两个选择器加一个应用按钮（一次提交 model+thinking，同一限制）外，还提供每成员「停止／继续」：停止是软中断（目标 `BLOCKED`、child/Session 保留），继续只对「网页手动停过且仍 `BLOCKED`」的同一任务/轮次开新 attempt，服务端按真实 RunTarget 二次校验。停／续成功后 Leader 会收到一条标注「用户手动操作」的通知——收到后**不得**据此自动调度、重试或重复派发，由用户/Leader 显式推进后续节点。无输出时的阶段占位只显示阶段名与工具名（不含参数、结果、思考正文）。**协作图为默认视图**：`collaboration-graph.js`（唯一固定白名单、nonce 经典脚本）渲染主 Agent 与按团队稳定分层的成员，图内滚动，顶部可在「协作图 / 工作面板 / 群聊」之间切换。点击节点展开原详情，关闭或 Esc 恢复全图（窄屏为覆盖式详情）。主节点是全图唯一深色卡片，带成员/进行中/排队计数且独立消费主会话状态；成员卡左侧竖条按状态着色，显示真实状态和白名单当前动作，未知不冒充空闲。通信线只显示类型/状态：派发、引导、回报、聊天板帖子提及、成员上行 Leader 的提问、旧报告留言与请求应答。活动成员的归属线沿箭头方向缓慢涌动（纯 CSS），一次投递叠三波脉冲，表示运行时已接受/投递/提交，不证明对方已阅读，更不等于 VERIFIED；排队与失败静态显示且不涌动，近期成功关系淡出；图焦点只跟随已在详情面板中打开的成员，面板关闭时整图无焦点，运行状态不会抢占手选焦点，当前查看的成员被移出时直接关闭详情而不是跳到运行中的成员，聚焦只突出其收发关系。聊天回合用独立阶段，不覆盖任务/输出；帖子正文只在「群聊」视图展示、不进协作图；网页可停止聊天回合但不制造可继续工作目标。图不连调度，不显示正文/凭据；隐藏/断连/切回面板/减少动画清理动效，重连/刷新不重播历史，未开工耗时显示「尚未开始」。Dashboard 不提供自由聊天、自动唤醒、自动派工或自动熔断控件。
- 健康告警：`status` 可查看成员 `health=` 等级与原因。三层模型证据、最后事件/工具、用量与 Context 由 runtime 在成员最终化时一次性记录；连续工具错误、重复工具、auto-retry 的固定阈值只升告警等级并留言原因，**仅告警不干预**——不自动 steer/stop/kill、不自动派发，由 Leader 依据状态决定人工动作。

TeamState 是唯一结构化事实源。恢复时先 `status`，行动前由 runtime 再校验实时状态；中断、provider 错误、REPORT_INVALID 或原生压缩/会话失败都表现为既有状态，由 Leader显式选择重试、修复、换成员（需 amendment）或停问用户。`REPORT_INVALID` 一律按原任务重派核对（`run` 同一 taskId，新 attempt；同会话且计划未修订时走精简续跑，只重述上一轮的信封错误），不得从正文推断成功或跳过核对。

上游 provider 间歇故障（opencode-go 等上游的 `network_error` / HTTP 400 `invalid_encrypted_content`）不属于成员过错：串行重派同一任务逐个尝试，不并行轰炸、不擅自换模型、不换 provider 绕路；连续重派仍失败才停问用户。

成员固定 400 先查 maxTokens：`~/.pi/agent/models.json` 的 provider `modelOverrides` 里 maxTokens 超过上游限额（如 384000 > 131072）会固定 400；不要直接改 `models-store.json` 缓存（每 4 小时被上游刷新覆盖），持久修法是写 `models.json` 覆盖。

## 文件与上下文

默认文件只有 `leader/plan.md`、identity，以及超长 output 等按需产物。不创建或依赖旧 brief、roster、notes、事件日志、snapshot、mailbox 或任务板。

成员启动时启用 Pi 原生 auto-compaction。orchestrator 不设自定义阈值、不在 settled 后主动调用 compact、不写压缩交接文件。原生压缩或会话失败表现为 `ERROR/INTERRUPTED`，绝不自动重放；Leader按 TeamState 和成员输出决定是否轮换接续。

## 验收门

Reviewer 的 review 判定或 Leader 的 `verify VERIFIED` 都不等于用户验收。完成 Expert/Optimizer gate 后，Leader提交完成标准、证据、限制和手工入口，等待 `HUMAN_ACCEPT`。用户提出合约外变化时先 plan amendment / USER_GATE。用户验收后调一次 `close {team}`：成员会话结束、页面退场，收尾不是自动动作。
