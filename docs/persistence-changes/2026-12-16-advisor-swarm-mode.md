---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-advisor-swarm-mode

English | [中文](2026-12-16-advisor-swarm-mode.zh.md)

## Summary

The subagent catalog payload adds an optional swarm tag, and the swarm/mode Session event records whether swarm mode is active.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Both changes are additive within Session format V4. Existing catalog entries without a tag retain their meaning, sessions without a swarm/mode event remain inactive, and no released Session generation moves.

<a id="verification"></a>
## Verification

The catalog and list-children tests cover tagged and untagged entries; the tool-swarm tests fold mode replacements, restore mode through projection state, and verify that only active scoped agents install AgentSwarm.

<a id="dev-note"></a>
## Dev Note

None.
