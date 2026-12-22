---
description: "Browser-safe durable per-Session Team/Swarm selection and projection."
kind: "package-reference"
---

# @mutantcat/dsh-collaboration-mode

English | [中文](README.zh.md)

## Summary

Durable per-Session Team/Swarm selection. The package defines the `collaboration/mode` event and the client-visible `collaborationMode` projection without depending on UI or Host runtime code.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package

The mode is one of `off`, `team`, or `swarm`, so Team and Swarm cannot be enabled together. The fold ignores events inherited by an ordinary fork and accepts legacy `swarm/mode` events as a compatibility fallback.

Host writers import `writeCollaborationMode` from `@mutantcat/dsh-collaboration-mode/write` to serialize per-Session selections and flush durable storage. Clients read the `collaborationMode` projection without importing Host services.

The Agent-scoped Team and Swarm runtimes provide the `teamModeCapability` and `swarmModeCapability` markers. Clients use them to hide collaboration controls when the selected Agent composition does not mount those runtimes. The Session Controller applies the same markers to remote mode changes and rejects enabling an unavailable mode.

## Understand the implementation

The durable event replaces the complete mode. `writeCollaborationMode` resolves the target against the latest committed mode and appends only when changed. Remote writers first require `SessionPersistence.flushSession()` to confirm an active durable writer, then await `session/flush` listeners; a backend without an active writer cannot acknowledge the change.

No runtime invariant companion is published: the projection folds one authoritative event stream, and its writer derives every append from that same committed state rather than maintaining a second observation.

## Dev Note

None.

## Model Experience

Indirectly, through the mode consumed by the Team and Swarm plugins: this package stores the selection, while those plugins own tool schemas and prompt guidance. Turning either mode off preserves independent model and advisor settings.

#### KV Cache effect

Switching modes changes the tool schemas and policy on the next request without cancelling an active turn; unchanged modes preserve the request prefix.

## Known Limitations and Deferred Work

- The package stores the selection but does not enforce provider or model capabilities; the owning collaboration plugin does that.
