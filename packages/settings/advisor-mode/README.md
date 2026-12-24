---
description: "Shared durable Session schema for the advisor switch and the advisor model route."
kind: "package-reference"
---

# @mutantcat/dsh-advisor-mode

English | [中文](README.zh.md)

## Summary

This package defines the advisor configuration stored in each Session's `advisor/mode` event and exposed through the `advisorMode` projection. It has no UI or Host runtime dependency. Host writers import `writeAdvisorMode` from `@mutantcat/dsh-advisor-mode/write` to serialize per-Session selections and flush durable storage; clients import shared advisor types from the browser-safe `@mutantcat/dsh-advisor-mode/types` entry and read the projection without importing Host services.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package

<a id="use-this-package"></a>

`enabled` defaults to false. `model` is optional and contains `provider`, `model`, and optional `reasoningEffort`. The advisor route is stored independently of the Session execution selection. `writeAdvisorMode` resolves each target against the latest committed configuration and appends only when the value changes. The Session Controller resolves the route when advisor mode is enabled and persists changes; disabling preserves the stored route without requiring it to resolve. When a saved reasoning effort is no longer supported by the selected model, enabling advisor mode discards that stale effort and persists the normalized route. Each Session starts with `{ enabled: false }` and restores the latest complete configuration from its log.

The Agent-scoped advisor runtime provides the `advisorModeCapability` marker. Clients use it to hide advisor controls when the selected Agent composition does not mount that runtime. The Session Controller also rejects enabling advisor mode through the Remote API when the marker is absent.

## Model Experience

None, as the schema package constructs no model input; the advisor tool owns the resulting `ask_advisor` schema.

#### KV Cache effect

Changing the advisor route affects later advisor calls without cancelling an active call. Enabling or disabling advisor mode changes the parent request when the advisor tool adds or removes its schema.

## Known Limitations and Deferred Work

- The schema validates field types, not whether a provider currently serves the route.
- Disabling advisor mode preserves its model route so re-enabling does not replace it with a changed executor.
- Disabling advisor mode does not validate or refresh its stored route, so a retired provider or model can still be persisted while disabled.

### Dev Note

<a id="dev-note"></a>

No invariant companion is published because the package owns only the Session schema and declarations, not an independent event stream or mutable runtime relation.
