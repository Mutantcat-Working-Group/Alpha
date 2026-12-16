---
description: "Import-sessions Settings page for the alpha web client: choose an installed Agent, select one of its sessions, and import only that session."
kind: "package-reference"
---

# @mutantcat/dsh-client-ui-settings-import-sessions

English | [中文](README.zh.md)

## Summary

The **Import sessions** Settings page brings one session from another Agent into Alpha. Opening the page asks the Host which Agent session stores this machine has installed and lists them in one dropdown, Alpha's own store first, so only detected installations appear. After choosing an Agent, select one of its sessions and press **Import**. The result row reports that selection as imported, already present, or refused with the Host's reason. Nothing is imported until the button is pressed: there is no watcher, no polling, and no background sync.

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

Open Settings and select **Import sessions**, pick the Agent whose history you want, select one session, then press **Import**. Mount `@mutantcat/dsh-client-ui-settings-import-sessions` in a Web composition that already provides the settings shell, the locale runtime, and a plugin publishing the `harnessSessionsImport` service; the page registers its own navigation entry and needs no configuration of its own.

### Choosing the source Agent

The dropdown names the Agent session stores installed on the machine the Host runs on, discovered under the user's home directory. Alpha's own entry reads the deployment-configured Harness sessions root, which defaults to the official DeepSeek Harness home's `sessions` directory, so a configured root outside that default stays the one this import opens. The foreign entries cover Codex's `~/.codex`, Claude Code's `~/.claude/projects`, Gemini CLI's `~/.gemini/tmp` (or `GEMINI_CLI_HOME/tmp`), OpenCode's `XDG_DATA_HOME/opencode` or `~/.local/share/opencode`, and ZCode's `~/.zcode`. Each appears only while its installation is present, so a store that is not installed is never offered. The page is read-only over every store it opens: it copies what it adopts into Alpha's own store and never moves, rewrites, or deletes anything there.

### Choosing the source session

The second dropdown lists the Sessions found under the selected Agent. Each option shows the locally recorded title or summary, falling back to the first human prompt and then the native identity or filename. Title reading is bounded and uses no model. The Import button stays disabled until exactly one Session is selected. Sessions from a shared store remain distinct through their native identities even when their titles match, so two rows in the same SQLite database cannot be confused.

### Reading the results

The result row names the selected session by its Alpha identifier when it was adopted, or by its source path when it was refused, and shows one of three statuses. **Imported** means this call copied it into Alpha. **Already present** means the session's identity is already in Alpha's store, so this call left it untouched. **Refused** means the selected session could not be read or validated; the Host's reason appears on the row and no sibling session is imported. The page re-pulls the Session list after a successful call, so an adopted session appears in navigation without a manual refresh.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The page is one localized `settings.section` contribution with id `import-sessions` ordered right after the archived-sessions page; the Settings shell owns the navigation entry, the modal, and the mounted section, so none of that chrome lives here.

### Registration and data sources

`apply()` registers the locale namespace, binds it, and uses `ctx.slots.inject()` to contribute the section, so a late or restored slot declaration still reaches it. The registration closes over `ctx.harnessSessionsImport`: `sessionSources()` lists the installed Agents and the root each one reads, `listSessions()` enumerates the selected root's Sessions, and `importSessions()` imports the selection and refreshes the Session list. The page owns no store, no transport, and no refresh logic of its own; it holds the discovered Agents, the picked root and Session, the in-flight state, and the last result as component-local state.

### Failure handling

A rejected discovery or Session-list read renders the failure message and leaves Import disabled until a readable list is available. A rejected import call renders the failure message and returns the page to an idle, usable state, so the user can pick another Agent or Session and try again. A selected-session refusal is data, not an error: it arrives inside the successful result and imports no other Session.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Host loader entry: the page is browser-only, so the plugin body is empty |
| [`src/client/index.ts`](src/client/index.ts) | Browser plugin: locale namespace, section registration, injected discovery and import calls |
| [`src/client/ImportSessionsSection.tsx`](src/client/ImportSessionsSection.tsx) | The page component: source-Agent and source-Session dropdowns, Import action, progress, result rows |
| [`src/client/locales.ts`](src/client/locales.ts) | Chinese and English dictionaries for every visible and accessible string |
| [`src/client/ImportSessionsSection.module.css`](src/client/ImportSessionsSection.module.css) | Page styles |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

These pages cover the operation behind the button, the store it writes to, and the format it migrates from.

- [Session Controller](../../api/session-controller/README.md) — the `session.harnessSessionList`, `session.importHarnessSessions`, and `session.harnessSessionSources` Remotes, the `harnessSessionsRoot` Config field, and the client `harnessSessionsImport` face this page reads.
- [session-persistence-jsonl](../../session/session-persistence-jsonl/README.md) — the read-only foreign sessions-root reader that discovers and restores source generations.
- [Session subsystem](../../../docs/subsystems/session.md) — the durable Session store the adopted sessions land in.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define how this page adopts history; they are current package constraints.

- **The import runs only when the user asks** — the page never watches, polls, or synchronizes the source directory, so a Harness session written after enumeration needs another explicit Import.
- **One call imports one selected Session** — an unreadable or corrupt selection is refused with the Host's reason, and no sibling Session is imported.
- **The source directory is never modified** — Alpha copies what it adopts, so archiving, deleting, or re-formatting the source remains entirely the Harness installation's concern.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. A browser-side settings page that registers one localized `settings.section` contribution and its locale namespace; it emits no Cordis events and owns no cross-plugin mutable relation.
