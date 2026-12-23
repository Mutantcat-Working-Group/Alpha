import { createUserMessage } from '@mutantcat/dsh-llm'
import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@mutantcat/dsh-session'
import type { SessionEvent } from '@mutantcat/dsh-session'
import { messageAccepted } from '../src/session-message.ts'

describe('durable Team message acceptance', () => {
  it('finds a message moved from next-turn to next-step', () => {
    const message = createUserMessage({ content: [{ type: 'text', text: 'report' }], source: { kind: 'user' } })
    const events = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(0), time: 1,
        data: { target: 'next-turn', start: 0, inserted: [message] } },
      { type: 'agent/inbox/moved', seq: SessionSeq(1), time: 2, data: {
        messages: [message],
        moves: [{ target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } }],
      } },
    ] satisfies SessionEvent[]
    expect(messageAccepted(events, pending => pending.id === message.id)).toBe(true)
  })

  it('keeps the unmoved item after moving multiple items from one source', () => {
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } })
    const events = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(0), time: 1,
        data: { target: 'next-turn', start: 0, inserted: [first, second, third] } },
      { type: 'agent/inbox/moved', seq: SessionSeq(1), time: 2, data: {
        messages: [first, second],
        moves: [
          { target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } },
          { target: 'next-turn', start: 1, destination: { target: 'next-step', start: 1 } },
        ],
      } },
    ] satisfies SessionEvent[]

    expect(messageAccepted(events, pending => pending.id === first.id)).toBe(true)
    expect(messageAccepted(events, pending => pending.id === second.id)).toBe(true)
    expect(messageAccepted(events, pending => pending.id === third.id)).toBe(true)
  })
})
