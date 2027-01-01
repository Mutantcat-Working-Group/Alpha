---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-unbounded-goal-rounds

[English](2026-12-18-unbounded-goal-rounds.md) | 中文

## 概述

将持久化的 GoalSnapshot.maxGoalRounds 字段改为可选，因为新 goal 不再携带或执行轮数上限。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-unbounded-goal-rounds
baseline: false
changes:
  - root: "event:goal/change"
    previous: "2026-09-11-initial"
    after: "3e6aae2bda8430ddb1577cda2556860e301913741ea2947e88a702a1ab839aa4"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

带有正整数 maxGoalRounds 的现有 goal/change 记录仍会严格解码并按原样回放，而新记录会省略该字段。当前读取器把缺失值视为无上限；如果旧字段存在，则保留用于回放，但不再在续跑、resume 或 round 接纳时执行限制。旧读取器的严格 schema 要求该字段存在，因此会拒绝省略该字段的新记录，而不会把缺失误解为无上限。除此之外，回放校验与比较并交换行为保持不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/goal/goal/tests packages/goal/goal-round-driver/tests packages/goal/tool-goal/tests packages/goal/command-goal/tests packages/workflow/workflow-ptc/tests packages/workflow/tool-ralph/tests：17 个测试文件、332 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
