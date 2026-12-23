import { Context } from '@mutantcat/cordis'
import { agentEvents, type Agent } from '@mutantcat/dsh-agent'
import { createUserMessage, freezeMessage } from '@mutantcat/dsh-llm'
import SessionStore, { Session, SessionId } from '@mutantcat/dsh-session'
import type { UserMessage } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { inboxProjectionDefinition, ReactLoopInbox } from '../src/inbox.ts'

function unsupportedInbox(): Agent['inbox'] {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [], nextStep: [], hasPending: false, clear: rejectMutation, append: rejectMutation,
    prepend: rejectMutation, replace: rejectMutation, remove: rejectMutation,
    moveTo: rejectMutation, moveBatch: rejectMutation,
    raise: rejectMutation, splice: rejectMutation,
  }
}

function stubAgent(rawId: string, overrides: Partial<Agent> = {}): Agent {
  const id = SessionId(rawId)
  const session = overrides.session ?? Session.create(id)
  const ctx = overrides.ctx ?? new Context()
  return {
    id,
    options: {},
    session,
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    steerPending: () => {}, steerPendingBatch: () => {},
    inject: () => {},
    cancel() {},
    interruptModelStep: () => false,
    pause: () => {},
    resume: () => {},
    wake: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
    ...overrides,
  }
}

async function inboxAgent(rawId: string, isDisposed: () => boolean = () => false): Promise<{
  ctx: Context
  session: Session
  agent: Agent
  inbox: ReactLoopInbox
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(inboxProjectionDefinition)
  const session = ctx.sessions.create(SessionId(rawId))
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent), isDisposed)
  Object.assign(agent, { inbox })
  return { ctx, session, agent, inbox }
}

async function reconstructPersistedInbox(
  rawId: string,
  populate: (session: Session) => void,
): Promise<Error> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(rawId))
  populate(session)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(inboxProjectionDefinition)
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
  try {
    void inbox.nextTurn
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('persisted inbox reconstruction unexpectedly succeeded')
}

describe('ReactLoopInbox', () => {
  it('reads the shared projection without owning its registration', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const unregister = ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(SessionId('inbox-projection'))
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }],
      source: { kind: 'user' },
    })
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    const agent = stubAgent('inbox-projection', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const first = new ReactLoopInbox(ctx.sessionProjections, session, dispatch)
    const second = new ReactLoopInbox(ctx.sessionProjections, session, dispatch)

    expect(first.nextTurn).toEqual([pending])
    expect(second.nextTurn).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending],
      'next-step': [],
    })

    unregister()
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toBeUndefined()
    expect(() => first.nextTurn).toThrow('its projection registration is not active')
  })

  it('rejects invalid durable coordinates and duplicate identities during reconstruction', async () => {
    const outOfRange = await reconstructPersistedInbox('invalid-inbox-range', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      })
    })
    expect(outOfRange.message).toBe('invalid persisted inbox splice at session seq 0')
    expect((outOfRange.cause as Error).message).toBe('invalid inbox splice')

    const pending = createUserMessage({
      content: [{ type: 'text', text: 'duplicate' }],
      source: { kind: 'user' },
    })
    const duplicate = await reconstructPersistedInbox('invalid-inbox-duplicate', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [pending],
      })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, inserted: [pending],
      })
    })
    expect(duplicate.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((duplicate.cause as Error).message).toBe(`message "${pending.id}" is already pending`)
  })

  it.each(['range', 'same-target', 'negative', 'overflow', 'duplicate'] as const)('rejects malformed durable move %s', async (kind) => {
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' },
    })
    const splice = {
      messages: kind === 'duplicate' ? [pending, pending] : [pending],
      moves: kind === 'duplicate'
        ? [
          { target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 0 } },
          { target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 1 } },
        ]
        : [{
          target: 'next-turn' as const,
          start: kind === 'range' ? 1 : 0,
          destination: {
            target: kind === 'same-target' ? 'next-turn' as const : 'next-step' as const,
            start: kind === 'negative' ? -1 : kind === 'overflow' ? 2 : 0,
          },
        }],
    }
    const error = await reconstructPersistedInbox('invalid-inbox-move', (session) => {
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [pending] })
      session.append('agent/inbox/moved', splice)
    })
    expect(error.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((error.cause as Error).message).toBe('invalid inbox move')
  })

  it('rejects mismatched, overflowing, and duplicate-destination durable moves', async () => {
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const cases = [
      {
        id: 'mismatched',
        seed: (session: Session) => {
          session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [first] })
        },
        data: { messages: [first], moves: [] },
      },
      {
        id: 'overflow',
        seed: (session: Session) => {
          session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [first] })
        },
        data: {
          messages: [first],
          moves: [{ target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 2 } }],
        },
      },
      {
        id: 'duplicate-destination',
        seed: (session: Session) => {
          session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [first, second] })
        },
        data: {
          messages: [first, second],
          moves: [
            { target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 0 } },
            { target: 'next-turn' as const, start: 1, destination: { target: 'next-step' as const, start: 0 } },
          ],
        },
      },
    ]
    for (const testCase of cases) {
      const error = await reconstructPersistedInbox(`invalid-inbox-move-${testCase.id}`, (session) => {
        testCase.seed(session)
        session.append('agent/inbox/moved', testCase.data)
      })
      expect(error.message).toBe('invalid persisted inbox splice at session seq 1')
      expect((error.cause as Error).message).toBe('invalid inbox move')
    }
  })

  it('accepts a cross-list swap regardless of move order', async () => {
    const turn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const step = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    for (const moves of [
      [
        { target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 0 } },
        { target: 'next-step' as const, start: 0, destination: { target: 'next-turn' as const, start: 0 } },
      ],
      [
        { target: 'next-step' as const, start: 0, destination: { target: 'next-turn' as const, start: 0 } },
        { target: 'next-turn' as const, start: 0, destination: { target: 'next-step' as const, start: 0 } },
      ],
    ]) {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await ctx.plugin(SessionStore)
      const session = ctx.sessions.create(SessionId('swap-inbox-move'))
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [turn] })
      session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [step] })
      session.append('agent/inbox/moved', {
        messages: moves.map(move => move.target === 'next-turn' ? turn : step),
        moves,
      })
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(inboxProjectionDefinition)
      expect(ctx.sessionProjections.stateOf(session, 'inbox')).toEqual({
        'next-turn': [step], 'next-step': [turn],
      })
    }
  })

  it('moves a pending turn to steering in one required durable event without discarding it', async () => {
    const { ctx, session, agent, inbox } = await inboxAgent('move-inbox')
    const discarded = vi.fn()
    ctx.on('agent/inbox/discarded', discarded)
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }], source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }], source: { kind: 'user' },
    })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    const before = session.snapshotEvents().length

    expect(inbox.moveTo(first.id, 'next-step', 0)).toBe(true)

    expect(session.snapshotEvents().slice(before)).toHaveLength(1)
    expect(session.snapshotEvents().at(-1)).toMatchObject({
      type: 'agent/inbox/moved',
      data: {
        messages: [first],
        moves: [{ target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } }],
      },
    })
    expect(agent.inbox.nextTurn).toEqual([second])
    expect(agent.inbox.nextStep).toEqual([first])
    expect(discarded).not.toHaveBeenCalled()
  })

  it('marks an atomic move as required', async () => {
    const { session, inbox } = await inboxAgent('required-inbox-move')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' },
    })
    inbox.append('next-turn', pending)
    inbox.moveTo(pending.id, 'next-step', 0)

    expect(session.snapshotEvents().at(-1)?.type).toBe('agent/inbox/moved')
    expect(session.snapshotEvents().at(-1)?.ignorable).toBeUndefined()
  })

  it('moves a complete FIFO batch into the front of an empty destination', async () => {
    const { session, inbox } = await inboxAgent('batch-inbox-move')
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)

    expect(inbox.moveBatch([first.id, second.id], 'next-step')).toBe(true)

    expect(inbox.nextTurn).toEqual([])
    expect(inbox.nextStep).toEqual([first, second])
    expect(session.snapshotEvents().at(-1)).toMatchObject({
      type: 'agent/inbox/moved',
      data: {
        messages: [first, second],
        moves: [
          { target: 'next-turn', start: 0, destination: { target: 'next-step', start: 0 } },
          { target: 'next-turn', start: 1, destination: { target: 'next-step', start: 1 } },
        ],
      },
    })
  })

  it('rejects duplicate batch identities without appending or mutating the inbox', async () => {
    const { session, inbox } = await inboxAgent('duplicate-batch-inbox-move')
    const pending = createUserMessage({ content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' } })
    inbox.append('next-turn', pending)
    const before = session.snapshotEvents()

    expect(() => inbox.moveBatch([pending.id, pending.id], 'next-step'))
      .toThrow('invalid inbox move batch')
    expect(session.snapshotEvents()).toEqual(before)
    expect(inbox.nextTurn).toEqual([pending])
    expect(inbox.nextStep).toEqual([])
  })

  it('moves multiple identities from one source without index drift', async () => {
    const { inbox } = await inboxAgent('multi-source-batch-inbox-move')
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    inbox.append('next-turn', third)

    expect(inbox.moveBatch([first.id, second.id], 'next-step')).toBe(true)
    expect(inbox.nextTurn).toEqual([third])
    expect(inbox.nextStep).toEqual([first, second])
  })

  it('rejects a durable move that would duplicate a pending identity', async () => {
    const source = createUserMessage({ content: [{ type: 'text', text: 'source' }], source: { kind: 'user' } })
    const destination = createUserMessage({ content: [{ type: 'text', text: 'destination' }], source: { kind: 'user' } })
    const error = await reconstructPersistedInbox('invalid-inbox-move-duplicate', (session) => {
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [source] })
      session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [destination] })
      session.append('agent/inbox/moved', {
        messages: [destination],
        moves: [{ target: 'next-turn', start: 0, destination: { target: 'next-step', start: 1 } }],
      })
    })
    expect(error.message).toBe('invalid persisted inbox splice at session seq 2')
    expect((error.cause as Error).message).toBe('invalid inbox move')
  })

  it('projects inherited inbox events in a forked session', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(inboxProjectionDefinition)
    const parent = ctx.sessions.create(SessionId('inbox-fork-parent'))
    const parentAgent = stubAgent('inbox-fork-parent', { ctx, session: parent })
    const parentInbox = new ReactLoopInbox(ctx.sessionProjections, parent, agentEvents(ctx, parentAgent))
    const inherited = createUserMessage({
      content: [{ type: 'text', text: 'parent pending' }],
      source: { kind: 'user' },
    })
    parentInbox.append('next-turn', inherited)
    const child = ctx.sessions.fork(parent, undefined, SessionId('inbox-fork-child'))
    const childAgent = stubAgent('inbox-fork-child', { ctx, session: child })
    const childInbox = new ReactLoopInbox(ctx.sessionProjections, child, agentEvents(ctx, childAgent))

    expect(child.inheritedEventCount).toBe(parent.snapshotEvents().length)
    expect(childInbox.nextTurn).toEqual([inherited])

    const own = createUserMessage({
      content: [{ type: 'text', text: 'child pending' }],
      source: { kind: 'user' },
    })
    childInbox.append('next-turn', own)
    expect(childInbox.nextTurn).toEqual([inherited, own])

  })

  it('updates the projection cell before session observers run', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-live-projection')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'direct' }],
      source: { kind: 'user' },
    })
    let observed: readonly UserMessage[] | undefined
    ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'agent/inbox/spliced') {
        observed = ctx.sessionProjections.stateOf(session, 'inbox')?.['next-turn']
      }
    })

    inbox.append('next-turn', pending)

    expect(observed).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending], 'next-step': [],
    })
  })

  it('replaces a pending message by identity across both lists', async () => {
    const { ctx, agent } = await inboxAgent('replace-inbox')
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'user' },
    })
    const editedStep = freezeMessage({
      ...nextStep,
      content: [{ type: 'text', text: 'edited step' }],
    })
    agent.inbox.append('next-turn', original)
    agent.inbox.append('next-step', nextStep)

    expect(agent.inbox.replace(createUserMessage({
      content: [{ type: 'text', text: 'missing' }],
      source: { kind: 'user' },
    }).id, replacement)).toBe(false)
    expect(agent.inbox.replace(original.id, replacement)).toBe(true)
    expect(agent.inbox.replace(nextStep.id, editedStep)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([replacement])
    expect(agent.inbox.nextStep).toEqual([editedStep])
    expect(discarded).toEqual([original, nextStep])
    expect(inserted).toEqual([original, nextStep, replacement, editedStep])
    expect(() => { agent.inbox.replace(editedStep.id, replacement) })
      .toThrow(`message "${replacement.id}" is already pending`)
  })

  it('raises one pending message within its own list', async () => {
    const { ctx, session, agent } = await inboxAgent('raise-inbox')
    const message = (text: string) => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    const first = message('first')
    const second = message('second')
    const third = message('third')
    const last = message('last')
    const step = message('step')
    agent.inbox.append('next-turn', first)
    agent.inbox.append('next-turn', second)
    agent.inbox.append('next-turn', third)
    agent.inbox.append('next-turn', last)
    agent.inbox.append('next-step', step)

    // An unknown identity and a message already leading its list both leave
    // the durable order untouched.
    expect(agent.inbox.raise(message('missing').id)).toBe(false)
    expect(agent.inbox.raise(first.id)).toBe(false)
    expect(agent.inbox.nextTurn).toEqual([first, second, third, last])

    // Repeated raises walk one message to the front, one position at a time.
    expect(agent.inbox.raise(last.id)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([first, second, last, third])
    expect(agent.inbox.raise(last.id)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([first, last, second, third])
    expect(agent.inbox.raise(last.id)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([last, first, second, third])
    // Raising stays inside the list the message sits in, so a next-step
    // message never jumps the boundary into the next turn.
    expect(agent.inbox.raise(step.id)).toBe(false)
    expect(agent.inbox.nextStep).toEqual([step])

    // The reordered projection is what the fold reconstructs from the log.
    const replayed = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
    expect(replayed.nextTurn.map(entry => entry.id))
      .toEqual([last.id, first.id, second.id, third.id])
  })

  it('normalizes splice coordinates, rejects duplicate identities, and reports missing removals', async () => {
    const { agent } = await inboxAgent('splice-inbox')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const prefixed = createUserMessage({
      content: [{ type: 'text', text: 'prefixed' }],
      source: { kind: 'user' },
    })

    agent.inbox.splice('next-turn', Number.NaN, Number.NaN, [first, second])
    expect(agent.inbox.nextTurn).toEqual([first, second])
    expect(agent.inbox.splice('next-turn', -1, 1, [])).toEqual([second])
    agent.inbox.prepend('next-turn', prefixed)
    expect(agent.inbox.nextTurn).toEqual([prefixed, first])
    expect(agent.inbox.remove(second.id)).toBe(false)
    expect(() => { agent.inbox.append('next-step', first) }).toThrow(`message "${first.id}" is already pending`)
  })

  it('clears both pending lists as durable cancellations', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-inbox')
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])

    agent.inbox.clear()
    expect(session.snapshotEvents()).toHaveLength(beforeClear + 2)
  })

  it('clear remains atomic when a discard listener tries to insert more work', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-inbox-reentrant')
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => {
      inserted.push(message)
    })
    ctx.on('agent/inbox/discarded', ({ message }) => {
      discarded.push(message)
      const reentrant = createUserMessage({
        content: [{ type: 'text', text: 'must stay cleared' }],
        source: { kind: 'user' },
      })
      agent.inbox.append('next-turn', reentrant)
      agent.inbox.prepend('next-step', reentrant)
    })
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(inserted).toEqual([])
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])
  })

  it('still clears next-turn when clearing next-step fails', async () => {
    const { session, agent } = await inboxAgent('clear-inbox-next-step-failure')
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const failure = new Error('next-step clear failed')
    const append = vi.spyOn(session, 'append').mockImplementationOnce(() => { throw failure })
    onTestFinished(() => { append.mockRestore() })

    expect(() => { agent.inbox.clear() }).toThrow(failure)

    expect(append).toHaveBeenCalledTimes(2)
    expect(agent.inbox.nextStep).toEqual([nextStep])
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('preserves both inbox lists when their clear operations fail', async () => {
    const { session, agent } = await inboxAgent('clear-inbox-two-failures')
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const stepFailure = new Error('next-step clear failed')
    const turnFailure = new Error('next-turn clear failed')
    const append = vi.spyOn(session, 'append')
      .mockImplementationOnce(() => { throw stepFailure })
      .mockImplementationOnce(() => { throw turnFailure })
    onTestFinished(() => { append.mockRestore() })

    let thrown: unknown
    try {
      agent.inbox.clear()
    } catch (error: unknown) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).message).toBe('failed to clear agent inbox')
    expect((thrown as AggregateError).errors).toEqual([stepFailure, turnFailure])
    expect(agent.inbox.nextStep).toEqual([nextStep])
    expect(agent.inbox.nextTurn).toEqual([nextTurn])
  })

  it('clears pending input once on disposal and ignores every later mutation', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const unregister = ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(SessionId('disposed-inbox'))
    const agent = stubAgent('disposed-inbox', { ctx, session })
    let disposed = false
    const inbox = new ReactLoopInbox(
      ctx.sessionProjections,
      session,
      agentEvents(ctx, agent),
      () => disposed,
    )
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const inserted = createUserMessage({
      content: [{ type: 'text', text: 'inserted' }],
      source: { kind: 'user' },
    })
    inbox.append('next-turn', original)
    inbox.append('next-turn', second)
    const insertedEvents: string[] = []
    const discardedEvents: string[] = []
    let reentrant: UserMessage | undefined
    ctx.on('agent/inbox/inserted', ({ message }) => void insertedEvents.push(message.id))
    ctx.on('agent/inbox/discarded', ({ message }) => {
      discardedEvents.push(message.id)
      reentrant ??= createUserMessage({
        content: [{ type: 'text', text: 'reentrant' }],
        source: { kind: 'user' },
      })
      inbox.append('next-turn', reentrant)
    })

    disposed = true
    inbox.dispose()
    expect(inbox.hasPending).toBe(false)
    expect(inbox.nextTurn).toEqual([])
    expect(inbox.nextStep).toEqual([])
    expect(discardedEvents).toEqual([original.id, second.id])
    const events = session.snapshotEvents()
    const projection = ctx.sessionProjections.snapshot(session)
    inbox.dispose()
    expect(inbox.claim('next-turn', 1)).toEqual([])
    inbox.append('next-turn', inserted)
    inbox.prepend('next-step', inserted)
    expect(inbox.splice('next-turn', 0, 1, [inserted])).toEqual([])
    inbox.clear()
    expect(inbox.replace(original.id, inserted)).toBe(false)
    expect(inbox.remove(original.id)).toBe(false)
    expect(inbox.raise(second.id)).toBe(false)

    expect(inbox.nextTurn).toEqual([])
    expect(inbox.nextStep).toEqual([])
    expect(session.snapshotEvents()).toEqual(events)
    expect(ctx.sessionProjections.snapshot(session)).toEqual(projection)
    expect(insertedEvents).toEqual([])
    expect(discardedEvents).toEqual([original.id, second.id])

    const replayed = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
    expect(replayed.hasPending).toBe(false)
    expect(replayed.nextTurn).toEqual([])
    expect(replayed.nextStep).toEqual([])

    unregister()
    expect(inbox.hasPending).toBe(false)
    expect(() => {
      inbox.append('next-turn', inserted)
      inbox.prepend('next-step', inserted)
      inbox.splice('next-turn', 0, 1, [inserted])
      inbox.clear()
      inbox.replace(original.id, inserted)
      inbox.remove(original.id)
      inbox.raise(second.id)
      inbox.claim('next-turn', 1)
    }).not.toThrow()
  })

  it('retries disposal clearing after a durable append fails', async () => {
    const { ctx, session, inbox } = await inboxAgent('disposed-inbox-clear-retry')
    const original = createUserMessage({
      content: [{ type: 'text', text: 'discard after retry' }],
      source: { kind: 'user' },
    })
    inbox.append('next-turn', original)
    const failure = new Error('inbox disposal append failed')
    const append = vi.spyOn(session, 'append').mockImplementationOnce(() => { throw failure })
    onTestFinished(() => { append.mockRestore() })

    expect(() => { inbox.dispose() }).toThrow(failure)
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toEqual({
      'next-turn': [original],
      'next-step': [],
    })

    expect(() => { inbox.dispose() }).not.toThrow()
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toEqual({
      'next-turn': [],
      'next-step': [],
    })
    expect(append).toHaveBeenCalledTimes(2)

    expect(() => { inbox.dispose() }).not.toThrow()
    expect(append).toHaveBeenCalledTimes(2)
  })

  it('does not reenter durable clearing from a discard listener during disposal', async () => {
    const { ctx, session, inbox } = await inboxAgent('disposed-inbox-reentrant')
    const nextTurn = createUserMessage({
      content: [{ type: 'text', text: 'turn' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    inbox.append('next-turn', nextTurn)
    inbox.append('next-step', nextStep)
    const append = vi.spyOn(session, 'append')
    onTestFinished(() => { append.mockRestore() })
    let reentered = false
    ctx.on('agent/inbox/discarded', () => {
      if (reentered) return
      reentered = true
      inbox.dispose()
    })

    inbox.dispose()

    expect(reentered).toBe(true)
    expect(append).toHaveBeenCalledTimes(2)
    expect(inbox.nextTurn).toEqual([])
    expect(inbox.nextStep).toEqual([])
  })

  it('parks late accepted result context after disposal without reopening the inbox', async () => {
    const { ctx, session, agent, inbox } = await inboxAgent('disposed-inbox-late-result')
    const context = createUserMessage({
      content: [{ type: 'text', text: 'late tool context' }],
      source: { kind: 'test' },
    })
    const before = session.snapshotEvents()
    inbox.acceptResultContext(context)
    expect(session.snapshotEvents().slice(before.length)).toHaveLength(1)

    inbox.dispose()
    inbox.acceptResultContext(context)
    expect(inbox.hasPending).toBe(false)
    expect(inbox.nextStep).toEqual([context])
    inbox.append('next-turn', context)
    expect(inbox.nextTurn).toEqual([])

    const replayed = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
    expect(replayed.hasPending).toBe(true)
    expect(replayed.nextStep).toEqual([context])
    expect(replayed.nextTurn).toEqual([])
  })

  it('does not park late result context before disposal clearing completes', async () => {
    let disposed = false
    const { ctx, session, agent, inbox } = await inboxAgent('disposed-inbox-late-result-clearing', () => disposed)
    const context = createUserMessage({
      content: [{ type: 'text', text: 'late tool context' }],
      source: { kind: 'test' },
    })
    inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'pending turn input' }],
      source: { kind: 'user' },
    }))
    const append = vi.spyOn(session, 'append').mockImplementationOnce(() => { throw new Error('disposal clear failed') })
    onTestFinished(() => { append.mockRestore() })
    expect(() => { inbox.dispose() }).toThrow('disposal clear failed')
    disposed = true
    const events = session.snapshotEvents()
    inbox.acceptResultContext(context)
    expect(session.snapshotEvents()).toEqual(events)
    inbox.dispose()
    inbox.acceptResultContext(context)
    expect(inbox.hasPending).toBe(false)
    expect(inbox.nextStep).toEqual([context])
    inbox.append('next-turn', context)
    expect(inbox.nextTurn).toEqual([])

    const replayed = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
    expect(replayed.hasPending).toBe(true)
    expect(replayed.nextStep).toEqual([context])
    expect(replayed.nextTurn).toEqual([])
  })
})
