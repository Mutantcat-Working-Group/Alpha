---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-agent-teams-collaboration

English | [中文](2026-12-21-agent-teams-collaboration.zh.md)

## Summary

Adds a durable Session collaboration mode, named continuable children in the subagent catalog, and an optional task owner name.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing Session records remain valid. Older readers can ignore the new collaboration mode event and optional owner name; their Team and Swarm behavior remains available through legacy swarm events. Catalog version 4 adds a validated sibling name while versions 0 through 3 retain their existing decoding. Ordinary forks ignore inherited collaboration and Team events.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/subagent/tool-agent-team/tests packages/subagent/agent-team/tests packages/settings/collaboration-mode/tests packages/api/session-controller/tests/session-collaboration.host.spec.ts packages/subagent/tool-swarm/tests packages/client/ui-model-selection/tests passed 201 tests; subagent catalog and cold-restoration tests passed.

<a id="dev-note"></a>
## Dev Note

None.
