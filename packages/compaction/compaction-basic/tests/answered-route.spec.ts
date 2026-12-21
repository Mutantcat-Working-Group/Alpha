import { describe, expect, it } from 'vitest'
import { Context } from '@mutantcat/cordis'
import { Session, SessionId } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import { createAssistantMessage, createUserMessage } from '@mutantcat/dsh-llm'
import { answeredRouteProjectionDefinition } from '../src/answered-route.ts'

function source(provider: string, model: string): { provider: string; model: string } {
  return { provider, model }
}

async function registry(): Promise<{ ctx: Context; dispose: () => void }> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  const dispose = ctx.sessionProjections.register(answeredRouteProjectionDefinition)
  return { ctx, dispose }
}

describe('compaction answered-route projection', () => {
  it('starts null, folds only assistant messages, and reuses unchanged state', async () => {
    const { ctx } = await registry()
    const session = Session.create(SessionId('answered-route'))
    expect(ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute')).toBeNull()

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute')).toBeNull()

    session.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'one' }], source: source('provider-a', 'model-a') }),
    }, { surfaceOp: 'append' })
    const first = ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute')
    expect(first).toEqual({ provider: 'provider-a', model: 'model-a' })

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'interrupts nothing' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute')).toBe(first)

    session.append('assistant/message', {
      stream: [],
      turn: 2,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'two' }], source: source('provider-b', 'model-b') }),
    }, { surfaceOp: 'append' })
    expect(ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute'))
      .toEqual({ provider: 'provider-b', model: 'model-b' })
  })

  it('keeps the state reference for repeated identical sources', async () => {
    const event = {
      type: 'assistant/message',
      seq: 0,
      time: 1,
      data: {
        stream: [],
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'x' }], source: source('p', 'm') }),
      },
    } as never
    const { apply } = answeredRouteProjectionDefinition
    const first = apply(null, event)
    expect(apply(first, event)).toBe(first)
  })

  it('removes the host-only key when its registrant disposes', async () => {
    const { ctx, dispose } = await registry()
    const session = Session.create(SessionId('answered-route-dispose'))
    dispose()
    expect(ctx.sessionProjections.stateOf(session, 'compactionAnsweredRoute')).toBeUndefined()
    expect(Object.keys(ctx.sessionProjections.snapshot(session).values)).toHaveLength(0)
  })
})
