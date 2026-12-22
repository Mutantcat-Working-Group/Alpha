---
description: "Per-session swarm mode and bounded AgentSwarm delegation for users and maintainers."
kind: "package-reference"
---

# @mutantcat/dsh-tool-swarm

English | [中文](README.zh.md)

## Summary

Swarm mode adds the `AgentSwarm` tool for running independent items through the configured subagent provider. The Session remembers `/swarm on` and `/swarm off`; while off, no swarm tool is installed. Every member appears in the existing subagent catalog with the literal `swarm` tag, and one aggregate returns outputs and failures in original item order.

The runtime provides the `swarmModeCapability` marker. The Session Controller uses it to hide Swarm controls for compositions without this plugin and to reject enabling Swarm through the Remote API.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Run `/swarm on` to expose `AgentSwarm`, `/swarm` to inspect the current state, and `/swarm off` to remove it. The state survives Session replay and resume. `AgentSwarm` accepts a shared `prompt_template` containing `{{item}}`, an `items` array, and optional `max_concurrency`.

```yaml
- id: tool-swarm
  name: '@mutantcat/dsh-tool-swarm'
  config:
    provider: spawn
    maxConcurrency: 5
    maxItems: 128
```

`maxConcurrency` defaults to 5 and caps each call's requested concurrency. `maxItems` defaults to 128 and must be at least 2. Calls require at least two items and reject duplicate rendered prompts.

`/swarm`, `/swarm on`, and `/swarm off` execute in the UI command plane and add no model-visible messages.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The `swarm/mode` event records the whole active state and the `swarm` projection folds it. The plugin listens for committed mode events, Agent lifecycle events, and configured subagent provider registration changes, then installs or removes the tool in each owning Agent scope. The Session keeps its active state while the provider is absent; `AgentSwarm` appears again when a matching provider registers. A bounded worker pool starts at most the configured concurrency; every started run settles through `result` and is disposed. Cancellation prevents unstarted items from launching, disposes runs that finish starting late, and returns the runtime's aborted tool result.

`/swarm on` and `/swarm off` append ignorable mode events, so an older reader can retain the Session without knowing swarm state. Per-Agent installation, removal, and startup are serialized. `/swarm off` or removal of the configured provider withdraws `AgentSwarm` without cancelling members that already started; those members finish under their owner. The member owner is released only when the Agent is disposed or the plugin is torn down. Re-enabling swarm mode or restoring the provider reuses the existing owner and installs the tool again. A failed installation disposes the partial tool fiber and any owner created by that attempt, so a later activation can retry. Cleanup is idempotent across mode changes, Agent disposal, and plugin teardown.

The subagent catalog's version 3 payload carries the optional `swarm` tag for a local one-shot member. Listing propagates that parent-owned tag beside the child descriptor's mode and label. The catalog projection version is 4; older payload versions remain readable.

-----

<a id="model-experience"></a>
## Model Experience

### Swarm request

#### What the model sees

While active, the model sees `AgentSwarm`, `prompt_template`, `items`, and `max_concurrency`. Each rendered prompt becomes one child user message. The aggregate contains counts and ordered member records with output, stop reason, and diagnostic text. Native rendering shows the same complete aggregate.

#### Token effect

Inactive mode adds no tool schema. Active mode pays the normal schema cost; each child incurs its own prompt, history, and output tokens. Aggregate outputs are added once to the parent tool result.

#### KV Cache effect

Entering or leaving swarm mode changes the tool schema. Within active mode the schema is stable, and member results append normally.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Swarm members are one-shot runs; follow-up turns use the existing continuable subagent tools instead.
- Duplicate rendered prompts are rejected, so repeated identical items cannot intentionally start identical work.
- Provider startup rejection is recorded for that item; other started members continue and retain their results.

### Dev Note

<a id="dev-note"></a>

No invariant companion is published because this adapter maintains no independent lifecycle stream; the subagent service owns member identity, execution, and disposal.
