---
name: pi-agent-team
description: Use when the main Pi needs persistent multi-agent execution for a complex, multi-round, or cleanly decomposable task. Register one confirmed plan, then either let the runtime drive READY batches on its own (drive {on:true}) or advance each member's tasks, verdicts, fixes, read-only experts and consult by hand through agent_team. reviewerId is optional; the Leader can verify directly and can decide a whole batch at once. If agent_team is not in the declared tools, call tool_search or run /team activate first.
---

# Pi Agent Team

> `agent_team` 以 deferred 暴露：首次使用先 `tool_search` 搜它（或 `/team activate`）把工具声明出来，再按 plan → run/drive → verify → close 推进。成员 child 不加载 `agent_team`，只用共享聊天板的 `team_chat`。

主 Pi 是唯一的 Leader 与决策者。runtime 只保存事实、传递 settled 结果并约束授权、依赖、成员忙闲与 owned-path 冲突；判定（VERIFIED/FIX_REQUIRED）永远由 Leader 或计划 Reviewer 给出。

| 阶段 | 读什么 |
| --- | --- |
| PLAN / USER_GATE | 本文 + `references/shared-plan-template.md` |
| DISPATCH / FIX | 「自动推进」「手动循环」两节 + `status` |
| AUDIT / VERIFY / EXPERT | 本次派发的任务书、证据摘要、汇报块字段 |
| 恢复 / 交付 | `status`；必要时 `status full:true` |

## 注册一次计划

`plan` 一次提交完整 roster、DAG 与全局 acceptance：

- 每个成员要 `id`、`kind`、`role`、`instructions`（一份专业角色书：职责、边界、风格、输出、协作）。名册只增不减，`kind` 只描述分工，不限制工具或任务。
- 模型：显式写 `provider/model` 就用它（不可用直接报错，绝不回退）；省略时缺省用 `cosmos/deepseek-flash【神秘】`（可用 `PI_AGENT_TEAM_MEMBER_MODEL` 覆盖），目录里没有才继承主 Pi。amendment 中既有成员省略模型保留原选择。
- `reviewerId` 可选：省略时 Leader 用 `verify` 终裁；给出时必须指向名册成员。
- 每个任务：`id/memberId/dependsOn/ownedPaths/objective/acceptance`，可选 `constraints/relevantPaths/headPrompt/tailPrompt/outputContract`。依赖未 VERIFIED 的任务不会被派发，ownedPaths 冲突的两个任务不同批。
- 面向用户的业务文本（role、instructions、objective、acceptance…）用简体中文；结构标签（Team/Roster/Tasks/depends/acceptance）保持英文。
- 所有派工都必须先注册计划；未规划的 team 不接受 ad-hoc `run/parallel`。旧 TeamState 只保留 `status/wait/stop/kill/set-model` 与恢复路径。

auto 关闭时，初次注册、新增成员或扩大 `tools/kind/model/reviewerId/ownedPaths` 授权面要过 USER_GATE；不扩大授权面的修订不重新弹门。用户已授权自动模式时，**先** `set-auto {auto:true}` **再**发 `plan`。

## 自动推进（drive）

`drive {on:true}` 把派发交给 runtime，判定仍归你：

- 每次落定后按依赖顺序自动派发可跑的批次（同批成员互异、路径不冲突、成员空闲且无人为暂停）。
- 任务只跑到 `SUBMITTED`，**不会自动判 VERIFIED**。每个待验波次给一条通知，里面直接给出可复制的批量验收调用。
- 出现 `FIX_REQUIRED`/`BLOCKED`/`REPORT_INVALID` 立即暂停：不重试、不跳过、不换成员，只推一条暂停通知。处理完（`resume`/`run`/`verify`）再 `drive {on:true}` 继续；任何显式 `run/parallel/resume/verify` 会自动清掉暂停标记。
- `drive {on:false}` 只停止后续派发，运行中的成员不被打断。
- 自动推进开着时，一项结果只报一次：本波明细与待验提醒合成同一条父会话消息，不再逐成员各发一条 delta。
- 开关随 TeamState 持久化；旧快照没有该字段等于关闭，手动循环行为完全不变。

批量验收：`verify {taskIds:["task-a","task-b"], verdict:"VERIFIED"}` 一次判定整批，整批校验后才会落盘，有一个不是 SUBMITTED 就整批拒绝。`FIX_REQUIRED` 需要 `fixPrompt`，同一段要求写给整批。

## 修订先商量

收到修改诉求不要立刻提交 amendment：① 与用户讨论变更集（改什么、影响哪些任务与路径）；② 双方一致后问是否输出修订计划；③ 明确同意才 `plan`（可先 `validateOnly:true` 预检）。确认门对 amendment 只显示增量 diff。禁止同一回合「听改动 → 直接提交」。不做的事用 `cancel {taskIds}` 显式放弃（释放路径锁并对 PENDING/READY 依赖级联取消）。

## 手动循环

`drive` 关着时，Leader 逐步显式推进：

```text
plan -> run/parallel READY task -> SUBMITTED
     -> review batch（有 reviewerId）或 Leader verify -> VERIFIED | FIX_REQUIRED
     -> 同一 task 下一 attempt -> SUBMITTED -> review/verify ...
     -> 可选只读 expert -> FINAL_VERIFY -> HUMAN_ACCEPT
```

- `run {taskId}`：派一个 READY / FIX_REQUIRED / 显式恢复的任务。`parallel {taskIds}`：一批互不冲突的可并行任务。
- `run` 同会话重跑（`FIX_REQUIRED`/`BLOCKED`/`REPORT_INVALID` 且计划未修订）只发增量：续跑原因 + 聊天板未读 + 简短信封，不重发授权地图与任务书。
- `review {reviewRoundId, taskIds}`：只审 SUBMITTED，且计划必须有 `reviewerId`；`verify {taskId|taskIds, verdict, fixPrompt?}`：Leader 直审，不建轮次、不派发成员。
- `cancel {taskIds}`：放弃未开工任务并释放路径锁；RUNNING 用 `stop`/`kill`。
- `pause {taskId}`：软中断（同 Esc），child/Session 保留，任务进 BLOCKED 且不重放；`resume` 必须给 `taskId`/`reviewRoundId`/`expertRoundId` 之一，开 attempt+1 或重跑被阻塞的轮次，不新建轮次。
- `expert {expertRoundId, expertId, taskIds, objective}`：只读专家（debugger/product/optimizer），不取 ownership、不写 verdict。
- `consult {member, objective}` + `steer {member, message}`：一句话只读问答 / 对运行中成员的受控短消息。
- `close {team}`：HUMAN_ACCEPT 后整队收尾；任一本成员 RUNNING 时拒绝。

## 队友沟通

全队一条 append-only 聊天板（`#seq` 单调，最近 240 帖，单帖 ≤2000 字符）。成员用 `team_chat post/read/members`，Leader 用 `post`/`read`。

- 队友之间直接对齐，Leader 只接最终结果。`@成员id` 唤醒，未知 id 只当正文，`@all` 只有 Leader 能用。
- 被 @ 到：正在跑 → `steer` 在安全点注入；空闲 → 起一轮全工具聊天回合（6 回合/300 秒，最多 5 帖，无信封、不改任务）；正忙或并发满 → 登记补拉队列，槽位释放后补一轮；人为暂停/停止 → 下次派发按游标补读。
- `@leader` 只在需要裁决、扩大权限或请用户决定时用：登记一条 `OPEN` 请求并给主会话一条带 `requestId` 的通知；`answer-request` 后答案随该成员下一次显式派发注入，`resolve-request` 直接关闭。
- 有序问答：同一发起者的请求按提出顺序答复，前面还有 OPEN 就先答前面那条，否则成员收到的答案顺序会与提问顺序不一致。
- 回礼不唤醒：纯致谢/回执（收到、谢谢、明白、👍）即使 @ 人也不起回合，帖子仍在板上等下次补读——避免「谢谢 → 不客气」互相点火。
- consult 是工具层只读：回合头 `[readonly-turn]` 之后写工具在 `tool_call` 处被硬拦截（consult is a read-only short Q&A whose turn blocks all but read-only tools）。交流不授予任何写入权，可写路径仍以本次派发的 ownedPaths 为准。

## Settled JSON Contract

回复末尾一个 `<report>…</report>` 块，逐行键值；旧的单行 JSON 信封仍兼容。常规完成时块上方不写正文；只有 BLOCKED、做了值得知道的假设或需要人工操作才写不超过 3 行要点。

```text
<report>
status: SUBMITTED
summary: 一句结论
evidence: src/a.ts:42
</report>
```

- execution 必须有 `status`（SUBMITTED/BLOCKED）与 `summary`；review 每个目标一行 `verdict: <taskId> VERIFIED|FIX_REQUIRED`，判 FIX_REQUIRED 的目标必须带同名 `<fix taskId>…</fix>` 块；expert 只要 `summary`。
- `evidence`/`request:` 选填可多行；`request:` 写成 `kind | 正文`（question/scope/dependency/human）。`type` 与轮次 id 由 runtime 填，成员不写。
- 字段缺失/越界进 `REPORT_INVALID`（保留正文与路径锁，通知 Leader），不猜、不自动重试。
- `evidence` 只写 `path:line` 形式的中文说明，反斜杠、代码片段、散文式「第 N 行」都算违规；块必须是最后内容，不要代码围栏。
- consult 不要信封：简洁纯文本直接作为本轮结论。

外壳由 runtime 追加在提示词最末尾，是权威文本；计划的 `outputContract` 只写额外要求，不要重写字段形状。

## 状态与恢复

- 默认 `status`：成员/任务计数、当前对象、阻塞、pendingRequests、聊天板计数；`status full:true` 才给完整 roster/DAG/TaskPacket。
- `wait` 显式取完整结果（后台完成已自动推精简 delta，不必轮询）；`stop` 软中断，`kill` 终止 child 并保留授权与 Session UUID。
- `set-model {member:{id,model,thinking?}}`：只对空闲成员生效，切换后核对两字段，不一致回滚并保持旧配置；下一轮首回复的 provider/model 必须完全匹配，否则本轮失败且不重放。
- 恢复：中断、provider 错误、REPORT_INVALID、原生压缩失败都表现为既有状态，由 Leader 显式选择重试/恢复/换成员/停问用户。`REPORT_INVALID` 按原任务重派核对（同会话走精简续跑，只重述信封错误）。
- 成员会话按 sessionId 复用；连续 REPORT_INVALID 或被旧上下文污染时 kill 并 amendment 新增替补，不要反复重试同一成员。
- 上游间歇故障（network_error、HTTP 400 invalid_encrypted_content）串行重派，不并行轰炸、不擅自换模型绕路；`/team doctor` 可在不调用模型的情况下核对 Pi RPC 与恢复。

## 验收门

Reviewer 的判定或 Leader 的 `verify VERIFIED` 都不等于用户验收。完成 expert/optimizer 门后，Leader 提交完成标准、证据、限制与手工入口，等 `HUMAN_ACCEPT`；用户提出合约外变化先走修订。用户验收后 `close {team}` 收尾一次：成员会话结束、页面退场。
