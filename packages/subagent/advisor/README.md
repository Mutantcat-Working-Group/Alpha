---
description: "Optional advisor-model tool over the existing spawn subagent provider, with durable per-Session settings and no change to the executor route."
kind: "package-reference"
---

# @mutantcat/dsh-advisor

English | [中文](README.zh.md)

## Summary

`ask_advisor` sends a self-contained question, optional context, and optional image references to a separately configured advisor model through the `spawn` subagent provider. It returns the advisor's text to the executor. The parent Session's execution route and history remain unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```yaml
- id: advisor
  name: '@mutantcat/dsh-advisor'
```

Each Session owns an ignorable `advisor/mode` event containing the complete `{ enabled, model? }` configuration. The `advisorMode` projection restores it from history. The tool exists only when `enabled` is true, `model` names an advisor route, and a `spawn` provider is available. Disabling the switch, clearing the model, removing the provider, or unloading the plugin removes the tool. Each call reads the owning Session's current configuration, aborts with the calling turn, and disposes the child run after completion or failure. Changing the advisor route affects later calls without cancelling an active advisor run. A non-completed result rejects with its diagnostic and any partial text.

The model picker stores `provider`, `model`, and optional `reasoningEffort`; the Host does not infer or persist an execution route from it.

Each call resolves the selected route's current reasoning efforts and omits a saved effort that the route no longer advertises. When the LLM service is not mounted, the saved effort is retained for the provider to validate; route-lookup or call-configuration failures reject the call before a child starts.

Requests may name image attachments already present in the calling Session with `attachmentIds`. Only retained, non-offloaded images in that Session's durable model history are forwarded; an attachment that is missing or fully offloaded rejects the call. An advisor route receives images when its resolved model metadata includes image input or reports no capability list; routes explicitly marked text-only reject image-bearing requests before starting a child run.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Host observes each Session's advisor projection and `spawn` provider availability, then registers or removes `ask_advisor` in each owning Agent scope. Calls delegate to the existing subagent lifecycle; the parent owns the tool result, and the child run is disposable.

-----

<a id="further-exploration"></a>
## Further Exploration

- [advisor-mode](../../settings/advisor-mode/README.md) — the durable Session schema.
- [subagent](../subagent/README.md) — the provider lifecycle used for advisor calls.
- [ui-model-selection](../../client/ui-model-selection/README.md) — the advisor and executor pickers.

-----

<a id="model-experience"></a>
## Model Experience

### Advisor request

#### What the model sees

The model receives `ask_advisor(question, context?, attachmentIds?)` and one `{ text }` result. The child is instructed to return advice without changing files and cannot call `ask_advisor` recursively. The parent request includes the tool schema only while advisor mode is active.

#### Token effect

Each call creates a child with its own system prompt, user message, and output tokens. The returned text is added once to the parent tool result.

#### KV Cache effect

Enabling or disabling advisor mode changes the parent tool schema. Within one mode the schema is stable.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The advisor receives only the supplied question, context, and explicitly requested retained images already present in the calling Session, not the rest of the parent conversation or files.
- Advice is not applied automatically; the executor decides what to do with it.
- The configured `spawn` provider must support the selected model route and reasoning effort.

### Dev Note

<a id="dev-note"></a>

No invariant companion is published because this adapter maintains no independent lifecycle stream; the subagent service owns child identity, execution, and disposal.
