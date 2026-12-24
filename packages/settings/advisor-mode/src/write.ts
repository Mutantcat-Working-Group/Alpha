/** Host-only serialized advisor-mode writes and durability barrier. */

import type { Session } from '@mutantcat/dsh-session'
import type { AdvisorModeProjectionState, AdvisorSettings } from './index.ts'

const serializers = new WeakMap<Session, Promise<unknown>>()

/** Minimal Session projection reader used by serialized advisor writes. */
export interface AdvisorModeReader {
  /**
   * Read the current committed advisor configuration for one Session.
   * @param session - exact Session whose projection is read.
   * @param key - advisor projection key.
   * @returns the hosted advisor configuration when registered.
   */
  stateOf(session: Session, key: 'advisorMode'): AdvisorModeProjectionState | undefined
}

/** Result of one serialized advisor-mode selection. */
export interface AdvisorModeSelection {
  /** Advisor configuration observed after the selection and durability barrier. */
  readonly settings: AdvisorSettings
  /** Whether this operation appended a new advisor-mode event. */
  readonly changed: boolean
  /** Whether Session persistence and flush listeners confirmed the write. */
  readonly participated: boolean
}

/**
 * Serialize advisor-mode writes per Session and resolve the target from the
 * latest committed projection inside the queue. An unchanged selection still
 * flushes so callers retain the same durability barrier.
 * @param session - exact live Session owning the durable advisor configuration.
 * @param sessions - Session registry whose `flush` owns durability listeners.
 * @param projections - registered advisor-mode projection reader.
 * @param select - computes the desired configuration from the current committed one.
 * @returns the resulting configuration, change fact, and flush participation.
 */
export async function writeAdvisorMode(
  session: Session,
  sessions: { flush(session: Session): Promise<boolean> },
  projections: AdvisorModeReader,
  select: (current: AdvisorSettings) => AdvisorSettings,
): Promise<AdvisorModeSelection> {
  const previous = serializers.get(session) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(async () => {
    const current = advisorSettings(projections.stateOf(session, 'advisorMode'))
    const next = select(current)
    if (!sameAdvisorSettings(current, next)) session.appendIgnorable('advisor/mode', next)
    const participated = await sessions.flush(session)
    return { settings: next, changed: !sameAdvisorSettings(current, next), participated }
  })
  serializers.set(session, operation)
  try {
    return await operation
  } finally {
    if (serializers.get(session) === operation) serializers.delete(session)
  }
}

/**
 * Reduce a hosted projection state to the durable advisor fields.
 * @param state - hosted projection state, or undefined when unregistered.
 * @returns the complete advisor configuration without host-only fields.
 */
export function advisorSettings(state: AdvisorModeProjectionState | undefined): AdvisorSettings {
  if (state === undefined) return { enabled: false }
  return state.model === undefined
    ? { enabled: state.enabled }
    : { enabled: state.enabled, model: state.model }
}

/**
 * Compare two complete advisor configurations.
 * @param left - first configuration.
 * @param right - second configuration.
 * @returns whether both carry the same switch and optional route.
 */
export function sameAdvisorSettings(left: AdvisorSettings, right: AdvisorSettings): boolean {
  return left === right || (
    left.enabled === right.enabled
    && left.model?.provider === right.model?.provider
    && left.model?.model === right.model?.model
    && left.model?.reasoningEffort === right.model?.reasoningEffort
  )
}
