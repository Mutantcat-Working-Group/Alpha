---
description: "浏览器安全的会话级 Team/Swarm 持久选择与投影。"
kind: "package-reference"
---

# @mutantcat/dsh-collaboration-mode

[English](README.md) | 中文

## 概述

定义每个会话独立的 Team/Swarm 选择。本包提供 `collaboration/mode` 事件与客户端可见的 `collaborationMode` 投影，不依赖 UI 或 Host 运行时代码。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用本包
<a id="use-this-package"></a>

模式只能是 `off`、`team` 或 `swarm`，因此 Team 与 Swarm 不可能同时开启。普通分叉不会继承父会话的模式，并兼容旧的 `swarm/mode` 事件。

Host 写入方从 `@mutantcat/dsh-collaboration-mode/write` 导入 `writeCollaborationMode`，按会话串行化选择并刷新持久存储。客户端读取 `collaborationMode` 投影，无需导入 Host 服务。

Agent 作用域的 Team 与 Swarm 运行时提供 `teamModeCapability` 和 `swarmModeCapability` 标记。客户端用它们在所选 Agent 组合未挂载对应运行时时隐藏协作控件。Session Controller 对远程模式切换应用同样的标记，并拒绝启用不可用的模式。

## 理解实现
<a id="understand-the-implementation"></a>

持久事件替换完整模式。`writeCollaborationMode` 根据最新已提交模式计算目标，仅在变化时追加事件。远程写入方先要求 `SessionPersistence.flushSession()` 确认存在活跃的持久写入器，再等待 `session/flush` 监听器；没有活跃写入器的后端无法确认此次变更。

不发布运行时不变式伴随包：投影只读取一条权威事件流，写入方也从同一已提交状态生成每次追加，不维护第二份观察结果。

## 开发备注
<a id="dev-note"></a>

无。

## 模型体验
<a id="model-experience"></a>

间接影响：本包保存选择，Team 与 Swarm 插件拥有各自的工具 schema 与提示引导。关闭任一模式不会改变独立的模型与顾问设置。

#### KV Cache 影响

切换模式会改变下一请求的工具 schema 与策略，但不会取消正在运行的轮次；模式不变时请求前缀保持不变。

## 已知限制与延期工作
<a id="known-limitations-and-deferred-work"></a>

- 本包只保存选择，不强制提供方或模型能力；能力校验由对应的协作插件负责。
