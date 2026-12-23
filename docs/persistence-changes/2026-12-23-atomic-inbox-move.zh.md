---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-atomic-inbox-move

[English](2026-12-23-atomic-inbox-move.md) | 中文

## 概述

为队列转向增加必需的持久化 inbox 移动事件。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-atomic-inbox-move
baseline: false
changes:
  - root: "event:agent/inbox/moved"
    previous: null
    after: "b8ff2c91872924c3b41b2fef556ca26edc59430e58ef5d074fbb6b06586655cc"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 splice 保持不变且可读取。新读取方把 agent/inbox/moved 折叠为一次原子移动，保留消息身份且从不丢弃消息。旧读取方不认识该必需事件，因此拒绝会话，避免在错误的队列投影上应用后续 splice。

<a id="verification"></a>
## 验证

专项 inbox、Agent、队列命令、Chat、Trajectory 和持久化准入测试覆盖旧 splice、原子移动、格式错误的移动、同步观察者失败及必需事件拒绝。

<a id="dev-note"></a>
## 开发备注

无。
