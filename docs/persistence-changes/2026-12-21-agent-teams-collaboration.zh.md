---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-agent-teams-collaboration

[English](2026-12-21-agent-teams-collaboration.md) | 中文

## 概述

新增会话级持久协作模式、子智能体目录中的可续接子智能体名称，以及可选的任务负责人名称。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-agent-teams-collaboration
baseline: false
changes:
  - root: "event:collaboration/mode"
    previous: null
    after: "5f020aec092c3c863d03b015d9903214bcc2bbc42151286c4ec5e2be4920bca2"
    decision: same-version
  - root: "event:subagent/catalog"
    previous: "2026-12-16-advisor-swarm-mode"
    after: "3a29dd82ab84b9f012c5a0c67d3c032e6a8583927ac8f44cc6f917de2fe7c17d"
    decision: same-version
  - root: "event:team/task"
    previous: "2026-09-11-initial"
    after: "bca0f9cb63d8620b6954bb045b07bb07cb557513a7f0e2e177f5e87f704e7ba7"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有会话记录仍然有效。旧读取器可以忽略新增的协作模式事件与可选负责人名称，并通过旧 swarm 事件保留原有 Team 和 Swarm 行为。目录版本 4 增加经过校验的同级名称，版本 0 到 3 保持原有解码。普通分叉忽略继承的协作模式与 Team 事件。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/subagent/tool-agent-team/tests packages/subagent/agent-team/tests packages/settings/collaboration-mode/tests packages/api/session-controller/tests/session-collaboration.host.spec.ts packages/subagent/tool-swarm/tests packages/client/ui-model-selection/tests：201 个测试通过；子智能体目录与冷恢复测试通过。

<a id="dev-note"></a>
## 开发备注

无。
