---
description: "Durable shared task boards for Lead and continuable subagents, gated by Session-local Agent Teams mode."
kind: "package-reference"
---

# @mutantcat/dsh-agent-team

English | [中文](README.zh.md)

## Summary

`dsh-agent-team` gives one subagent tree a shared task DAG in its root Session log. It reuses ordinary continuable subagents as teammates; it does not create a separate roster or mailbox. The service exposes `ctx.agentTeams` and is active only when the root Session selects `team` collaboration mode.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this service with `dsh-tool-agent-team` and durable Session storage. Select Team in the model menu or call `session.setCollaborationMode` with `team`. Selecting `swarm` or `off` disables task access without stopping running Agents.

```yaml
- name: '@mutantcat/dsh-session-persistence-jsonl'
- name: '@mutantcat/dsh-agent-team'
- name: '@mutantcat/dsh-tool-agent-team'
```

`maxTasks` limits non-deleted tasks in one root board and defaults to `256`. The generated [configuration catalog](../../../docs/config-catalog.md#mutantcatdsh-agent-team) owns the complete field reference.

The root and all continuable descendants share one board. Any member can create a task or claim a ready unowned task. Only its owner or the root can edit, complete, release, reopen, or delete it. The root alone can reassign it to the root or a continuable descendant. Every mutation requires the latest `expectedRevision`; stale writes fail with `TEAM_TASK_STALE_REVISION`.

`blockedBy` forms an acyclic dependency graph. A pending task is ready only when every blocker completed. Deleted tasks remain tombstones for replay and id stability, but cannot be read as active tasks or deleted while another task depends on them.

`writeScopes` are advisory workspace-relative path prefixes. Views report overlap with other in-progress tasks; the service neither locks paths nor authorizes filesystem writes.

Task mutations append and flush before reporting success. If persistence cannot be confirmed, `TEAM_TASK_PERSISTENCE_UNCONFIRMED` reports that the revision may already be visible; callers must read the task before retrying.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The root Session owns complete `team/task` snapshots. The `agentTeam` projection validates contiguous revisions and the task graph; `TeamJournal` serializes asynchronous commands per root and confirms durability through `ctx.sessions.flush`. `collaborationMode` stores the mutually exclusive Team/Swarm choice and ignores events inherited by an ordinary fork.

### Dev Note

None.

No runtime invariant companion is published: task commands and the projection use the same pure graph validator, so an independent replay observation would duplicate that check rather than detect a diverging relationship.

-----

<a id="model-experience"></a>
## Model Experience

### Shared task board

#### What the model sees

Task state is available through the tools in `dsh-tool-agent-team`. Coordination events are log-only and do not enter derived model history. Team policy text is added to the prompt only while Team mode is active; switching modes adds or removes that section without interrupting an active turn.

#### Token effect

The Team policy and four tool schemas are present on each Team member request. Task reads add bounded JSON views; writes append log-only coordination events rather than model history.

#### KV Cache effect

The shared policy and schemas form a stable prefix while the Session remains in Team mode. Switching modes changes that prefix on the next request; task coordination does not alter it.

## Known Limitations and Deferred Work

- Coordination is process-local; the durable log provides recovery, not cross-process consensus.
- Teammates share one workspace. Write scopes neither isolate files nor merge changes.
- Task ownership is explicit and is never released automatically when a member stops.
