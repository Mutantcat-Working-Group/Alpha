/** Host-only serialized collaboration-mode writes and durability barrier. */

import type { Session } from '@mutantcat/dsh-session'
import { collaborationModeState } from './index.ts'
import type { CollaborationMode, CollaborationModeProjectionState } from './index.ts'

const serializers = new WeakMap<Session, Promise<unknown>>()

/** Minimal Session projection reader used by serialized mode writes. */
export interface CollaborationModeReader {
  /**
   * Read the current committed collaboration-mode state for one Session.
   * @param session - exact Session whose projection is read.
   * @returns the hosted projection state when registered.
   */
  stateOf(session: Session, key: 'collaborationMode'): CollaborationModeProjectionState | undefined
}

/** Result of one serialized collaboration-mode selection. */
export interface CollaborationModeSelection {
  /** Mode observed after the selection and durability barrier. */
  readonly mode: CollaborationMode
  /** Whether this operation appended a new mode event. */
  readonly changed: boolean
  /** Whether the Session persistence backend and flush listeners confirmed the write. */
  readonly participated: boolean
}

/**
 * Serialize collaboration-mode writes per Session and resolve the target from
 * the latest committed projection inside the queue. An unchanged selection
 * still flushes so callers retain the same durability barrier.
 * @param session - exact live Session owning the durable mode.
 * @param sessions - Session registry whose `flush` owns durability.
 * @param projections - registered collaboration-mode projection reader.
 * @param select - computes the desired mode from the current committed mode.
 * @returns the resulting mode, change fact, and flush participation.
 */
export async function writeCollaborationMode(
  session: Session,
  sessions: { flush(session: Session): Promise<boolean> },
  projections: CollaborationModeReader,
  select: (current: CollaborationMode) => CollaborationMode,
): Promise<CollaborationModeSelection> {
  const previous = serializers.get(session) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(async () => {
    const current = collaborationModeState(session, projections)
    const next = select(current)
    if (next !== current) session.appendIgnorable('collaboration/mode', { mode: next })
    const participated = await sessions.flush(session)
    return { mode: next, changed: next !== current, participated }
  })
  serializers.set(session, operation)
  try {
    return await operation
  } finally {
    if (serializers.get(session) === operation) serializers.delete(session)
  }
}
