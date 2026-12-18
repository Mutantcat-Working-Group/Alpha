---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-advisor-mode

English | [中文](2026-12-18-advisor-mode.zh.md)

## Summary

The Session log adds an ignorable advisor/mode event that stores a Session's complete advisor switch and optional model route.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

This is an additive ordinary event within Session format V4. Older readers treat an unknown ignorable event as skipped, Sessions without the event start disabled, and no released Session generation moves.

<a id="verification"></a>
## Verification

Host session-model tests cover persisted advisor routes, isolated Sessions, stale-route disable behavior, and projection state. Advisor tests cover restoring the configuration from Session history and toggling the tool with the current Session state.

<a id="dev-note"></a>
## Dev Note

None.
