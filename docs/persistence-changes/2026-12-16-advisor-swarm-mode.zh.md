---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-advisor-swarm-mode

[English](2026-12-16-advisor-swarm-mode.md) | 中文

## 概述

子代理目录载荷新增可选的 swarm 标识，swarm/mode 会话事件记录蜂群模式是否处于启用状态。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-advisor-swarm-mode
baseline: false
changes:
  - root: "event:subagent/catalog"
    previous: "2026-10-21-native-catalog-payload-vocabulary"
    after: "b64b7162868b23efdbe46d876d17e8f2a50b69eef3707c6fba9857939c31b900"
    decision: same-version
  - root: "event:swarm/mode"
    previous: null
    after: "70367f7ae12fd2d426082c4f78b496eca596d79b623a946a8c86368f850d3aaf"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两项变更都在会话格式 V4 内增量扩展。没有标识的现有目录条目含义不变，没有 swarm/mode 事件的会话保持未启用，已发布的会话格式版本不变。

<a id="verification"></a>
## 验证

目录与子代理列表测试覆盖带标识和不带标识的条目；tool-swarm 测试覆盖模式替换的折叠、通过投影状态恢复模式，以及仅激活对应作用域内的智能体时安装 AgentSwarm。

<a id="dev-note"></a>
## 开发备注

无。
