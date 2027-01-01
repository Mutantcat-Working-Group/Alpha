---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-unbounded-goal-rounds

English | [中文](2026-12-18-unbounded-goal-rounds.zh.md)

## Summary

Makes the persisted GoalSnapshot.maxGoalRounds field optional because new goals no longer carry or enforce a round cap.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing goal/change records with a positive maxGoalRounds still decode strictly and replay unchanged, while new records omit the field. Current readers treat an absent value as unlimited and retain a present legacy value for replay without enforcing it on continuation, resume, or round admission. Older readers require maxGoalRounds in their strict schema, so they reject new records that omit it rather than interpreting the absence as unlimited. Replay validation and compare-and-set behavior otherwise remain unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/goal/goal/tests packages/goal/goal-round-driver/tests packages/goal/tool-goal/tests packages/goal/command-goal/tests packages/workflow/workflow-ptc/tests packages/workflow/tool-ralph/tests: 17 test files and 332 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
