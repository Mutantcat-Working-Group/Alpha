---
description: "Current-session Settings page for alpha: session-owned preferences and version-guarded AGENTS.md viewing and editing."
kind: "package-reference"
---

# @mutantcat/dsh-client-ui-settings-session

English | [中文](README.zh.md)

## Summary

The **Current session** Settings page contains preferences that belong to one conversation and an editor for `AGENTS.md` in that conversation's working directory. The navigation entry exists only while the main view has a selected, non-blank, non-subagent session. Feature packages contribute preferences through `settings.session.item`; advisor mode uses this slot.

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

Open Settings and select **Current session**. Feature preferences appear first, followed by the session's `AGENTS.md`. Markdown is the default view; **Source** and **Edit** open the raw text. **Save** writes the complete file, and **Reload** reads it again. A missing file shows **None** and offers creation without writing until the user saves.

The page uses the current session's workspace through `remote.workspaceFiles`; it does not receive a filesystem root from the browser. Mount it with the Settings shell, session adapter, locale runtime, and workspace-file Remote available.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The page registers one localized `settings.section` entry with id `session`, ordered after the other product pages, and declares the `settings.session.item` child slot. It subscribes to the current main-session binding and session list, registering the entry only for an available normal session. Session switching resets the editor's local draft and read state.

File content uses complete UTF-8 reads through `workspaceFiles.readAll`, bounded by the Host's configured complete-file limit. Writes use `createIfAbsent` for a missing file and `replaceIfVersion` for an existing one. A stale version preserves the local draft and requires an explicit reload; two sessions sharing one directory therefore cannot silently overwrite each other's changes. Missing files, invalid UTF-8, oversized files, and other Remote failures have separate states.

### Source map

| File | Role |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | Locale registration and session-following Settings entry |
| [`src/client/SessionSection.tsx`](src/client/SessionSection.tsx) | Preference slot, Markdown/source views, editor and guarded save |
| [`src/client/rpc.ts`](src/client/rpc.ts) | Bound workspace-file reads and writes |
| [`src/client/locales.ts`](src/client/locales.ts) | Chinese and English dictionaries |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Workspace files](../../api/workspace-files/README.md) owns complete reads, write intents, limits, and failure codes.
- [Model selection](../ui-model-selection/README.md) owns advisor mode and its `settings.session.item` contribution.
- [Settings](../ui-settings/README.md) declares the Settings slots.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package registers browser UI and reads or writes the user-requested file without contributing a prompt section, tool, or session event.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Complete reads are limited by the Host's `maxFileBytes`; oversized files are not truncated into an editable document.
- Saving replaces the complete file. A change elsewhere requires reload before another save.
- The page reads the canonical `AGENTS.md` filename in the session working directory, not arbitrary user-selected files.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. This browser package owns one conditional Settings registration and file-view state; it publishes no independent cross-plugin relationship.
