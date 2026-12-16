---
description: "Shared durable settings schema for the advisor switch and the advisor model route."
kind: "package-reference"
---

# @mutantcat/dsh-advisor-mode

English | [中文](README.zh.md)

## Summary

This package defines the `advisor-mode` namespace shared by the model picker and advisor tool. It has no UI or Host runtime dependency.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package

<a id="use-this-package"></a>

`enabled` defaults to false. `model` is optional and contains `provider`, `model`, and optional `reasoningEffort`. The advisor route is stored independently of the Session execution selection. `@mutantcat/dsh-advisor` registers the schema with the settings provider.

## Model Experience

None, as the schema package constructs no model input; the advisor tool owns the resulting `ask_advisor` schema.

#### KV Cache effect

Changing these settings affects the parent request only when the advisor tool adds or removes its schema.

## Known Limitations and Deferred Work

- The schema validates field types, not whether a provider currently serves the route.
- The package does not migrate or clear a stored advisor model when the switch is disabled.

### Dev Note

<a id="dev-note"></a>

No invariant companion is published because the package owns only a settings schema and no independent event stream or mutable runtime relation.
