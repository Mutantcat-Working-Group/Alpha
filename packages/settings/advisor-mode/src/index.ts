/** Shared advisor-mode settings schema without a UI or Host runtime dependency. */

import z from '@mutantcat/schemastery'

/** Settings namespace shared by the model picker and advisor tool. */
export const ADVISOR_SETTINGS_NAMESPACE = 'advisor-mode'

/** Field carrying the advisor mode switch. */
export const ADVISOR_MODE_FIELD = 'enabled'

/** Field carrying the advisor model route. */
export const ADVISOR_MODEL_FIELD = 'model'

/** Default for the advisor switch when no stored preference exists. */
export const DEFAULT_ADVISOR_MODE = false

/** Model route stored outside the Session execution selection. */
export interface AdvisorModelSelection {
  /** LLM provider id. */
  provider: string
  /** Provider-local model id. */
  model: string
  /** Optional adapter-owned reasoning effort. */
  reasoningEffort?: string
}

/** Durable advisor section. */
export interface AdvisorSettings {
  /** Whether advisor mode is enabled. */
  enabled: boolean
  /** Advisor route stored outside the Session execution selection. */
  model?: AdvisorModelSelection
}

/** Durable advisor schema and wire validation envelope. */
export const AdvisorSettingsSchema: z<AdvisorSettings> = z.object({
  [ADVISOR_MODE_FIELD]: z.boolean().default(DEFAULT_ADVISOR_MODE),
  [ADVISOR_MODEL_FIELD]: z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().required(false),
  }).required(false),
})
