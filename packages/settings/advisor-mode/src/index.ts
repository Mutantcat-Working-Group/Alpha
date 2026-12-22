/** Shared durable advisor-mode schema and projection without a UI or Host runtime dependency. */

import { z as zod } from 'zod'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection/types'
import type {} from '@mutantcat/dsh-session/types'

declare module '@mutantcat/cordis' {
  interface Context {
    /** Marker provided by the Agent-scoped advisor runtime. */
    advisorModeCapability: true
  }
}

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

const advisorModelProjectionSchema = zod.object({
  provider: zod.string().min(1),
  model: zod.string().min(1),
  reasoningEffort: zod.string().min(1).optional(),
}).strict()

const advisorModeProjectionSchema = zod.object({
  enabled: zod.boolean(),
  model: advisorModelProjectionSchema.optional(),
}).strict() as unknown as zod.ZodType<AdvisorSettings>

/** Fold the latest whole advisor configuration; unconfigured Sessions start off. */
export const advisorModeProjectionDefinition = {
  key: 'advisorMode',
  stateSchema: advisorModeProjectionSchema,
  init: () => ({ enabled: false }),
  apply: (state, event) => event.type === 'advisor/mode' ? event.data : state,
  wire: {
    viewSchema: advisorModeProjectionSchema,
    view: (state: AdvisorSettings) => state,
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'advisorMode', AdvisorSettings>

declare module '@mutantcat/dsh-session/types' {
  interface SessionEventMap {
    /** Complete replacement of this Session's advisor configuration. */
    'advisor/mode': AdvisorSettings
  }
}

declare module '@mutantcat/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Session-local advisor switch and advisor route. */
    advisorMode: AdvisorSettings
  }
  interface SessionProjectionMap {
    /** Session-local advisor switch and advisor route. */
    advisorMode: AdvisorSettings
  }
}
