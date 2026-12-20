/**
 * Sanitize a persisted model selection before it becomes request configuration.
 *
 * Stored selections outlive model catalogs: a provider may stop advertising a
 * reasoning effort after an upgrade or a model switch. Request validation in
 * {@link LlmRuntime.resolveCallConfig} stays strict, while entry points that
 * consume a saved selection can drop only an effort the exact model no longer
 * advertises. Metadata lookup failures leave the selection unchanged so the
 * real provider failure remains visible.
 *
 * @module @mutantcat/dsh-llm/model-selection
 */

import { ReasoningEffortId } from './brand.ts'
import type { LlmCallConfig } from './call-config.ts'
import type { LlmRuntime } from './index.ts'

/** Provider/model route plus the optional selection controls persisted with it. */
export interface SelectableModelConfig {
  /** Registered provider route. */
  readonly provider: string
  /** Provider-owned model id. */
  readonly model: string
  /** Persisted adapter-owned reasoning effort, if any. */
  readonly reasoningEffort?: string
}

/**
 * Remove a saved reasoning effort the exact model no longer advertises.
 *
 * The stored selection object is never mutated. When the model supports no
 * reasoning or does not list the requested effort, the returned config omits
 * only `reasoningEffort`. If exact-model metadata cannot be resolved, the
 * original selection is retained so request validation remains the source of
 * the failure.
 *
 * @param llm - Host LLM runtime owning exact-model metadata resolution.
 * @param selection - persisted provider/model route and optional effort.
 * @param signal - optional cancellation for the metadata lookup.
 * @returns a detached call config safe for the current model capability.
 */
export async function sanitizeModelSelection(
  llm: Pick<LlmRuntime, 'resolveModelInfo'>,
  selection: SelectableModelConfig,
  signal?: AbortSignal,
): Promise<LlmCallConfig> {
  const base: LlmCallConfig = {
    provider: selection.provider,
    model: selection.model,
  }
  if (selection.reasoningEffort === undefined) return base
  const effort = ReasoningEffortId(selection.reasoningEffort)
  try {
    const info = await llm.resolveModelInfo(selection.provider, selection.model, signal)
    signal?.throwIfAborted()
    if (info.reasoning?.efforts.some(level => level.id === effort) === true) {
      return { ...base, reasoningEffort: effort }
    }
    return base
  } catch (_metadataUnavailable) {
    if (signal?.aborted === true) {
      signal.throwIfAborted()
    }
    return { ...base, reasoningEffort: effort }
  }
}
