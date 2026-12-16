---
description: "Model selection for the Web GUI: the /model popup and the composer model seat over one per-session provider-grouped directory; for users and maintainers of model routing."
kind: "package-reference"
---

# @mutantcat/dsh-client-ui-model-selection

English | [中文](README.zh.md)

## Summary

The Web GUI switches an existing session's model and reasoning effort through the `/model` popup or composer model control. Both surfaces share provider-grouped choices; the selected model determines available efforts and their default. Optional advisor mode adds an independent advisor picker left of the executor picker; enabling it preserves the executor, and disabling it keeps that executor selected. A complete selection applies to the next request; a running step keeps its starting selection. An unroutable session disables the composer until routing recovers.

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

Mount this plugin alongside `ui-conversation` and the commands package; the composer then shows the model seat next to the pending indicator, and `/model` opens the same directory as a popup. While the seat's menu is open, `↑`/`↓` move focus across the rows of the shown pane, Tab settles the focused row, and Escape and `Shift+Tab` leave a drilled pane first and otherwise close back to the trigger. Drilling lands on the row of the value in use, and going back lands on the cell that opened the pane left. Both surfaces show the host-reported current selection while an adapter still serves its provider; a route whose provider no longer has one is dropped, so the trigger reads `Select model` rather than a stale id and the composer stays blocked, while a route that merely stopped advertising the model stays selected.

### Model and effort

Models stay grouped by provider. The composer menu shows model and effort names only. The `/model` popup shows provider names and catalog descriptions; a description whose text matches a catalog entry Alpha ships gets that entry's translation, and every other provider description stays verbatim. The popup applies the selected model's default effort; the composer can then choose any advertised effort. When a catalog refresh no longer advertises a saved effort, both surfaces omit it from the current selection; routes absent from the advisory catalog remain unchanged. An adapter without reasoning metadata leaves the Effort row absent; there is no arbitrary effort input.

### Advisor mode

The General settings page owns the advisor switch and stores its state in the shared `advisor-mode` namespace. With the switch on, the composer shows `Advisor` on the left and `Executor` on the right. The first enabling seeds the advisor with the current executor selection; later changes to the executor do not move the advisor. Turning the switch off leaves the advisor route stored but removes its picker and the `ask_advisor` tool from the model request.

### Unroutable sessions

When the Host reports that no adapter serves the session's route, this plugin raises a composer block and the input goes inert with its own copy; recovering clears it without a reload. A `null` before the first load or after one failed never blocks, and catalog membership never blocks either — a route serving a model it does not advertise is missing from the groups yet usable.

### Selection failures

When another writer owns the Session, model-selection failures tell the user to quit other running Alpha instances and retry.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Two entries over ONE per-session directory owned by `ModelDirectoryResolver` (`ctx.modelDirectories`): the `/model` popupSelect contribution (registered through `ctx.commandUi`) and the composer's named `conversation.input.model` seat both load the session's advisory directory through `session.models` and submit through `session.selectModel` via the same `ModelDirectory` instance, so a switch made in either entry is what the other shows next. A successful `session.selectModel` installs the selection the Host accepted and normalized as the current one immediately, then holds it until the durable projection reports the same route, so a lagging push stream cannot leave the seat showing no model after a switch. Directory loads and selections share a generation counter so an older response never overwrites a newer one; a connection reset drops every resident projection and repulls the Host-restored selection before display. Directories are per-session, resolved lazily, and disposed with the session scope; addressed subagent sessions expose neither entry. Every resident directory refetches directly on forwarded `llm/adapters-updated` and `settings/document-updated` owner events. While the Session's turn is live — running or parked between steps — with a model the durable fold has already replaced, the seat's model pane offers Switch now above its list: it submits the parked selection through `session.selectModel` with `immediate`, and the Host cuts the in-flight step so the same turn continues under it. A parked turn has no provider wait left to cut, so the Host releases the park instead and the next step continues under the selection. The ordinary switch consumes the selection at that turn's next request, which is what removes the row; an idle Session shows no such action because its next request takes the selection on its own.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the model surface is not enough. They move from the browser surfaces to the command popup shell and the selection contract.

- [ui-commands](../ui-commands/README.md) — the popupSelect shell the `/model` contribution registers into.
- [ui-conversation](../ui-conversation/README.md) — declares the composer's `conversation.input.model` seat and the composer block.
- [dsh-agent-default-model](../../core/agent-default-model/README.md) — the default-model service for sessions that never choose.
- [Client package map](../README.md) — adjacent browser UI packages.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `session.selectModel` selection both entries submit: the Host snapshots the complete `ModelSelection` at the next prompt-assembly boundary and owns the model-visible effect, while a running step keeps its assembled selection.

#### KV Cache effect

Switching the route can reduce or invalidate provider-side cache reuse for subsequent requests; the prompt prefix itself is untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define the current model surface. They are current package constraints, not a general model-router comparison or a task backlog.

- **No create-time or addressed-subagent selection** — both entries require an existing ordinary session's Agent; there is no draft-phase model choice to fold into session creation, and subagent continuation deliberately exposes no independent model-selection contract.
- **Directory names are presentation-only** — selection and persistence use provider/model/effort ids; a provider whose catalog or exact-model metadata lookup fails lists as an unselectable failure row until reload.
- **No arbitrary effort input** — the composer offers only the exact model's adapter-advertised levels; an adapter without reasoning metadata leaves the Effort row absent.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. The plugin registers a single command contribution, and the HMR-safety spec proves that the registration is disposed correctly. The plugin emits no Cordis events and owns no cross-plugin mutable state.
