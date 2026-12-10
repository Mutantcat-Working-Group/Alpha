/** Web presentation fold joining transient Assistant frames to one durable v2 settlement. */

import type {
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
} from '../../types.ts'
import { expandAssistantStream } from '@mutantcat/dsh-llm/assistant-stream'
import type { AssistantStreamRecord, TimedStreamChunk } from '@mutantcat/dsh-llm/assistant-stream'
import type { LlmAttemptId } from '@mutantcat/dsh-llm/brand'
import type {
  SessionAssistantSettlementEntry,
  SessionEventLikeEntry,
  SessionLiveEventEntry,
  SessionTransientEventEntry,
} from '../contract/events.ts'

interface ActiveAttempt {
  readonly attemptId: LlmAttemptId
  readonly startedAfterSeq: number
  readonly turn: number
  readonly step: number
  nextIndex: number
}

type AssistantBoundary = Extract<
  SessionEventLikeEntry['event'],
  { readonly type: 'step/end' | 'turn/end' }
>

/** One Web publication decision from the assistant stream fold. */
export type ClientAssistantStreamResult =
  | { readonly type: 'publish'; readonly entry: SessionLiveEventEntry }
  | {
    readonly type: 'closure'
    readonly attemptId: LlmAttemptId
    readonly entry?: SessionAssistantSettlementEntry
    readonly boundary?: AssistantBoundary
  }
  | { readonly type: 'abandonment'; readonly attemptId: LlmAttemptId }
  | { readonly type: 'transient'; readonly entry: SessionTransientEventEntry }
  | { readonly type: 'rebaseline' }
  | undefined

/** Keeps transient Assistant presentation behind one settlement-aware interface. */
export class ClientAssistantStream {
  private activeAttempt: ActiveAttempt | undefined
  private publishedSeqs = new Set<number>()
  private durableCursor = -1
  private transientInGap = 0

  /**
   * Replace the durable Web window and adopt an optional reconnect baseline.
   * Baseline records this build cannot expand are skipped, so a stale or
   * foreign transient prefix never fails the durable window.
   * @param entries - durable entries in the replacement window.
   * @param baseline - compact prefix for an Assistant attempt that is still live.
   * @returns immediately visible durable entries plus reconstructed transient chunks.
   */
  replace(
    entries: readonly SessionEventLikeEntry[],
    baseline?: SessionAssistantStreamBaseline,
  ): readonly SessionEventLikeEntry[] {
    this.transientInGap = 0
    this.activeAttempt = undefined
    const opening = baseline?.activeAttempt
    if (opening !== undefined) {
      this.activeAttempt = {
        attemptId: opening.attemptId,
        startedAfterSeq: opening.startedAfterSeq,
        turn: opening.turn,
        step: opening.step,
        nextIndex: opening.nextIndex,
      }
    }
    if (opening !== undefined) {
      for (const entry of entries) {
        if (entry.type !== 'event') continue
        const closure = this.closureForDurable(entry)
        if (closure !== undefined) {
          this.activeAttempt = undefined
          break
        }
      }
    }
    const visible: SessionEventLikeEntry[] = [...entries]
    this.publishedSeqs = new Set(visible.map(entry => entry.event.seq))
    this.durableCursor = visible.reduce((cursor, entry) => Math.max(cursor, entry.event.seq), -1)
    if (opening !== undefined && this.activeAttempt !== undefined) {
      // The opening prefix is process-local presentation state written by the
      // Host's own accumulator, and one Web bundle can outlive the Host build it
      // was served beside. Expand one compact record at a time so a record this
      // build cannot read is dropped instead of failing the durable window it
      // is attached to; the settled message still publishes in full.
      let members = 0
      for (const record of opening.stream as unknown as readonly AssistantStreamRecord[]) {
        let expanded: readonly TimedStreamChunk[]
        try {
          expanded = expandAssistantStream([record])
        } catch {
          // An unreadable transient record is presentation state only.
          continue
        }
        for (const member of expanded) {
          if (members >= opening.nextIndex) break
          members += 1
          this.transientInGap += 1
          visible.push({
            type: 'transient',
            event: {
              type: 'assistant/live-chunk',
              seq: this.durableCursor + 1 - 1 / (this.transientInGap + 1),
              time: member.time,
              data: {
                attemptId: opening.attemptId,
                turn: opening.turn,
                step: opening.step,
                chunk: member.chunk,
              },
            },
          })
        }
        if (members >= opening.nextIndex) break
      }
    }
    return visible
  }

  /**
   * Accept one durable entry, closing an active attempt at its authoritative
   * settlement or Step/Turn boundary.
   * @param entry - newly followed durable entry.
   * @returns a publication decision, or `undefined` when no entry becomes visible.
   */
  acceptDurable(entry: SessionLiveEventEntry): ClientAssistantStreamResult {
    const event = entry.event
    this.durableCursor = Math.max(this.durableCursor, event.seq)
    this.transientInGap = 0
    if (assistantSettlementEntry(entry) !== undefined && this.publishedSeqs.has(event.seq)) {
      return { type: 'rebaseline' }
    }
    const closure = this.closureForDurable(entry)
    if (closure !== undefined) {
      if (closure.entry !== undefined) this.publishedSeqs.add(closure.entry.event.seq)
      if (closure.boundary !== undefined) this.publishedSeqs.add(closure.boundary.seq)
      this.activeAttempt = undefined
      return closure
    }
    return this.publish(entry)
  }

  /**
   * Fold one dense transient frame and release its named durable settlement.
   * @param frame - next Assistant stream frame received by the follow connection.
   * @returns a transient, publication, or rebaseline decision, or `undefined` when no entry becomes visible.
   */
  acceptFrame(frame: SessionAssistantStreamFrame): ClientAssistantStreamResult {
    switch (frame.type) {
      case 'start':
        if (this.activeAttempt !== undefined) return { type: 'rebaseline' }
        this.activeAttempt = {
          attemptId: frame.attemptId,
          startedAfterSeq: frame.startedAfterSeq,
          turn: frame.turn,
          step: frame.step,
          nextIndex: 0,
        }
        return undefined
      case 'chunk': {
        const attempt = this.activeAttempt
        // A controller mounted after the Host saw this attempt has no start
        // frame to reconstruct. Its durable settlement publishes directly;
        // ignore the transient suffix until the next known start.
        if (attempt === undefined || attempt.attemptId !== frame.attemptId) return undefined
        if (frame.index !== attempt.nextIndex) return { type: 'rebaseline' }
        attempt.nextIndex += 1
        this.transientInGap += 1
        return {
          type: 'transient',
          entry: {
            type: 'transient',
            event: {
              type: 'assistant/live-chunk',
              seq: this.durableCursor + 1 - 1 / (this.transientInGap + 1),
              time: frame.time,
              data: {
                attemptId: frame.attemptId,
                turn: attempt.turn,
                step: attempt.step,
                chunk: frame.chunk as never,
              },
            },
          },
        }
      }
      case 'end': {
        const attempt = this.activeAttempt
        if (attempt === undefined || attempt.attemptId !== frame.attemptId) {
          return undefined
        }
        this.activeAttempt = undefined
        if (frame.index !== attempt.nextIndex) return { type: 'rebaseline' }
        if (frame.outcome.kind === 'abandoned') {
          return { type: 'abandonment', attemptId: attempt.attemptId }
        }
        if (this.publishedSeqs.has(frame.outcome.seq)) return undefined
        return { type: 'rebaseline' }
      }
    }
  }

  private closureForDurable(entry: SessionLiveEventEntry): Extract<
    ClientAssistantStreamResult,
    { readonly type: 'closure' }
  > | undefined {
    const attempt = this.activeAttempt
    if (attempt === undefined) return undefined
    const event = entry.event
    if (event.seq <= attempt.startedAfterSeq) return undefined
    const settlement = assistantSettlementEntry(entry)
    if (settlement !== undefined && this.attemptForSettlement(settlement.event) !== undefined) {
      return { type: 'closure', attemptId: attempt.attemptId, entry: settlement }
    }
    if (event.type === 'step/end'
      && event.data.turn === attempt.turn
      && event.data.step === attempt.step) {
      return { type: 'closure', attemptId: attempt.attemptId, boundary: event }
    }
    if (event.type === 'turn/end' && event.data.turn === attempt.turn) {
      return { type: 'closure', attemptId: attempt.attemptId, boundary: event }
    }
    return undefined
  }

  private attemptForSettlement(
    event: SessionAssistantSettlementEntry['event'],
  ): ActiveAttempt | undefined {
    const attempt = this.activeAttempt
    if (attempt === undefined
      || (event.type === 'assistant/message' && event.surfaceOp !== 'append')
      || event.seq <= attempt.startedAfterSeq
      || attempt.turn !== event.data.turn
      || attempt.step !== event.data.step) return undefined
    return attempt
  }

  private publish(entry: SessionLiveEventEntry): ClientAssistantStreamResult {
    this.publishedSeqs.add(entry.event.seq)
    return { type: 'publish', entry }
  }
}

function assistantSettlementEntry(
  entry: SessionLiveEventEntry,
): SessionAssistantSettlementEntry | undefined {
  return entry.event.type === 'assistant/message' || entry.event.type === 'assistant/attempt'
    ? entry as SessionAssistantSettlementEntry
    : undefined
}
