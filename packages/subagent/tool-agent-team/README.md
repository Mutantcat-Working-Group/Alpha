---
description: "Model-facing shared task tools installed only for subagent trees in Agent Teams mode."
kind: "package-reference"
---

# @mutantcat/dsh-tool-agent-team

English | [中文](README.zh.md)

## Summary

`dsh-tool-agent-team` installs `team_task_create`, `team_task_list`, `team_task_get`, and `team_task_update` on live root and descendant Agents while their shared Session mode is `team`. It takes no configuration and delegates authority and persistence to `ctx.agentTeams`.

The runtime provides the `teamModeCapability` marker. The Session Controller uses it to hide Team controls for compositions without this plugin and to reject enabling Team through the Remote API.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package
<a id="use-this-package"></a>

Mount with `dsh-agent-team`, `dsh-subagent`, tools, system prompt, and Agent services. Team and Swarm are mutually exclusive: changing to Swarm removes Team tools and guidance while leaving Agents and running turns intact. Disposing this plugin removes its registrations.

The model lists tasks, reads the latest revision, claims ready work, performs it, and completes the task. Lead-only reassignment accepts names from `subagent`, `subagent_fork`, or `list_agents`. Readiness and advisory write scopes never start an owner automatically; use the existing messaging tools to request action.

## Understand the implementation
<a id="understand-the-implementation"></a>

Tools and policy are installed on live root and continuable descendant Agents while their shared mode is `team`. Installation is serialized per Agent, removes partial registrations after failure, and reconciles mode changes without cancelling the Agent.

## Dev Note
<a id="dev-note"></a>

None.

No runtime invariant companion is published: the Team service owns durable task relations, while this plugin's scoped registrations and lifecycle are observed directly through tool and disposal tests.

<a id="model-experience"></a>
## Model Experience

### Shared task tools

#### What the model sees

Each tool returns JSON with task ids, revisions, owners, blockers, readiness, and write-scope warnings. Mutations require `expected_revision`; stale revisions return an error rather than overwriting newer state. The Team policy prompt section explains the shared filesystem, explicit ownership, and the requirement for the root to wait for required teammates before its final answer.

#### Token effect

The four [tool schemas](../../../docs/tool-catalog.md#mutantcatdsh-tool-agent-team) and Team policy are present on Team member requests. Results are bounded task views; write-scope diagnostics add compact warnings.

#### KV Cache effect

Tool schemas and policy remain stable while Team mode stays active. Task results append after the reusable prefix; switching modes removes the schemas and policy from the next request.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- Tools provide coordination, not filesystem isolation or automatic scheduling.
- If another plugin occupies a Team tool name in the same Agent scope, installation fails and its partial registrations are removed.
