---
description: "面向用户和维护者的按会话蜂群模式与有界 AgentSwarm 委派。"
kind: "package-reference"
---

# @mutantcat/dsh-tool-swarm

[English](README.md) | 中文

## 概述

该运行时提供 `swarmModeCapability` 标记。Session Controller 用它隐藏未挂载此插件的组合中的 Swarm 控件，并拒绝通过 Remote API 开启 Swarm。

蜂群模式新增 `AgentSwarm` 工具，通过配置的子代理提供方运行独立项目。会话会记住 `/swarm on` 与 `/swarm off`；关闭时不会安装蜂群工具。每个成员都出现在现有子代理目录中，只带字面量 `swarm` 标签；一次聚合结果按原始项目顺序返回输出与失败信息。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

运行 `/swarm on` 显示 `AgentSwarm`，运行 `/swarm` 查看当前状态，运行 `/swarm off` 移除工具。状态可在会话重放与恢复后保留。`AgentSwarm` 接受包含 `{{item}}` 的共享 `prompt_template`、`items` 数组和可选的 `max_concurrency`。

```yaml
- id: tool-swarm
  name: '@mutantcat/dsh-tool-swarm'
  config:
    provider: spawn
    maxConcurrency: 5
    maxItems: 128
```

`maxConcurrency` 默认为 5，限制每次调用请求的并发数。`maxItems` 默认为 128，且至少为 2。调用至少需要两个项目，并拒绝渲染后重复的提示词。

`/swarm`、`/swarm on` 与 `/swarm off` 在 UI 命令平面执行，不增加模型可见消息。

-----

<a id="understand-the-implementation"></a>
## 理解实现

`swarm/mode` 事件记录完整激活状态，`swarm` 投影负责折叠。插件监听已提交的模式事件、Agent 生命周期事件与配置的子代理提供方注册变化，在每个所属 Agent 作用域中安装或移除工具。提供方缺席时 Session 保留激活状态；匹配的提供方注册后，`AgentSwarm` 会重新出现。有界工作池最多启动配置允许的并发数；每个已启动运行都通过 `result` 结算并释放。取消会阻止尚未启动的项目，释放迟到完成启动的运行，并返回运行时的已取消工具结果。

`/swarm on` 与 `/swarm off` 追加可忽略的模式事件，因此旧版读取器不认识蜂群状态时仍能保留 Session。每个 Agent 的安装、移除与启动过程串行执行。执行 `/swarm off` 或移除配置的子代理提供方只会撤下 `AgentSwarm` 工具，不会取消已经启动的成员；这些成员由所属 owner 继续托管直至完成。成员 owner 仅在 Agent 销毁或插件卸载时释放。重新开启蜂群模式或恢复提供方时，会复用原 owner 并重新安装工具。安装失败会释放本次部分安装的工具 fiber 以及本次新建的 owner，因此后续可以重试。模式切换、Agent 销毁与插件卸载之间的清理操作是幂等的。

子代理目录的版本 3 载荷为本地一次性成员携带可选 `swarm` 标签。列表将该父级标签与子级描述符的模式和名称一起传递。目录投影版本为 4，旧载荷版本仍可读取。

-----

<a id="model-experience"></a>
## 模型体验

### 蜂群请求

#### 模型看到什么

激活时，模型看到 `AgentSwarm`、`prompt_template`、`items` 与 `max_concurrency`。每个渲染后的提示词成为一条子级用户消息。聚合结果包含计数和有序成员记录，其中含输出、停止原因与诊断文本。Native 渲染展示同一完整聚合结果。

#### Token 影响

关闭时不增加工具 schema。激活时支付正常的 schema 成本；每个子级产生自己的提示词、历史与输出 token。聚合输出只加入父级工具结果一次。

#### KV Cache 影响

开关蜂群模式会改变工具 schema。激活期间 schema 稳定，成员结果按正常方式追加。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 蜂群成员是一次性运行；后续轮次使用现有可继续子代理工具。
- 渲染后重复的提示词会被拒绝，因此无法故意用重复的相同项目启动相同工作。
- 提供方启动失败只记录对应项目；其他已启动成员继续执行并保留结果。

### 开发备注

<a id="dev-note"></a>

不发布 invariant 伴随包，因为本适配器不维护独立生命周期流；子代理服务拥有成员身份、执行与释放。
