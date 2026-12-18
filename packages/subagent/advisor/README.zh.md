---
description: "通过现有 spawn 子智能体提供方调用独立顾问模型的可选工具，使用持久化会话级设置且不改变执行路由。"
kind: "package-reference"
---

# @mutantcat/dsh-advisor

[English](README.md) | 中文

## 概述

`ask_advisor` 通过 `spawn` 子智能体提供方，将独立问题、可选上下文和可选图片引用发送给单独配置的顾问模型，并把顾问文本返回执行模型。父 Session 的执行路由与历史保持不变。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

```yaml
- id: advisor
  name: '@mutantcat/dsh-advisor'
```

每个 Session 拥有一个可忽略的 `advisor/mode` 事件，其中包含完整的 `{ enabled, model? }` 配置。`advisorMode` 投影会从历史恢复该配置。只有 `enabled` 为 true、`model` 指定顾问路由且 `spawn` 提供方可用时，工具才存在。关闭开关、清除模型、移除提供方或卸载插件都会移除工具。每次调用读取所属 Session 的当前配置，随当前轮次取消，并在完成或失败后释放子运行。修改顾问路由只影响后续调用，不会取消正在运行的顾问调用。非完成终态会携带诊断与部分文本拒绝调用。

模型选择器存储 `provider`、`model` 与可选 `reasoningEffort`；Host 不从中推断或持久化执行路由。

每次调用都会解析所选路由当前支持的推理强度，并省略路由不再提供的已保存值。未挂载 LLM 服务时会保留已保存值，交给提供方校验；路由查询或调用配置失败会在启动子运行前拒绝调用。

调用可以用 `attachmentIds` 指定调用方 Session 中已有的图片附件。只有该 Session 持久模型历史中仍保留且未卸载的图片会转发给顾问；缺失或已完全卸载的附件会拒绝调用。解析出的模型元数据包含图片输入或未提供能力列表时，顾问路由可以接收图片；明确标记为纯文本的路由会在启动子运行前拒绝包含图片的请求。

-----

<a id="understand-the-implementation"></a>
## 理解实现

Host 观察各 Session 的顾问投影与 `spawn` 提供方可用性，随后在各 Agent 作用域注册或移除 `ask_advisor`。调用委托给现有 subagent 生命周期；父智能体拥有工具结果，子运行使用后释放。

-----

<a id="further-exploration"></a>
## 进一步探索

- [advisor-mode](../../settings/advisor-mode/README.zh.md)——持久化会话 schema。
- [subagent](../subagent/README.zh.md)——顾问调用使用的提供方生命周期。
- [ui-model-selection](../../client/ui-model-selection/README.zh.md)——顾问与执行模型选择器。

-----

<a id="model-experience"></a>
## 模型体验

### 顾问请求

#### 模型看到什么

模型看到 `ask_advisor(question, context?, attachmentIds?)` 和一个 `{ text }` 结果。子级被要求仅返回建议、不修改文件，且不能递归调用 `ask_advisor`。只有顾问模式激活时，父请求才包含该工具 schema。

#### Token 影响

每次调用创建独立子级，产生自己的系统提示、用户消息与输出 token。返回文本仅加入父工具结果一次。

#### KV Cache 影响

开启或关闭顾问模式会改变父工具 schema；同一模式内 schema 保持稳定。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 顾问只接收传入的问题、上下文，以及指定保留在调用方 Session 中的图片，不接收父对话的其余内容或文件。
- 建议不会自动应用，由执行模型决定如何处理。
- 配置的 `spawn` 提供方必须支持所选模型路由与推理强度。

### 开发备注

<a id="dev-note"></a>

不发布 invariant 伴随包，因为本适配器不维护独立生命周期流；子代理服务拥有子项身份、执行与释放。
