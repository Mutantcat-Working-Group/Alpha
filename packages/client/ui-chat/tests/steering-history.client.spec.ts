import { SessionSeq } from '@mutantcat/dsh-session'
import type { SessionEvent } from '@mutantcat/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { SteeringHistory } from '../src/client/model/steering-history.ts'

function message(id: string) {
  return {
    id,
    role: 'user' as const,
    content: [{ type: 'text' as const, text: id }],
    source: { kind: 'user' as const },
  }
}

function at(seq: number, type: string, data: unknown): SessionEvent {
  return { seq: SessionSeq(seq), time: seq, type, data } as unknown as SessionEvent
}

describe('SteeringHistory', () => {
  it('removes multiple same-source indices without drift', () => {
    const history = new SteeringHistory()
    const first = message('first')
    const second = message('second')
    const third = message('third')
    history.apply(at(1, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [first, second, third],
    }))
    history.apply(at(2, 'agent/inbox/moved', {
      messages: [first, second],
      moves: [
        { target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } },
        { target: 'next-turn', start: 1, destination: { target: 'next-step', start: 1 } },
      ],
    }))
    history.apply(at(3, 'agent/inbox/spliced', {
      target: 'next-step', start: 0, removedCount: 2, inserted: [],
    }))

    expect(history.apply(at(4, 'user/message', first))).toBe(true)
    expect(history.apply(at(5, 'user/message', second))).toBe(true)
    expect(history.apply(at(6, 'user/message', third))).toBe(false)
  })

  it('does not classify a relocated message as steering until it is claimed', () => {
    const history = new SteeringHistory()
    const moved = message('moved')
    history.apply(at(1, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [moved],
    }))
    history.apply(at(2, 'agent/inbox/moved', {
      messages: [moved],
      moves: [{ target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } }],
    }))

    expect(history.apply(at(3, 'user/message', moved))).toBe(false)
  })

})
