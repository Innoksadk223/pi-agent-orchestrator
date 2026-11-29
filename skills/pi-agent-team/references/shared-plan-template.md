# agent_team Plan Template

作为一次 `agent_team {action:"plan"}` USER_GATE 的紧凑输入清单使用。TeamState 为唯一权威事实源；`leader/plan.md` 仅作为恢复视图生成。

```json
{
  "action": "plan",
  "team": "<team-id>",
  "plan": {
    "members": [
      {
        "id": "coder",
        "kind": "coder",
        "role": "后端实现工程师",
        "instructions": "你是本团队的资深后端工程师，专精 TypeScript 与 Node 运行时。职责：只实现 TaskPacket 内 owned paths 的改动，动手前先读调用方。边界：不碰他人文件、不做架构决策。风格：代码优先、行文极简。需求模糊时返回 BLOCK 并附问题，不猜测。结尾按约定输出执行 JSON envelope。"
      }
    ],
    "tasks": [
      {
        "id": "implementation",
        "memberId": "coder",
        "objective": "<可观察结果>",
        "constraints": ["<范围或禁止事项>"],
        "dependsOn": [],
        "ownedPaths": ["src/concrete-path"],
        "acceptance": ["<二元判定条件>"],
        "relevantPaths": ["src/concrete-path/index.ts"]
      }
    ],
    "acceptance": ["FINAL_VERIFY 证据完整齐备", "用户执行 HUMAN_ACCEPT"]
  }
}
```

修订时重发完整计划并附上：

```json
{"expectedRevision": 1}
```

成员数最少 1 人。默认由 Leader 终裁：`agent_team {action:"verify", taskId, verdict:"VERIFIED|FIX_REQUIRED", fixPrompt?}`。确实需要独立评审时，先与用户确认，再在名册里加 reviewer 成员并给出 `reviewerId`，此时才可使用 `review` 轮次。`kind` 只描述分工，任何成员都可以领 ExecutionTask、使用 plan 里显式配置的工具。

调用前检查：

- ID 全局唯一；`reviewerId` 可选，一旦给出必须指向名册中已存在的成员；每个 ExecutionTask 的 owner 都是名册中已规划的成员（kind 不限）。
- DAG 依赖真实存在且无环。
- ownedPaths 是具体的 cwd 相对路径，绝不使用绝对路径、`..` 或 glob 通配符。
- 未排依赖的任务之间不得存在相同或父子包含关系的 owned-path 冲突。
- Roster、TaskPackets、ownership 与 acceptance 必须足够完整，后续轮次只需 ID 和增量即可推进。
- 可选的 debugger/product/optimizer 成员要么现在预先批准，要么日后通过 amendment 追加。
- 新增成员前先逐条回答：「已有成员的 kind、角色书与边界为什么盖不住这个任务？」答不上就复用既有成员——名册只增不减，每次新增都多一个 session、一份角色书和一次 USER_GATE。
- 不要放入完整全局正文、机密信息、成员聊天指令或历史输出。
- 每个成员的 `instructions` 都是一份专门的专业角色书（职责、边界、风格、输出要求），并用简体中文书写——绝不能是一句话敷衍。
