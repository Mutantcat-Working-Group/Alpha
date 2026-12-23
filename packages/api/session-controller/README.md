---
description: "Host and Client session control: create, resume, prompt, follow history, and project live session state."
kind: "package-reference"
---
# Session Controller

English | [中文](README.zh.md)

## Summary

`@mutantcat/dsh-api-session-controller` owns the Host `ctx.sessionController` service and the generated Client `session`, `skills`, and `fileReferences` Remote namespaces. It serves Session lifecycle and history, the Host-generation model catalog, workspace-path opening, user-invocable skill discovery, and Agent-scoped file references. Use it through API Gateway when a Client needs operations addressed by a Session.

## Table of Contents

- [Use this package](#use-this-package)
- [Client references](#client-references)
- [Session Markdown export](#session-markdown-export)
- [Session media references](#session-media-references)
- [Harness chat-history import](#harness-chat-history-import)
- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Capabilities](#capabilities)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

<a id="session-markdown-export"></a>
## Session Markdown export

`session.exportSessionMarkdown` returns the Session header and a readable transcript in event order. It includes only appended `user/message` events whose source is `user` and appended model `assistant/message` events. Replaced messages, compression checkpoints, and context injected by other producers are omitted; the `Messages` count includes only the exported messages.

-----

A prompt admitted while paused steers the current turn and resumes it; queued turns remain pending. Its local echo uses steering placement.

History pages and follow opening snapshots carry one `{ type: 'event', event: SessionWireEvent }` record per durable Session event. The Client retains each accepted record as one durable `SessionEventLikeEntry`; Assistant token boundaries remain inside the compact stream on `assistant/message` or `assistant/attempt`. Tool arguments, result content, failures, and `tool/result.data.meta` pass through unchanged; the controller does not resolve a Tool definition, run a presenter, or attach UI data.

The Client journal validates exact V3 event envelopes before publishing follow snapshots, live entries, or history pages. It reuses the browser-safe Session validators for required surface markers, exact replacement endpoints, earlier unique source seqs, embedded Assistant provider metadata, request-header omissions, and tool-error consistency. Invalid records fail without field stripping or normalization; range membership and source existence remain durable-log checks on the Host.

Each endpoint states its activation policy. List reads only stored headers and projection-cache rows: it never calls per-session stat or opens a cold Session body. Cold list and search include persisted headers without `cwd`. A current-format cache identity may supply every list hint; a lifecycle-matching predecessor cache may supply only its version-compatible title as a stale display fact, never as an authoritative fold seed. Search, attachment, history pages, log following, skill discovery, and workspace-path opening can inspect persistence without activating an Agent; `canOpenWorkspacePath()` reports native-opening availability without addressing a Session. Following a cold log releases its opening observation before the snapshot is yielded and does not activate an Agent in the background. Cancellation requires live state; queue mutation, model, rename, prompt, and file-reference operations may resolve or resume an ordinary Session. Prompt rejects content with neither non-whitespace text nor an attachment before resolving the Agent or appending Session events; queue edit requests carry only non-empty text content; the Host replaces the existing text blocks while preserving the original attachments and their order. Prompt admission consumes opaque receipts from the injected [`fileUploads`](../../client/file-upload/README.md) Host service and resolves every same-Agent receipt before sending the complete ordered content list through `ctx.attachments`. Prompt retries whose `requestId` is already queued or logged return the original acceptance without inserting another message. Create and fork are the only operations that create a new Agent directly. The service applies one preset-aware resume policy and subagent ownership fence to its own methods and to the Typert Agent and Session lookups used by other Remote namespaces. Queue mutation has one narrow exception: a live child whose current projected identity is continuable and comes from its own non-seed suffix accepts the ordinary Edit, Remove, Raise, and QueueDock Steer actions across both inbox destinations. One-shot, missing, unknown, corrupt, seed-only, or cold children remain rejected without resume. The skill catalog uses a live Agent when present or the recorded preset's standing scope when cold, so listing never starts an Agent. The authenticated delivery routes use `workspaceDesktop()` for the serving Host name and file-manager behavior. `openWorkspacePath({ path, action: "reveal" })` delegates file-manager navigation to the native adapter; omitting `action` opens the default application.

Client list refreshes retain unchanged row objects and reuse the items array when order and values match. Each row's `retainedBy` contains positive local reference-source counts; Host metadata refreshes cannot overwrite them. Cache membership checks use a per-refresh ID set, so reconciliation grows linearly with the current list and retained cache sizes.

Session creation reuses an existing project directory, including a Windows drive root. Missing directories are created recursively; an existing non-directory path still fails.

The Client adapter exposes `SessionEventStream`, a Gateway `RemoteJournalStream` bound to one ordinary or direct-subagent address. It opens follow before the initial page, publishes only contiguous `replace`, `prepend`, `append`, and `settle-assistant` changes, and repairs reconnect or sequence gaps through a tail page. Backwards paging has two verbs: `loadOlder()` pulls one 50-message page, and `loadThrough(seq)` — the turn-jump loader — loops 200-message pages until the window covers the target seq, lowering a shared target on repeated calls, stopping on a page that makes no progress, and reporting busy through the same `loadingOlder` snapshot bit. The Web adapter explicitly opts into cursorless Assistant frames: each opening carries the active attempt's `startedAfterSeq`, `nextIndex`, and compact stream, and every stream member becomes a Client-only `assistant/live-chunk` entry ordered between durable cursors. The Host captures a follower-local arrival ordinal with that baseline and suppresses buffered frames at or before the cut; a replacement Agent may restart frame revision at one. A matching durable `assistant/message`, `assistant/attempt`, `step/end`, or `turn/end` closes the active attempt immediately and retires its transient rows; an Assistant settlement also adds its durable entry while earlier same-step retries remain visible. A late Assistant end frame after closure is ignored. A replacement window scans its durable entries for closure before reconstructing reconnect transients. Revision, dense-index, or settlement gaps for a known attempt reopen follow, while a controller that missed the start ignores unknown-attempt frames and publishes their durable settlement normally. An abandoned end still retires its transient rows immediately. A durable gap-repair page has no Assistant baseline, so its held notification reopens follow once for a paired page and baseline. Every history record covers exactly its event seq. A business, persistence, or unresolved continuity failure terminates the stream, while only physical carrier loss selects automatic resumption. `SessionControlStream` is a Gateway `RemoteSnapshotStream`; every generation opens with a complete process-local baseline, so reconnect replaces jobs and projection state instead of treating transient values as durable events. At each ready Host generation, a synchronous Client subscription clears retained projection values and watermarks before refreshing queries and restarting the control stream, including Sessions absent from the control baseline. The first control stream waits for generation readiness, so its opening values cannot precede invalidation. Outstanding list responses from the previous generation cannot republish those values. Within a generation, a delayed control baseline cannot overwrite or clear newer list, history, or live values. The durable `inbox` projection carries both pending lists through the same cold-read and reconnect path as other projections. Client Agent contexts provide the identity used by the independent [`fileUpload`](../../client/file-upload/README.md) service; Session objects expose lifecycle, prompt, queue, and history operations rather than file transfer.

The Session object also carries local submission echoes: `session.beginSubmission` inserts one into `SessionSnapshot.pendingSubmissions` synchronously, before the caller serializes and prompts, so a conversation UI can show the message on the submit click's own frame. The echo stores ordered image previews and durable file references. Session derives its `transcript`, `queued`, or `steering` placement from the current running state and requested delivery mode, then retains that placement while serialization is in flight. The prompt's `requestId` is the correlation identity: the Host echoes it as the durable user source's `rpcId`, including pending messages in the `inbox` projection. An echo retires one animation frame after its durable event or queue occurrence is observed, immediately when its identified prompt fails or is abandoned, and as failed on disposal. Each retirement fires `onRetire` exactly once; an observed retirement includes the ordered durable attachment references so the composer can release successful cards while preserving failed drafts. Echoes are Client memory only; reload and reconnect rebuild the conversation from durable events alone.


The user-invocable `skills/list` metadata includes the winning provider’s optional instruction-file `path`. The composer can preview that file without loading every skill body or activating a cold Agent.

Fork copies history through the selected stored completed turn, including its `turn/end`. Events after that point, including queued input and model-setting changes, are excluded. An omitted or past-end anchor selects the last stored completed turn; a turn that exists only in a cold read's memory is never selected or inherited. An anchor inside an unfinished turn is rejected, as is an explicit anchor at or beyond the stored event count. A cold crashed source whose only turn is unfinished therefore refuses the fork.

Fork creation adopts the observation's immutable prefix without copying or freezing each event again. The child still validates the complete log and persistence stores the complete prefix before publication.

A resume blocked by an existing write handle returns `session/writer-held` with the Session id; other resume failures retain `gateway/internal`.

When model metadata resolves, the Host drops a stale reasoning effort before calling the provider and clears the matching installed selection. Explicit `session.selectModel` choices still reject an effort the model does not advertise; a metadata lookup failure leaves the request unchanged.

<a id="client-references"></a>
## Client references

`sessions.retain(target, { source, signal? })` immediately acquires one exact Client generation and starts its shared initial history opening. The target is a known Session id or a durable direct-parent subagent address; the Host validates an explicit address when history opens. The returned reference supports idempotent `release()` and `Symbol.dispose`; its `ready` Promise follows the shared `Session.open()` result and resolves to the exact binding when that attempt settles, including when a Remote failure is represented by `openState: 'error'`. It rejects when its waiter is cancelled or the reference is released early; an open failure always settles as `openState: 'error'`, so a rejected opening can no longer strand the window in `'loading'`. Cancelling one waiter does not cancel another owner's opening. `sessions.using(target, options, operation)` waits for that settlement, holds its reference until the callback settles, and propagates rejected readiness and callback failures.

References keep local Session data, scoped Contexts, and history streams alive, not Host Agents. Final release withdraws the generation before teardown; later acquisition can create a new generation with the same id. `binding(id)` and `scope(id)` only borrow an existing generation. `retainInfo(id)` observes stable read-only source counts independently of catalog membership and performs no history I/O. Consumer source keys are declaration-merge extensible; navigation and completion acknowledgement belong to UI consumers, not this Controller. See [Client Session references](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.md) for ownership and teardown rules.

<a id="session-media-references"></a>
## Session media references

`SessionMediaReferences` mounts `GET|HEAD /api/file?path=<absolute path>` on the authenticated `connection.fetch` channel when `connection`, `fs`, and `attachments` are composed. It reads ordinary files through `ctx.fs`, including temporary paths outside registered workspaces and files in remote providers. Neither directory containment nor MIME categories restrict access; `mime-types` supplies the response type, with `application/octet-stream` for unknown extensions. GET reuses `readBytes` for preflight and ongoing byte limits; HEAD reads metadata only. All files use `ctx.attachments.imageLimits.maxImageBytes` (normally 20 MiB); exceeding this limit returns 413. Responses contain the complete file, ignore Range, and carry `private, no-store`, `nosniff`, and a sandbox CSP so directly opened HTML/SVG cannot execute with the API origin. The Client rewrite lives in `ui-chat` (`AssistantMarkdown`); audio/video responses are available, while Markdown audio/video player nodes remain separate work.

<a id="harness-chat-history-import"></a>
## Harness chat-history import

`session.harnessSessionList` enumerates the Sessions available under one installed Agent store. `session.importHarnessSessions` then imports exactly the selected `sourcePath`, plus `sourceSessionId` when the path holds multiple Sessions in a shared store. Both operations read the root the `harnessSessionsRoot` Config field names, or the one a request overrides it with, and never write to that root: discovery selects each Session directory's highest canonical generation, restore migrates an older generation through the build-static format chain, and the storage contract validates the restored log before anything is written. Adoption copies the validated current-format events into the mounted `ctx.sessionPersistence` backend, so the target root and physical encoding remain Alpha's own.

One import call returns zero or one result for the selected Session — `imported`, `already-present`, or `refused` with its cause. An unreadable or corrupt selection does not import its siblings, and a repeated call for a complete selection adopts nothing. An interrupted copy resumes only when its metadata and stored events are an exact prefix of the validated source; conflicting or longer existing history is refused without modification. The operation never watches, polls, or synchronizes. `harnessSessionSources` lists the Agent session stores installed on the Host machine — Alpha's own store from the configured root, plus each foreign Agent whose marker directory is present — so a picker offers only what exists. The Client face is the `harnessSessionsImport` service: `listSessions()` reads the enumeration, and `importSessions()` imports the selection and re-pulls the Session list once the Host has published what it adopted.

When the source root is not a DeepSeek Harness tree, enumeration and import detect a foreign coding-agent format and convert only the selected Session into Alpha's current-format events: Codex (`sessions/YYYY/MM/DD/rollout-*.jsonl`), Claude Code (`projects/<project>/*.jsonl`), Gemini CLI (`.jsonl` append-only recordings and legacy `.json` snapshots under `tmp/<project>/chats`), OpenCode (current and legacy JSON session directories, plus read-only `opencode.db` and `opencode-next.db` SQLite stores), and Z.ai ZCode (the current SQLite store at `cli/db/db.sqlite`, opened read-only, and the legacy `v2/sessions/<workspaceHash>/<taskId>.json` snapshots). Detection keys off the root's directory structure, so the source root should be the tool's own data root (for Gemini CLI, its `tmp` directory; for OpenCode, its `XDG_DATA_HOME/opencode` directory or `~/.local/share/opencode`; for ZCode, the `.zcode` directory).

Enumeration attaches a best-effort local `title` to each selectable Session. Alpha reads a stored title or summary, falling back to the first human prompt; it never calls a model to name imported history. Title extraction is bounded and runs at most eight files at a time, and a missing or unreadable title leaves the source identity unchanged.

-----

<a id="configuration"></a>
## Configuration

| Field | Default | Meaning |
|---|---:|---|
| `nativeOpen` | platform-detected | Whether Session workspace paths can be handed to a native desktop opener |
| `harnessSessionsRoot` | official Harness home's `sessions` | Source sessions root the explicit Harness chat-history import reads |

The generated [configuration catalog](../../../docs/config-catalog.md#mutantcatdsh-api-session-controller) is the exhaustive source for accepted fields and their JSDoc.

-----

<a id="capabilities"></a>
## Capabilities

`session.capabilities` resolves a cold Session when necessary and reports the Advisor, Team, and Swarm runtimes mounted by its current Agent composition. The client hides unavailable controls and the Host rejects enabling an unavailable mode. Reads do not execute a turn.

<a id="model-experience"></a>
## Model Experience

None, as invoked Agent commands own any model-visible effect.

#### KV Cache effect

No direct effect; model requests remain owned by the Agent and LLM packages.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The image byte cap does not validate decoded dimensions or pixel count.
- Control baselines represent process-local state and therefore cannot reconstruct jobs after a Host restart.
- A failed follow resumption remains visible to the caller instead of retrying indefinitely.
- The raw browser upload is one streaming HTTP request without resumable offsets; a retry sends the file again from byte zero.
- File-reference completion uses the shared Agent lookup and can resume a cold Session; the `skills/list` catalog is the non-activating alternative for skill metadata.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. Every page and frame is checked against the addressed durable Session.
