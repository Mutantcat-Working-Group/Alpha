/** Shared durable advisor-mode schema and projection without a UI or Host runtime dependency. */

import { z as zod } from 'zod'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection/types'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@mutantcat/dsh-session/types'
import { SessionLogOffset as sessionLogOffset } from '@mutantcat/dsh-session/types'
import type { AdvisorSettings } from './types.ts'

export type { AdvisorModelSelection, AdvisorSettings } from './types.ts'

declare module '@mutantcat/cordis' {
  interface Context {
    /** Marker provided by the Agent-scoped advisor runtime. */
    advisorModeCapability: true
  }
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

/** Host-only fold state, including the fork-inheritance cut. */
export interface AdvisorModeProjectionState extends AdvisorSettings {
  /** Fork-inherited event prefix excluded from this Session's advisor configuration. */
  readonly inheritedEventCount: SessionLogOffset
}

const advisorModeStateSchema = zod.object({
  enabled: zod.boolean(),
  model: advisorModelProjectionSchema.optional(),
  inheritedEventCount: zod.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict() as unknown as zod.ZodType<AdvisorModeProjectionState>

const OFF: AdvisorSettings = Object.freeze({ enabled: false })
const wireCache = new WeakMap<AdvisorSettings, AdvisorSettings>()

function wireSettings(settings: AdvisorSettings): AdvisorSettings {
  const cached = wireCache.get(settings)
  if (cached !== undefined) return cached
  const value: AdvisorSettings = settings.model === undefined
    ? { enabled: settings.enabled }
    : { enabled: settings.enabled, model: settings.model }
  wireCache.set(settings, value)
  return value
}

/**
 * Fold the latest whole advisor configuration outside the fork-inherited
 * prefix. Subagent children retain the parent's advisor switch as part of
 * their inherited execution policy; ordinary forks start disabled.
 * @param state - state before the committed event.
 * @param event - committed Session event.
 * @returns the original state reference when the event does not change it.
 */
export function applyAdvisorModeEvent(
  state: AdvisorModeProjectionState,
  event: SessionEvent,
): AdvisorModeProjectionState {
  if (event.seq < state.inheritedEventCount) return state
  if (event.type !== 'advisor/mode') return state
  const { enabled, model } = event.data
  if (state.enabled === enabled
    && state.model?.provider === model?.provider
    && state.model?.model === model?.model
    && state.model?.reasoningEffort === model?.reasoningEffort) return state
  return {
    enabled,
    ...(model === undefined ? {} : { model }),
    inheritedEventCount: state.inheritedEventCount,
  }
}

/** Fold the latest whole advisor configuration; unconfigured Sessions start off. */
export const advisorModeProjectionDefinition = {
  key: 'advisorMode',
  stateSchema: advisorModeStateSchema,
  init: (header: SessionHeader, inheritedEventCount) => ({
    ...OFF,
    // Subagents inherit advisor policy; ordinary forks isolate it.
    inheritedEventCount: header.origin === 'subagent' ? sessionLogOffset(0) : inheritedEventCount,
  }),
  apply: applyAdvisorModeEvent,
  wire: {
    viewSchema: advisorModeProjectionSchema,
    view: wireSettings,
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'advisorMode', AdvisorModeProjectionState>

declare module '@mutantcat/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host fold state for Session-local advisor switch and advisor route. */
    advisorMode: AdvisorModeProjectionState
  }
  interface SessionProjectionMap {
    /** Session-local advisor switch and advisor route. */
    advisorMode: AdvisorSettings
  }
}
