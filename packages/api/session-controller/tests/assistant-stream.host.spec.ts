import { describe, expect, it } from 'vitest'
import { LlmAttemptId } from '@mutantcat/dsh-llm'
import { SessionSeq, type SessionEvent } from '@mutantcat/dsh-session'
import { SessionAssistantStreamAccumulator } from '../src/assistant-stream.ts'

function durable(
  type: string,
  seq: number,
  data: Record<string, unknown>,
): SessionEvent {
  return { type, seq: SessionSeq(seq), time: seq, data } as SessionEvent
}

describe('SessionAssistantStreamAccumulator', () => {
  it('replaces stale lifecycles, rejects frame gaps, and caches each baseline', () => {
    const accumulator = new SessionAssistantStreamAccumulator()
    const empty = accumulator.snapshot()
    expect(accumulator.snapshot()).toBe(empty)

    accumulator.accept({
      type: 'start', attemptId: LlmAttemptId('stale'), revision: 2, turn: 1, step: 1,
    }, -1)
    expect(accumulator.snapshot()).toEqual({ revision: 2 })

    accumulator.accept({
      type: 'start', attemptId: LlmAttemptId('current'), revision: 1, turn: 2, step: 3,
    }, SessionSeq(5))
    expect(accumulator.snapshot()).toMatchObject({
      revision: 1,
      activeAttempt: {
        attemptId: 'current', startedAfterSeq: 5, turn: 2, step: 3, nextIndex: 0, stream: [],
      },
    })

    accumulator.accept({
      type: 'chunk', attemptId: LlmAttemptId('other'), revision: 2, index: 0,
      time: 4, chunk: { type: 'text-delta', index: 0, text: 'lost' },
    }, SessionSeq(5))
    expect(accumulator.snapshot()).toEqual({ revision: 2 })

    accumulator.accept({
      type: 'start', attemptId: LlmAttemptId('settled'), revision: 3, turn: 2, step: 4,
    }, SessionSeq(8))
    accumulator.accept({
      type: 'chunk', attemptId: LlmAttemptId('settled'), revision: 4, index: 0,
      time: 5, chunk: { type: 'text-delta', index: 0, text: 'ok' },
    }, SessionSeq(8))
    const active = accumulator.snapshot()
    expect(active).toMatchObject({
      revision: 4,
      activeAttempt: {
        attemptId: 'settled', startedAfterSeq: 8, nextIndex: 1,
        stream: [{ type: 'text-chunks', time0: 5, index: 0, dt: [], texts: ['ok'] }],
      },
    })
    expect(accumulator.snapshot()).toBe(active)

    accumulator.accept({
      type: 'end', attemptId: LlmAttemptId('settled'), revision: 5, index: 1,
      outcome: { kind: 'abandoned' },
    }, SessionSeq(9))
    expect(accumulator.snapshot()).toEqual({ revision: 5 })
  })

  it('closes an active attempt on its durable settlement without changing frame revision', () => {
    const accumulator = new SessionAssistantStreamAccumulator()
    const attemptId = LlmAttemptId('settled')
    accumulator.accept({
      type: 'start', attemptId, revision: 1, turn: 1, step: 1,
    }, -1)
    expect(accumulator.snapshot()).toMatchObject({ revision: 1, activeAttempt: { attemptId } })

    accumulator.acceptDurable(durable('assistant/attempt', 0, { turn: 1, step: 1, stream: [] }))

    expect(accumulator.snapshot()).toEqual({ revision: 1 })
  })

  it('closes an active attempt on matching Step and Turn boundaries', () => {
    const step = new SessionAssistantStreamAccumulator()
    step.accept({ type: 'start', attemptId: LlmAttemptId('step'), revision: 1, turn: 1, step: 1 }, -1)
    step.acceptDurable(durable('step/end', 0, { turn: 1, step: 1 }))
    expect(step.snapshot()).toEqual({ revision: 1 })

    const turn = new SessionAssistantStreamAccumulator()
    turn.accept({ type: 'start', attemptId: LlmAttemptId('turn'), revision: 1, turn: 1, step: 1 }, -1)
    turn.acceptDurable(durable('turn/end', 0, { turn: 1, reason: { kind: 'completed' } }))
    expect(turn.snapshot()).toEqual({ revision: 1 })
  })

  it('keeps the active attempt for nonmatching durable events', () => {
    const accumulator = new SessionAssistantStreamAccumulator()
    const attemptId = LlmAttemptId('current')
    accumulator.accept({
      type: 'start', attemptId, revision: 1, turn: 1, step: 1,
    }, -1)

    for (const event of [
      durable('assistant/attempt', 0, { turn: 2, step: 1, stream: [] }),
      durable('assistant/attempt', 1, { turn: 1, step: 2, stream: [] }),
      durable('step/end', 2, { turn: 1, step: 2 }),
      durable('turn/end', 3, { turn: 2, reason: { kind: 'completed' } }),
    ]) {
      accumulator.acceptDurable(event)
      expect(accumulator.snapshot()).toMatchObject({ revision: 1, activeAttempt: { attemptId } })
    }
  })
})
