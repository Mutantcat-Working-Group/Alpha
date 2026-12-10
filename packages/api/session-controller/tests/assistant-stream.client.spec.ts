import { describe, expect, it } from 'vitest'
import { LlmAttemptId, createAssistantMessage } from '@mutantcat/dsh-llm'
import { SessionSeq, type SessionEvent } from '@mutantcat/dsh-session'
import type {
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
} from '../src/types.ts'
import { ClientAssistantStream } from '../src/client/sessions/assistant-stream.ts'
import type { SessionLiveEventEntry } from '../src/client/contract/events.ts'

const ATTEMPT = LlmAttemptId('session:1')

function entry(event: SessionEvent): SessionLiveEventEntry {
  return { type: 'event', event }
}

function ordinary(seq: number): SessionLiveEventEntry {
  return entry({ type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn: 1 } })
}

function attemptEvent(seq: number, turn = 1, step = 1): SessionLiveEventEntry {
  return entry({
    type: 'assistant/attempt',
    seq: SessionSeq(seq),
    time: seq,
    data: { turn, step, stream: [] },
  })
}

function stepEnd(seq: number, turn = 1, step = 1): SessionLiveEventEntry {
  return entry({ type: 'step/end', seq: SessionSeq(seq), time: seq, data: { turn, step } })
}

function turnEnd(seq: number, turn = 1): SessionLiveEventEntry {
  return entry({
    type: 'turn/end',
    seq: SessionSeq(seq),
    time: seq,
    data: { turn, reason: { kind: 'completed' } },
  })
}

function messageEvent(
  seq: number,
  turn = 1,
  step = 1,
  surfaceOp: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number } = 'append',
): SessionLiveEventEntry {
  return entry({
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: seq,
    data: {
      turn,
      step,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'done' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    },
    surfaceOp: surfaceOp === 'append'
      ? surfaceOp
      : { ...surfaceOp, startSeq: SessionSeq(surfaceOp.startSeq), endSeq: SessionSeq(surfaceOp.endSeq) },
  })
}

function start(
  attemptId = ATTEMPT,
  startedAfterSeq = -1,
): SessionAssistantStreamFrame {
  return {
    type: 'start', attemptId, revision: 1,
    startedAfterSeq: startedAfterSeq === -1 ? -1 : SessionSeq(startedAfterSeq),
    turn: 1, step: 1,
  }
}

function chunkFrame(
  index: number,
  attemptId = ATTEMPT,
): SessionAssistantStreamFrame {
  return {
    type: 'chunk', attemptId, revision: index + 2, index, time: 20 + index,
    chunk: { type: 'text-delta', index: 0, text: `chunk-${index}` },
  }
}

function end(
  index: number,
  outcome: Extract<SessionAssistantStreamFrame, { type: 'end' }>['outcome'],
  attemptId = ATTEMPT,
): SessionAssistantStreamFrame {
  return { type: 'end', attemptId, revision: index + 2, index, outcome }
}

function baseline(nextIndex = 1): SessionAssistantStreamBaseline {
  return {
    revision: nextIndex + 1,
    activeAttempt: {
      attemptId: ATTEMPT,
      startedAfterSeq: -1,
      turn: 1,
      step: 1,
      nextIndex,
      stream: [
        { type: 'chunk', time: 20, chunk: { type: 'text-delta', index: 0, text: 'first' } },
        { type: 'chunk', time: 21, chunk: { type: 'text-delta', index: 0, text: 'second' } },
      ],
    },
  }
}

function opened(): ClientAssistantStream {
  const stream = new ClientAssistantStream()
  expect(stream.acceptFrame(start())).toBeUndefined()
  return stream
}

describe('ClientAssistantStream', () => {
  it('replaces the durable window and reconstructs only the baseline prefix', () => {
    const stream = new ClientAssistantStream()
    const durable = ordinary(4)
    const visible = stream.replace([durable], baseline(1))

    expect(visible[0]).toBe(durable)
    expect(visible).toHaveLength(2)
    const reconstructed = visible[1]
    if (reconstructed?.type !== 'transient') throw new Error('expected reconstructed transient chunk')
    expect(reconstructed.event.type).toBe('assistant/live-chunk')
    expect(reconstructed.event.seq).toBe(4.5)
    expect(reconstructed.event.time).toBe(20)

    expect(stream.replace([], baseline(3))).toHaveLength(2)
    expect(stream.replace([])).toEqual([])
  })

  it('drops a transient record this build cannot expand instead of failing the window', () => {
    const stream = new ClientAssistantStream()
    const durable = ordinary(4)
    const readable = baseline(1)
    const attempt = readable.activeAttempt
    if (attempt === undefined) throw new Error('expected an active attempt')
    const unreadable: SessionAssistantStreamBaseline = {
      ...readable,
      activeAttempt: {
        ...attempt,
        // A record kind this build does not know, as a newer writer would store it.
        stream: [{ type: 'record-from-a-newer-build', time: 30 }],
      },
    }

    const visible = stream.replace([durable], unreadable)

    expect(visible).toHaveLength(1)
    expect(visible[0]).toBe(durable)
  })

  it('passes through durable events not owned by the active attempt', () => {
    const stream = new ClientAssistantStream()
    stream.acceptFrame(start(ATTEMPT, 1))
    for (const durable of [
      ordinary(1),
      messageEvent(2, 1, 1, { op: 'replace', startSeq: 0, endSeq: 0 }),
      attemptEvent(0),
      attemptEvent(3, 2, 1),
      attemptEvent(4, 1, 2),
    ]) {
      expect(stream.acceptDurable(durable)).toEqual({ type: 'publish', entry: durable })
    }
    expect(stream.acceptDurable(stepEnd(5))).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), boundary: stepEnd(5).event,
    })
  })

  it('publishes one owned settlement immediately and ignores its late end frame', () => {
    const duplicate = opened()
    const durable = messageEvent(2)
    expect(duplicate.acceptDurable(durable)).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), entry: durable,
    })
    expect(duplicate.acceptFrame(chunkFrame(0))).toBeUndefined()
    expect(duplicate.acceptFrame(end(1, {
      kind: 'committed', eventType: 'assistant/message', seq: 2,
    }))).toBeUndefined()
  })

  it('rebases duplicate durable settlements and active starts, but accepts a start after closure', () => {
    const duplicate = opened()
    const durable = attemptEvent(2)
    expect(duplicate.acceptDurable(durable)).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), entry: durable,
    })
    expect(duplicate.acceptDurable(durable)).toEqual({ type: 'rebaseline' })
    expect(duplicate.acceptFrame(start(LlmAttemptId('session:2')))).toBeUndefined()

    const active = opened()
    expect(active.acceptFrame(start(LlmAttemptId('session:3')))).toEqual({ type: 'rebaseline' })
  })

  it('closes immediately on matching Step and Turn boundaries', () => {
    const step = opened()
    const stepBoundary = stepEnd(2)
    expect(step.acceptDurable(stepBoundary)).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), boundary: stepBoundary.event,
    })
    expect(step.acceptFrame(end(0, { kind: 'abandoned' }))).toBeUndefined()

    const turn = opened()
    const turnBoundary = turnEnd(2)
    expect(turn.acceptDurable(turnBoundary)).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), boundary: turnBoundary.event,
    })
  })

  it('does not reconstruct an opening baseline after its closure is in the replacement window', () => {
    const step = new ClientAssistantStream()
    expect(step.replace([ordinary(1), stepEnd(2)], baseline(1))).toEqual([ordinary(1), stepEnd(2)])

    const turn = new ClientAssistantStream()
    expect(turn.replace([ordinary(1), turnEnd(2)], baseline(1))).toEqual([ordinary(1), turnEnd(2)])

    const clean = new ClientAssistantStream()
    expect(clean.acceptFrame(start())).toBeUndefined()
  })

  it('falls back to durable settlement for frames from an unknown attempt', () => {
    const stream = new ClientAssistantStream()
    const unknown = LlmAttemptId('session:unknown')
    expect(stream.acceptFrame(chunkFrame(0, unknown))).toBeUndefined()
    expect(stream.acceptFrame(end(0, { kind: 'abandoned' }, unknown))).toBeUndefined()
    const durable = attemptEvent(2)
    expect(stream.acceptDurable(durable)).toEqual({ type: 'publish', entry: durable })

    const known = opened()
    expect(known.acceptFrame(chunkFrame(0, unknown))).toBeUndefined()
    expect(known.acceptFrame(end(0, { kind: 'abandoned' }, unknown))).toBeUndefined()
  })

  it('rebaselines known attempts on chunk or terminal index mismatch', () => {
    const chunkMismatch = opened()
    expect(chunkMismatch.acceptFrame(chunkFrame(1))).toEqual({ type: 'rebaseline' })

    const endMismatch = opened()
    expect(endMismatch.acceptFrame(end(1, { kind: 'abandoned' }))).toEqual({ type: 'rebaseline' })
  })

  it('settles abandonment when no durable settlement closed the attempt first', () => {
    const empty = opened()
    expect(empty.acceptFrame(end(0, { kind: 'abandoned' }))).toEqual({
      type: 'abandonment',
      attemptId: String(ATTEMPT),
    })

    const settled = opened()
    expect(settled.acceptDurable(attemptEvent(2))).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), entry: attemptEvent(2),
    })
    expect(settled.acceptFrame(end(0, { kind: 'abandoned' }))).toBeUndefined()
  })

  it('ignores committed outcomes already published and rebaselines missing outcomes', () => {
    const published = new ClientAssistantStream()
    published.replace([attemptEvent(2)], baseline(0))
    expect(published.acceptFrame(end(0, {
      kind: 'committed', eventType: 'assistant/attempt', seq: 2,
    }))).toBeUndefined()

    const missing = opened()
    expect(missing.acceptFrame(end(0, {
      kind: 'committed', eventType: 'assistant/attempt', seq: 2,
    }))).toEqual({ type: 'rebaseline' })

    const wrongType = opened()
    const durable = messageEvent(2)
    expect(wrongType.acceptDurable(durable)).toEqual({
      type: 'closure', attemptId: String(ATTEMPT), entry: durable,
    })
    expect(wrongType.acceptFrame(end(0, {
      kind: 'committed', eventType: 'assistant/attempt', seq: 2,
    }))).toBeUndefined()
  })
})
