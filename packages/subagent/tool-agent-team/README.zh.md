---
description: "仅在智能体团队模式下为子智能体树安装的模型可见共享任务工具。"
kind: "package-reference"
---

# @mutantcat/dsh-tool-agent-team

[English](README.md) | 中文

## 概述

该运行时提供 `teamModeCapability` 标记。Session Controller 用它隐藏未挂载此插件的组合中的 Team 控件，并拒绝通过 Remote API 开启 Team。

当子智能体树的共享会话模式为 `team` 时，`dsh-tool-agent-team` 为 live 根智能体与后代智能体安装 `team_task_create`、`team_task_list`、`team_task_get` 和 `team_task_update`。它不接受配置，权限与持久化均委托给 `ctx.agentTeams`。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用本包
<a id="use-this-package"></a>

与 `dsh-agent-team`、`dsh-subagent`、tools、system prompt 和 Agent 服务一起挂载。Team 与 Swarm 互斥：切换到 Swarm 会移除 Team 工具与提示，但保留 Agent 和正在运行的轮次。释放本插件会移除其注册。

模型先列出任务、读取最新修订号、认领就绪工作、执行任务，然后标记完成。仅 Lead 可执行的重新分配接受来自 `subagent`、`subagent_fork` 或 `list_agents` 的名称。就绪状态与建议性写入范围绝不会自动启动负责人；需要使用现有消息工具请求行动。

## 理解实现
<a id="understand-the-implementation"></a>

共享模式为 `team` 时，本插件在 live 根智能体与可续接后代智能体上安装工具和策略。每个 Agent 的安装串行执行，失败后移除部分注册，并在模式变化时重新协调，不会取消 Agent。

## 开发备注
<a id="dev-note"></a>

无。

不发布运行时不变式伴随包：Team 服务拥有持久任务关系，本插件的注册与生命周期由工具和释放测试直接观察。

<a id="model-experience"></a>
## 模型体验

### 共享任务工具

#### 模型看到的内容

每个工具都返回 JSON，包含任务 id、修订号、负责人、阻塞任务、就绪状态与写入范围警告。变更操作要求提供 `expected_revision`；过期修订号会返回错误，不会覆盖更新的状态。Team 策略提示段落说明共享文件系统、显式任务归属，以及根智能体必须在最终回答前等待所需 teammate 完成。

#### Token 影响

Team 成员请求包含四个[工具 schema](../../../docs/tool-catalog.zh.md#mutantcatdsh-tool-agent-team)与 Team 策略。结果是有界的任务视图；写入范围诊断增加简短的警告。

#### KV Cache 影响

Team 模式保持激活时，工具 schema 与策略保持稳定。任务结果追加在可复用前缀之后；切换模式会从下一请求中移除它们。

## 已知限制与延期工作
<a id="known-limitations-and-deferred-work"></a>

- 工具只提供协调，不提供文件系统隔离或自动调度。
- 如果其他插件在同一 Agent 作用域占用 Team 工具名称，安装会失败，其部分注册也会被移除。
