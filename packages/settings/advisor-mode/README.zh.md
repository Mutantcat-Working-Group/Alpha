---
description: "顾问开关与顾问模型路由的共享持久化会话 schema。"
kind: "package-reference"
---

# @mutantcat/dsh-advisor-mode

[English](README.md) | 中文

## 概述

本包定义存储在各 Session 的 `advisor/mode` 事件中、并通过 `advisorMode` 投影公开的顾问配置，不依赖 UI 或 Host 运行时。Host 写入方从 `@mutantcat/dsh-advisor-mode/write` 导入 `writeAdvisorMode`，按会话串行化选择并刷新持久存储；客户端从浏览器安全的 `@mutantcat/dsh-advisor-mode/types` 入口导入共享顾问类型并读取投影，无需导入 Host 服务。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用此包

<a id="use-this-package"></a>

`enabled` 默认为 false。可选 `model` 包含 `provider`、`model` 与可选 `reasoningEffort`。顾问路由独立于 Session 执行选择存储。`writeAdvisorMode` 根据最新已提交配置计算每次目标，仅在值发生变化时追加事件。Session Controller 在开启顾问模式时解析路由并持久化修改；关闭时会保留已存路由，不要求该路由仍可解析。如果保存的推理强度不再受所选模型支持，开启顾问模式会丢弃这个过期强度并持久化规范化后的路由。每个 Session 从 `{ enabled: false }` 开始，并从日志恢复最新完整配置。

Agent 作用域的顾问运行时提供 `advisorModeCapability` 标记。客户端用它在所选 Agent 组合未挂载该运行时的时候隐藏顾问控件。标记缺失时，Session Controller 也会拒绝通过 Remote API 启用顾问模式。

## 模型体验

<a id="model-experience"></a>

无，因为本 schema 包不构造模型输入；由此产生的 `ask_advisor` schema 由顾问工具负责。

#### KV Cache 影响

修改顾问路由只影响后续顾问调用，不会取消正在运行的调用。开启或关闭顾问模式时，顾问工具添加或移除 schema，从而影响父请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- schema 只验证字段类型，不验证提供方当前能否服务该路由。
- 关闭顾问模式会保留其模型路由，重新开启时不会被已改变的执行模型替换。
- 关闭顾问模式时不会校验或刷新已存路由，因此已停用的提供方或模型仍可在关闭状态下保留。

### 开发备注

<a id="dev-note"></a>

不发布 invariant 伴随包，因为本包只拥有会话 schema 与声明，没有独立事件流或可变的运行时关系。
