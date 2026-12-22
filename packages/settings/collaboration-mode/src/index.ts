/** Shared durable collaboration mode and its Session projection. */

import { z as zod } from 'zod'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection/types'
import type { SessionEvent, SessionLogOffset } from '@mutantcat/dsh-session/types'
import type { CollaborationMode, CollaborationModeProjection } from './types.ts'

declare module '@mutantcat/cordis' {
  interface Context {
    /** Marker provided by the Agent-scoped Agent Teams runtime. */
    teamModeCapability: true
    /** Marker provided by the Agent-scoped Swarm runtime. */
    swarmModeCapability: true
  }
}

export type { CollaborationMode, CollaborationModeProjection } from './types.ts'

/** Host-only fold state, including the fork-inheritance cut. */
export interface CollaborationModeProjectionState extends CollaborationModeProjection {
  /** Fork-inherited event prefix excluded from this Session's mode. */
  readonly inheritedEventCount: SessionLogOffset
}

const collaborationModeSchema = zod.object({
  mode: zod.enum(['off', 'team', 'swarm']),
}).strict() as unknown as zod.ZodType<CollaborationModeProjection>

const collaborationModeStateSchema = zod.object({
  mode: zod.enum(['off', 'team', 'swarm']),
  inheritedEventCount: zod.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict() as unknown as zod.ZodType<CollaborationModeProjectionState>

const OFF: CollaborationModeProjection = Object.freeze({ mode: 'off' })
const TEAM: CollaborationModeProjection = Object.freeze({ mode: 'team' })
const SWARM: CollaborationModeProjection = Object.freeze({ mode: 'swarm' })
/**
 * Read one Session's collaboration mode from its live projection state.
 * @param session - Session whose projection is read.
 * @param projections - registered Session projection reader.
 * @returns the committed mode, or `off` when no mode event exists.
 */
export function collaborationModeState(
  session: object,
  projections: { stateOf(session: object, key: 'collaborationMode'): CollaborationModeProjectionState | undefined },
): CollaborationMode {
  return projections.stateOf(session, 'collaborationMode')?.mode ?? 'off'
}

/** Stable wire value for one collaboration mode. */
function wireMode(mode: CollaborationMode): CollaborationModeProjection {
  switch (mode) {
    case 'off': return OFF
    case 'team': return TEAM
    case 'swarm': return SWARM
    default: throw new Error(`unsupported collaboration mode ${String(mode)}`)
  }
}

declare module '@mutantcat/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host fold state for Session-local Team/Swarm selection. */
    collaborationMode: CollaborationModeProjectionState
  }
  interface SessionProjectionMap {
    /** Session-local Team/Swarm selection. */
    collaborationMode: CollaborationModeProjection
  }
}

/**
 * Fold the newest collaboration-mode event outside the fork-inherited prefix.
 * The legacy `swarm/mode` event is accepted as a fallback so existing Session
 * logs and older clients keep the same Swarm behavior.
 * @param state - state before the committed event.
 * @param event - committed Session event.
 * @returns the original state reference when the event does not change it.
 */
export function applyCollaborationModeEvent(
  state: CollaborationModeProjectionState,
  event: SessionEvent,
): CollaborationModeProjectionState {
  if (event.seq < state.inheritedEventCount) return state
  if (event.type === 'collaboration/mode') {
    return state.mode === event.data.mode ? state : { ...state, mode: event.data.mode }
  }
  if (event.type === 'swarm/mode') {
    const next: CollaborationMode = event.data.active
      ? 'swarm'
      : state.mode === 'swarm' ? 'off' : state.mode
    return state.mode === next ? state : { ...state, mode: next }
  }
  return state
}

/**
 * Collaboration-mode Session projection shared by Host services and browser UI.
 * Ordinary forks do not inherit the parent's Team/Swarm selection.
 */
export const collaborationModeProjectionDefinition = {
  key: 'collaborationMode',
  stateSchema: collaborationModeStateSchema,
  init: (_header, inheritedEventCount) => ({ ...OFF, inheritedEventCount }),
  apply: applyCollaborationModeEvent,
  wire: {
    viewSchema: collaborationModeSchema,
    view: (state: CollaborationModeProjection) => wireMode(state.mode),
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'collaborationMode', CollaborationModeProjectionState>
