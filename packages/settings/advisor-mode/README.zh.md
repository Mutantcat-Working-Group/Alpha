---
description: "顾问开关与顾问模型路由的共享持久化设置 schema。"
kind: "package-reference"
---

# @mutantcat/dsh-advisor-mode

[English](README.md) | 中文

## 概述

本包定义模型选择器与顾问工具共享的 `advisor-mode` 命名空间，不依赖 UI 或 Host 运行时。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用此包

<a id="use-this-package"></a>

`enabled` 默认为 false。可选 `model` 包含 `provider`、`model` 与可选 `reasoningEffort`。顾问路由独立于 Session 执行选择存储。`@mutantcat/dsh-advisor` 负责向设置提供方注册此 schema。

## 模型体验

<a id="model-experience"></a>

无，因为本 schema 包不构造模型输入；由此产生的 `ask_advisor` schema 由顾问工具负责。

#### KV Cache 影响

只有顾问工具添加或移除其 schema 时，这些设置才影响父请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- schema 只验证字段类型，不验证提供方当前能否服务该路由。
- 关闭开关时，本包不会迁移或清除已存储的顾问模型。

### 开发备注

<a id="dev-note"></a>

不发布 invariant 伴随包，因为本包只拥有设置 schema，没有独立事件流或可变的运行时关系。
