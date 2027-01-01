# Agent Note: 不设轮数上限的 Goal 与 Ralph

Status: implemented

[English](2026-12-18-unbounded-goal-and-ralph-rounds.md) | 中文

## 问题

Goal Round 与 Ralph Round 各自带有数值上限：`dsh-goal` 默认 256 轮，调用方可以指定更低的 Goal 上限；`dsh-tool-ralph` 默认 256 轮并允许调用覆盖。这些上限会让长期工作只因运行了任意数量轮而停止，即使阻塞原因并不描述资源耗尽或外部条件。Ralph 还会把 Round 上限转换为工作流引擎的 agent 总数上限，混淆迭代次数与引擎防失控的计数。

agent loop（智能体循环）本身没有通用的最大轮次或步骤数。长期策略不应在没有 token、价格、时间或外部状态耗尽定义的情况下重新引入任意迭代上限。

## 决策

同会话 Goal 的 Round 数量不设上限。`dsh-goal` 不再有 `defaultMaxGoalRounds` 配置，`CreateGoalRequest` 与 `EditGoalRequest` 只携带目标，`dsh-tool-goal` 不再暴露 `max_goal_rounds` 参数。`dsh-goal-round-driver` 会在 agent 空闲且没有终止条件介入时继续 active 且已启用续行的 Goal，不再写 `round-limit` blocker，也不再根据已准入 Round 数改变 resume 权限。

`GoalSnapshot.maxGoalRounds` 保留为可选历史字段。新 Goal 不写入它；回放会在字段存在时接受它，以保留旧会话日志记录的历史，但它绝不会限制续行。Goal 投影状态版本随检查点语义变化而递增。

`ralph` 工具的 Round 数量不设上限。配置与 schema 不再暴露 `maxRounds`，固定工作流循环没有迭代退出条件。它只在 worker 报告 `complete` 或 `blocked`、普通子 agent 失败终止运行，或取消停止运行时返回。`budget-limited` 终态已删除。

Ralph 以 `WorkflowStartRequest.maxTotalAgents: null` 启动工作流。普通工作流继续默认使用 `maxTotalAgents: 1000` 作为模型编写脚本的防失控后备上限；拥有运行权的消费方可以为单次运行降低该值，或传入 `null` 把 agent 总数计量交给自身。

## 考虑过的替代方案

- **保留宽裕的 256 轮默认值，但把它公开为配置**——不予采纳，因为目标仍然健康且没有基于资源的耗尽信号时，该计数仍会停止工作。旧上限不约束 token、价格或耗时，因此既不提供成本控制，也不是有意义的进度评估。
- **同时移除工作流的 agent 总数默认值**——不予采纳，因为普通模型编写脚本仍需要防失控后备上限。只有固定 Ralph 消费方退出该计数，而它的迭代策略由部署方控制，并且仍受取消与进程限制约束。
- **从回放中删除历史 `GoalSnapshot.maxGoalRounds`**——不予采纳，因为已发布的会话日志包含该字段。严格回放必须保留已记录快照，而当前行为在续行决策中忽略该字段。
- **立即用 token 或挂钟预算取代 Round 计数**——不予采纳，因为这些预算需要明确的提供方计量、准入策略与阻塞语义。移除任意迭代上限并不要求先发明一套不完整的资源预算模型。

## 后果

- Goal 与 Ralph 工作不再仅因任意数量的 Round 已运行而结束。
- 已有带上限的会话日志可原样回放，恢复后的历史 Goal 可以继续超过其记录的上限。
- Ralph 不再因工作流引擎的 agent 总数默认值小于预期迭代数而失败；取消、进程限制与 worker 报告仍是有效控制。
- 普通脚本继续保留 1000 个 agent 的默认后备上限。
- token、价格、耗时、独立评估器认证与无进展检测仍是独立的延期策略。

## 测试

Goal 领域测试覆盖 create、edit、resume 与 view 不再有上限，回放接受历史上限，以及超过已记录上限继续运行。驱动器测试覆盖保存了 `maxGoalRounds: 2` 且已有两轮准入的 Goal 继续进入第三轮，并且不写 `round-limit` blocker。Ralph 与工作流引擎测试覆盖删除调用/配置字段、固定无限循环、`maxTotalAgents: null` 请求，以及内部调用方退出工作流默认值。无密钥快照覆盖已发布应用中的 Goal 工具、Goal 续行与 Ralph Round。
