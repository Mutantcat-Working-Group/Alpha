---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-advisor-mode

[English](2026-12-18-advisor-mode.md) | 中文

## 概述

会话日志新增可忽略的 advisor/mode 事件，用于保存会话完整的顾问开关与可选模型路由。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-advisor-mode
baseline: false
changes:
  - root: "event:advisor/mode"
    previous: null
    after: "b0b0ac5a16696419d87f857323188a4a995719b02f54330b37db3a47139455f7"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

这是在会话格式 V4 内新增的普通事件。旧读取方会跳过未知的可忽略事件，没有该事件的会话默认关闭，已发布的会话格式版本不变。

<a id="verification"></a>
## 验证

Host 会话模型测试覆盖顾问路由持久化、会话隔离、失效路由关闭行为和投影状态。顾问测试覆盖从会话历史恢复配置以及根据当前会话状态切换工具。

<a id="dev-note"></a>
## 开发备注

无。
