---
description: "由会话级智能体团队模式控制的 Lead 与可续接子智能体共享持久任务板。"
kind: "package-reference"
---

# @mutantcat/dsh-agent-team

[English](README.md) | 中文

## 概述

`dsh-agent-team` 在根会话日志中为一个子智能体树提供共享任务 DAG。它复用普通可续接子智能体作为 teammate，不创建独立的 roster 或 mailbox。服务提供 `ctx.agentTeams`，仅在根会话选择 `team` 协作模式时可用。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将本服务与 `dsh-tool-agent-team` 和持久会话存储一起挂载。在模型菜单中选择 Team，或调用 `session.setCollaborationMode` 并传入 `team`。选择 `swarm` 或 `off` 会禁用任务访问，但不会停止正在运行的 Agent。

```yaml
- name: '@mutantcat/dsh-session-persistence-jsonl'
- name: '@mutantcat/dsh-agent-team'
- name: '@mutantcat/dsh-tool-agent-team'
```

`maxTasks` 限制一个根任务板中的未删除任务数，默认值为 `256`。完整的字段参考以生成的[配置目录](../../../docs/config-catalog.zh.md#mutantcatdsh-agent-team)为准。

根智能体与全部可续接后代共享一个任务板。任何成员都可以创建任务或认领已就绪的无人认领任务。只有负责人或根智能体可以编辑、完成、释放、重新打开或删除任务。只有根智能体可以把任务重新分配给根智能体或可续接后代。每次变更都必须提供最新的 `expectedRevision`；过期写入会返回 `TEAM_TASK_STALE_REVISION`。

`blockedBy` 构成无环依赖图。只有全部阻塞任务完成后，待处理任务才处于就绪状态。已删除任务作为墓碑保留用于回放与 id 稳定性，但不能作为活动任务读取，也不能在仍有其他任务依赖它时被删除。

`writeScopes` 是相对于工作区的建议性路径前缀。视图会报告它与其他进行中任务的路径重叠；服务既不锁定路径，也不授权文件系统写入。

任务变更会在报告成功前追加并刷新日志。如果无法确认持久化，`TEAM_TASK_PERSISTENCE_UNCONFIRMED` 会说明该修订可能已经可见；调用方必须先读取任务再重试。

-----

<a id="understand-the-implementation"></a>
## 理解实现

根会话拥有完整的 `team/task` 快照。`agentTeam` 投影校验连续修订号与任务图；`TeamJournal` 按根会话串行化异步命令，并通过 `ctx.sessions.flush` 确认持久化。`collaborationMode` 存储 Team／Swarm 互斥选择，并忽略普通分叉继承的事件。

### 开发备注
<a id="dev-note"></a>

无。

不发布运行时不变式伴随包：任务命令与投影使用同一个纯任务图校验器，独立回放观察会重复该检查，而不能发现关系分歧。

-----

<a id="model-experience"></a>
## 模型体验

### 共享任务板

#### 模型看到的内容

模型通过 `dsh-tool-agent-team` 中的工具访问任务状态。协作事件只写入日志，不进入派生的模型历史。Team 策略文本仅在 Team 模式激活时加入提示；切换模式会添加或移除该段落，但不会中断正在运行的轮次。

#### Token 影响

Team 策略与四个工具 schema 出现在每个 Team 成员请求中。任务读取返回有界的 JSON 视图；任务写入只追加协作日志，不进入模型历史。

#### KV Cache 影响

会话保持 Team 模式时，共享策略与 schema 形成稳定前缀。切换模式会改变下一请求的前缀；任务协调不会改变它。

## 已知限制与延期工作
<a id="known-limitations-and-deferred-work"></a>

- 协调限于单个进程；持久日志用于恢复，不提供跨进程共识。
- teammate 共享一个工作区。写入范围既不能隔离文件，也不能合并变更。
- 任务归属是显式状态，成员停止时不会自动释放。
