---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-atomic-inbox-move

English | [中文](2026-12-23-atomic-inbox-move.zh.md)

## Summary

Adds a required durable inbox move event for atomic queue steering.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing splices remain unchanged and readable. A new reader folds agent/inbox/moved as one atomic relocation, preserving identity and never discarding the message. An older reader does not know the required event and rejects the session instead of applying later splices to an incorrect queue projection.

<a id="verification"></a>
## Verification

Focused inbox, Agent, queue-command, Chat, Trajectory, and persistence admission tests cover old splices, atomic moves, malformed moves, synchronous observer failure, and required-event refusal.

<a id="dev-note"></a>
## Dev Note

None.
