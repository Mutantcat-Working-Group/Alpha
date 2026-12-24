import { ToolCallId, createUserMessage, expandAssistantStream } from '@mutantcat/dsh-llm'
/**
 * Tests for the queue-aware `Agent.cancel()` primitive. The default clears
 * queued and steering work, while `keepInbox` preserves pending input for a
 * later wake after the active turn reaches quiescence. The suite
 * covers every landing window plus signal reset, `whenIdle()` quiescence, and
 * the cause each cancelled turn records.
 * @module dsh-agent-loop/tests/cancel
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import LlmRuntime from '@mutantcat/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset, TurnEndReason, UserMessage } from '@mutantcat/dsh-session'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture, TOOL_ABORTED_BEFORE_DISPATCH } from '@mutantcat/dsh-tools'
import AgentRegistry, { AgentBusyError, AgentDisposedError, type Agent, type AgentCancelCause } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'

function driverDone(agent: Agent): Promise<void> {
  return (agent as Agent & { done: Promise<void> }).done
}

async function harness(adapter: MockAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function send(agent: Agent, text: string) {
  agent.followup(userMessage(text))
}

function submitPriority(agent: Agent, method: 'followup' | 'send' | 'steer', text: string): void {
  const message = userMessage(text)
  if (method === 'followup') agent.followup(message)
  else if (method === 'send') agent.send(message, 'next-turn', true)
  else agent.steer(message)
}

/** Resolve on the agent's next idle transition (event-based, not status poll). */
function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

/** All user-message texts recorded in the log (to assert what actually ran). */
function userTexts(agent: Agent): string[] {
  return agent.session.snapshotEvents()
    .filter(e => e.type === 'user/message')
    .flatMap(e => e.type === 'user/message' ? e.data.content : [])
    .flatMap(b => b.type === 'text' ? [b.text] : [])
}

/** The text of one still-pending message (to assert queue order before it runs). */
function textOf(message: UserMessage): string[] {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
}

describe('Agent.cancel()', () => {
  /** Cancel a turn, mutate its live cause as a transport can, and let a second turn prove it closed. */
  async function endingsAfterMutatingCancel(
    cause: AgentCancelCause,
    mutate: (cause: AgentCancelCause) => void,
  ): Promise<{ endings: TurnEndReason[]; errors: unknown[]; requests: number }> {
    const adapter = new MockAdapter([textResponse('next turn')])
    const ctx = await harness(adapter)
    try {
      const agent = await ctx.agentLoop.create(SessionId('cancel-mutated-cause'), { provider: 'mock', model: 'mock' })
      const errors: unknown[] = []
      ctx.on('agent/error', ({ error }) => { errors.push(error) })
      ctx.on('agent/request', ({ signal, turn }, next) => {
        if (turn === 1) {
          signal.addEventListener('abort', () => { mutate(cause) }, { once: true })
          agent.cancel(cause)
        }
        return next()
      })
      send(agent, 'cancel this turn')
      await agent.whenIdle()
      // Disposal is terminal, so its closing event is the proof available for that cause.
      if (cause.kind !== 'disposed') {
        send(agent, 'continue')
        await agent.whenIdle()
      }
      return {
        endings: agent.session.snapshotEvents()
          .flatMap(event => event.type === 'turn/end' ? [event.data.reason] : []),
        errors,
        requests: adapter.requests.length,
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  /** Reproduce the enumerable stack property assigned onto abort reasons by Node fetch. */
  function assignTransportStack(cause: AgentCancelCause): void {
    Object.defineProperty(cause, 'stack', {
      value: 'Error\n    at node:internal/deps/undici/undici',
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }

  it.each<AgentCancelCause>([
    { kind: 'user' },
    { kind: 'parent' },
    { kind: 'hook', reason: 'policy stopped this turn' },
    { kind: 'disposed' },
  ])('records $kind cancellation without transport-added stack', async (cause) => {
    const expectedCause = { ...cause }
    const { endings, errors, requests } = await endingsAfterMutatingCancel(cause, assignTransportStack)
    expect(Object.getOwnPropertyDescriptor(cause, 'stack')?.enumerable).toBe(true)
    expect(errors).toEqual([])
    expect(endings).toEqual([
      { kind: 'aborted', reason: expectedCause },
      ...cause.kind === 'disposed' ? [] : [{ kind: 'completed' }],
    ])
    expect(requests).toBe(cause.kind === 'disposed' ? 0 : 1)
  })

  it('closes a cancelled turn whose abort reason acquired a non-enumerable stack', async () => {
    const cause: AgentCancelCause = { kind: 'user' }
    const { endings, errors } = await endingsAfterMutatingCancel(cause, (reason) => {
      Error.captureStackTrace(reason)
    })
    expect(Object.getOwnPropertyDescriptor(cause, 'stack')?.enumerable).toBe(false)
    expect(errors).toEqual([])
    expect(endings).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }, { kind: 'completed' }])
  })

  it.each((['followup', 'steer'] as const).flatMap(method =>
    (['unwinding', 'idle-listener', 'settled'] as const).map(window => ({ method, window }))))(
    'the first $method leads preserved work during $window and later sends remain FIFO',
    async ({ method, window }) => {
      const adapter = new MockAdapter(['hang', ...Array.from({ length: 4 }, () => textResponse('reply'))])
      const ctx = await harness(adapter)
      const agent = await ctx.agentLoop.create(SessionId(`priority-${method}-${window}`), { provider: 'mock', model: 'mock' })
      try {
        send(agent, 'active')
        await expect.poll(() => adapter.requests.length).toBe(1)
        send(agent, 'old first')
        send(agent, 'old second')
        const submit = () => {
          submitPriority(agent, method, 'continue')
          send(agent, 'later')
        }
        if (window === 'idle-listener') {
          const off = ctx.on('agent/status', ({ agent: subject, status }) => {
            if (subject !== agent || status !== 'idle') return
            off()
            submit()
          })
        }
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        if (window === 'settled') await agent.whenIdle()
        if (window !== 'idle-listener') submit()
        if (window === 'unwinding') {
          expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['continue', 'old first', 'old second', 'later'])
        }
        await agent.whenIdle()
        expect(userTexts(agent)).toEqual(['active', 'continue', 'old first', 'old second', 'later'])
        expect(adapter.requests.map(request => request.messages
          .filter(message => message.role === 'user').at(-1)?.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])))
          .toEqual([['active'], ['continue'], ['old first'], ['old second'], ['later']])
        expect(agent.inbox.nextTurn).toEqual([])
      } finally {
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
        await ctx.fiber.dispose()
      }
    },
  )

  it('keeps low-level send FIFO without consuming follow-up priority', async () => {
    const adapter = new MockAdapter([
      'hang',
      ...Array.from({ length: 5 }, () => textResponse('reply')),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('priority-low-level-send'), {
      provider: 'mock',
      model: 'mock',
    })
    try {
      send(agent, 'active')
      await expect.poll(() => adapter.requests.length).toBe(1)
      send(agent, 'old first')
      send(agent, 'old second')
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.send(userMessage('low-level'), 'next-turn', true)
      send(agent, 'priority')
      agent.send(userMessage('later'), 'next-turn', true)
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'priority', 'old first', 'old second', 'low-level', 'later'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['priority'], ['old first'], ['old second'], ['low-level'], ['later']])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('cancel() on an idle agent with nothing queued is a no-op; the next prompt runs (F2 leak guard)', async () => {
    const adapter = new MockAdapter([textResponse('reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // The loop is parked at the idle wait with nothing queued. A cancel here must
    // NOT arm the marker — otherwise the next legitimate prompt would be dropped.
    agent.cancel({ kind: 'user' })

    send(agent, 'real prompt')
    await waitForIdle(ctx, agent)

    // The prompt ran: its user message is in the log and one turn completed.
    expect(userTexts(agent)).toEqual(['real prompt'])
    expect(agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true)
  })

  it('cancel({ keepInbox: true }) does not restore work already claimed by a waking send', async () => {
    const adapter = new MockAdapter([textResponse('wake reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'preserved' }],
      source: { kind: 'user' },
    }))
    // A waking send starts and claims synchronously, so keepInbox has no
    // pending item to preserve by the time this cancellation runs.
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    expect(agent.session.snapshotEvents().some(event =>
      event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled')).toBe(false)
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(userTexts(agent)).toEqual([])
    expect(adapter.requests).toHaveLength(0)
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'wake it')
    await idle
    expect(userTexts(agent)).toEqual(['wake it'])
    expect(adapter.requests).toHaveLength(1)
  })

  it('cancel({ keepInbox: true }) lets a follow-up sent after the abort lead the parked work', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('preserved reply'),
      textResponse('wake reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('keep-after-abort'), { provider: 'mock', model: 'mock' })

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))
    send(agent, 'preserved')
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['active'])
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(adapter.requests).toHaveLength(1)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'wake it')
    await idle
    // The wake is the prompt the user is waiting on after pressing stop, so it
    // runs ahead of the queue the aborted turn left behind.
    expect(userTexts(agent)).toEqual(['active', 'wake it', 'preserved'])
    expect(adapter.requests).toHaveLength(3)
  })

  it('keeps priority attached to a replacement of the leading message', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('replacement reply'),
      textResponse('old step reply'),
      textResponse('old turn reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('replace-leading-message'), {
      provider: 'mock',
      model: 'mock',
    })
    const off = ctx.on('agent/inbox/inserted', ({ message }) => {
      if (!textOf(message).includes('priority')) return
      agent.inbox.replace(message.id, userMessage('replacement'))
    })

    try {
      send(agent, 'active')
      await expect.poll(() => adapter.requests.length).toBe(1)
      agent.inbox.append('next-step', userMessage('old step'))
      send(agent, 'old turn')
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      send(agent, 'priority')
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'replacement', 'old step', 'old turn'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['replacement'], ['old step'], ['old turn']])
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      off()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('does not restore the priority turn when a reentrant raise changes the visible lead', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('old first reply'),
      textResponse('old second reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('priority-reentrant-raise'), {
      provider: 'mock',
      model: 'mock',
    })
    const oldFirst = userMessage('old first')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const offInsert = ctx.on('agent/inbox/inserted', ({ message }) => {
      if (!textOf(message).includes('priority')) return
      agent.inbox.raise(oldFirst.id)
    })
    const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 2) return next()
      entered.resolve(undefined)
      await release.promise
      return next()
    })

    try {
      send(agent, 'active')
      await expect.poll(() => adapter.requests.length).toBe(1)
      agent.inbox.append('next-turn', oldFirst)
      send(agent, 'old second')
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      send(agent, 'priority')
      expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['old first', 'priority', 'old second'])
      await entered.promise

      agent.cancel({ kind: 'user' }, { keepInbox: true })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['old first', 'old second'])

      agent.wake()
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'old first', 'old second'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['old first'], ['old second']])
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      release.resolve(undefined)
      offInsert()
      offPreStep()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('does not restore a paused priority turn claimed by a next-step pre-step', async () => {
    const adapter = new MockAdapter([
      maxTokensResponse('first half'),
      textResponse('old step reply'),
      textResponse('old turn reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('paused-priority-next-step'), {
      provider: 'mock',
      model: 'mock',
    })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let paused = false
    ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 1) return next()
      if (payload.step === 1) {
        agent.inbox.append('next-step', userMessage('old step'))
        send(agent, 'old turn')
        return next()
      }
      entered.resolve(undefined)
      await release.promise
      return next()
    })
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'step/end' && !paused) {
        paused = true
        agent.pause()
      }
    })

    try {
      send(agent, 'active')
      await expect.poll(() => agent.status).toBe('paused')
      send(agent, 'priority')
      agent.resume()
      await entered.promise

      agent.cancel({ kind: 'user' }, { keepInbox: true })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(agent.inbox.nextStep.flatMap(textOf)).toEqual(['old step'])
      expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['old turn'])

      agent.wake()
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'old step', 'old turn'])
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      release.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('replays input preserved by an in-flight keepInbox cancellation', async () => {
    const adapter = new MockAdapter([textResponse('preserved reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('keep-inbox-replay'), {
      provider: 'mock',
      model: 'mock',
    })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let inboxPreserved: boolean | undefined
    ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 1) return next()
      entered.resolve(undefined)
      await release.promise
      inboxPreserved = payload.inboxPreserved
      agent.wake()
      return next()
    })

    try {
      send(agent, 'active')
      await entered.promise
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'preserved' }],
        source: { kind: 'user' },
      }))
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(inboxPreserved).toBe(true)
      expect(userTexts(agent)).toEqual(['preserved'])
      expect(adapter.requests).toHaveLength(1)
      expect(agent.inbox.nextTurn).toEqual([])
      expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
        .map(event => event.type === 'turn/end' ? event.data.reason : undefined))
        .toEqual([
          { kind: 'aborted', reason: { kind: 'user' } },
          { kind: 'completed' },
        ])
    } finally {
      release.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it.each(['reject', 'throw'] as const)(
    'restores sibling claimed input when a cancelled pre-step downstream hook %ss',
    async (outcome) => {
      const adapter = new MockAdapter([textResponse('restored reply')])
      const ctx = await harness(adapter)
      const agent = await ctx.agentLoop.create(SessionId(`keep-claimed-${outcome}`), {
        provider: 'mock',
        model: 'mock',
      })
      agent.inbox.append('next-step', userMessage('step one'))
      agent.inbox.append('next-step', userMessage('step two'))
      agent.inbox.append('next-turn', userMessage('active turn trigger'))
      agent.inbox.append('next-turn', userMessage('queued turn'))
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      ctx.on('agent/pre-step', async (payload, next) => {
        if (payload.turn !== 1) return next()
        entered.resolve(undefined)
        await release.promise
        if (outcome === 'throw') throw new Error('downstream rejection failed')
        return { kind: 'reject' }
      })

      try {
        agent.wake()
        await entered.promise
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        release.resolve(undefined)
        await agent.whenIdle()

        expect(userTexts(agent)).toEqual([])
        expect(agent.inbox.nextStep.flatMap(textOf)).toEqual(['step one', 'step two'])
        expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['queued turn'])

        agent.wake()
        await agent.whenIdle()

        expect(userTexts(agent)).toEqual(['step one', 'step two', 'queued turn'])
        expect(adapter.requests).toHaveLength(1)
        expect(agent.inbox.nextStep).toEqual([])
        expect(agent.inbox.nextTurn).toEqual([])
        expect(agent.session.snapshotEvents().flatMap(event =>
          event.type === 'turn/end' ? [event.data.reason] : [])).toEqual([
          { kind: 'aborted', reason: { kind: 'user' } },
          { kind: 'completed' },
        ])
      } finally {
        release.resolve(undefined)
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
        await ctx.fiber.dispose()
      }
    },
  )

  it('a second cancellation during restoration prevents every remaining sibling from returning', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('keep-claimed-second-cancel'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-step', userMessage('step one'))
    agent.inbox.append('next-step', userMessage('step two'))
    agent.inbox.append('next-turn', userMessage('active turn trigger'))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 1) return next()
      entered.resolve(undefined)
      await release.promise
      return next()
    })
    let reentered = false
    ctx.on('agent/inbox/inserted', () => {
      if (reentered) return
      reentered = true
      agent.cancel({ kind: 'user' })
    })

    try {
      agent.wake()
      await entered.promise
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(reentered).toBe(true)
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])

      agent.wake()
      await agent.whenIdle()
      expect(userTexts(agent)).toEqual([])
      expect(adapter.requests).toEqual([])
    } finally {
      release.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('a later keepInbox cancellation cannot resurrect input cleared in the same abort', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('keep-claimed-monotonic-cancel'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-step', userMessage('step one'))
    agent.inbox.append('next-step', userMessage('step two'))
    agent.inbox.append('next-turn', userMessage('active turn trigger'))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 1) return next()
      entered.resolve(undefined)
      await release.promise
      return next()
    })

    try {
      agent.wake()
      await entered.promise
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.cancel({ kind: 'user' })
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
      expect(userTexts(agent)).toEqual([])
      expect(adapter.requests).toEqual([])
    } finally {
      release.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('does not let reentrant keepInbox cancellation revive input cleared by the outer cancel', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reentrant-keep-during-clear'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-step', userMessage('step one'))
    agent.inbox.append('next-step', userMessage('step two'))
    agent.inbox.append('next-turn', userMessage('active turn trigger'))
    agent.inbox.append('next-turn', userMessage('queued turn'))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async (payload, next) => {
      if (payload.turn !== 1) return next()
      entered.resolve(undefined)
      await release.promise
      return next()
    })
    let reentered = false
    const off = ctx.on('agent/inbox/discarded', ({ message }) => {
      if (reentered || !textOf(message).includes('queued turn')) return
      reentered = true
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    })

    try {
      agent.wake()
      await entered.promise
      agent.cancel({ kind: 'parent' })
      release.resolve(undefined)
      await agent.whenIdle()

      expect(reentered).toBe(true)
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
      expect(userTexts(agent)).toEqual([])
      expect(adapter.requests).toEqual([])
      expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason)
        .toEqual({ kind: 'aborted', reason: { kind: 'parent' } })
    } finally {
      off()
      release.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('rejects ordinary submissions reentered while the inbox clears', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reentrant-send-during-clear'), {
      provider: 'mock',
      model: 'mock',
    })
    const pending = userMessage('discard me')
    let reentered = false
    const off = ctx.on('agent/inbox/discarded', ({ message }) => {
      if (reentered || message.id !== pending.id) return
      reentered = true
      expect(() => { agent.send(userMessage('ordinary send'), 'next-turn', true) }).toThrow(AgentBusyError)
      expect(() => { agent.inject(userMessage('ordinary inject')) }).toThrow(AgentBusyError)
    })

    try {
      agent.followup(userMessage('active'))
      await expect.poll(() => adapter.requests.length).toBe(1)
      agent.inbox.append('next-turn', pending)
      agent.inbox.clear()

      expect(reentered).toBe(true)
      expect(agent.inbox.nextTurn).toEqual([])
      expect(agent.inbox.nextStep).toEqual([])
    } finally {
      off()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('a follow-up after the abort leads every parked message without reordering them', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('wake reply'),
      textResponse('first reply'),
      textResponse('second reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('lead-all-survivors'), { provider: 'mock', model: 'mock' })

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))
    send(agent, 'first')
    send(agent, 'second')
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['active'])
    expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['first', 'second'])

    const idle = waitForIdle(ctx, agent)
    send(agent, 'wake it')
    await idle
    // The wake moves to the front once: the survivors keep the order they were
    // queued in rather than each shifting a single slot.
    expect(userTexts(agent)).toEqual(['active', 'wake it', 'first', 'second'])
    expect(adapter.requests).toHaveLength(4)
    expect(agent.inbox.nextTurn).toHaveLength(0)
  })

  it('cancel({ keepInbox: true }) latches a waking send landing in the abort-to-idle window', async () => {
    const adapter = new MockAdapter(['hang', textResponse('B reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('latch-window'), { provider: 'mock', model: 'mock' })

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))

    // The abort signal is set but the driver has not converged to idle yet:
    // the waking send must be latched, not parked until another wake.
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    send(agent, 'B')

    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['active', 'B'])
    expect(adapter.requests).toHaveLength(2)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e =>
      e.type === 'turn/end' ? e.data.reason : null)).toEqual([
      { kind: 'aborted', reason: { kind: 'user' } },
      { kind: 'completed' },
    ])
  })

  it('cancel() without keepInbox clears a latched wake alongside the inbox', async () => {
    const adapter = new MockAdapter(['hang', textResponse('C reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('latch-cleared'), { provider: 'mock', model: 'mock' })

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    send(agent, 'B') // latched behind the aborted activity
    agent.cancel({ kind: 'user' }) // drops the inbox and the latch with it
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['active'])
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(adapter.requests).toHaveLength(1)

    send(agent, 'C')
    await agent.whenIdle()
    expect(userTexts(agent)).toEqual(['active', 'C'])
    expect(adapter.requests).toHaveLength(2)
  })

  it('removing the latched wake before convergence suppresses the replay', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('removed-latched-wake'), { provider: 'mock', model: 'mock' })

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    const steer = createUserMessage({ content: [{ type: 'text', text: 'steer me' }], source: { kind: 'user' } })
    agent.steer(steer) // latched behind the aborted activity
    agent.inbox.remove(steer.id) // the wake is retracted before convergence

    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['active'])
    expect(adapter.requests).toHaveLength(1)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.status).toBe('idle')
    // No replay with nothing to run: the latched message is gone, so no
    // empty follow-up turn is recorded.
    expect(agent.session.snapshotEvents().filter(e => e.type === 'turn/start')).toHaveLength(1)
  })

  it('latches a wake arriving deep into a slow abort convergence', async () => {
    // The stream notices the abort only after 50ms, so the driver stays in
    // the abort-to-idle window long after `cancel()` returned: the wake must
    // be latched across the whole window, not just the same-tick case.
    const adapter = new MockAdapter(['hang-slow', textResponse('B reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('slow-convergence'), { provider: 'mock', model: 'mock' })

    send(agent, 'A')
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    send(agent, 'B')

    await agent.whenIdle()
    expect(userTexts(agent)).toEqual(['A', 'B'])
    expect(adapter.requests).toHaveLength(2)
    expect(agent.inbox.nextTurn).toHaveLength(0)
  })

  it('rejects a wake landing after disposal begins without parking it', async () => {
    const adapter = new MockAdapter(['hang-slow', textResponse('late reply')])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('dispose-window-wake'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const agent = handle.agent

    send(agent, 'active')
    await new Promise(resolve => setTimeout(resolve, 30))

    // Disposal is visible synchronously. A late submission fails before it
    // can enter the inbox or latch a wake over the session being torn down.
    const disposal = handle.dispose()
    expect(() => { send(agent, 'late wake') }).toThrow(AgentDisposedError)
    await disposal

    expect(adapter.requests).toHaveLength(1)
    expect(userTexts(agent)).toEqual(['active'])
    expect(agent.inbox.hasPending).toBe(false)
  })

  it('rejects every work submission after disposal begins', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('disposed-work-submissions'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { agent } = handle
    const disposal = handle.dispose()
    const message = createUserMessage({
      content: [{ type: 'text', text: 'must not enter' }],
      source: { kind: 'user' },
    })

    expect(() => { agent.send(message, 'next-turn', true) }).toThrow(AgentDisposedError)
    expect(() => { agent.followup(message) }).toThrow(AgentDisposedError)
    expect(() => { agent.steer(message) }).toThrow(AgentDisposedError)
    expect(() => { agent.inject(message) }).toThrow(AgentDisposedError)
    expect(() => agent.runMaintenance(async () => {})).toThrow(AgentDisposedError)
    expect(agent.inbox.hasPending).toBe(false)

    await disposal
    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    expect(adapter.requests).toEqual([])
    await ctx.fiber.dispose()
  })

  it('keeps disposal as the cancellation cause when a discard listener cancels again', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('dispose-reentrant-cancel'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { agent } = handle
    try {
      send(agent, 'active')
      await expect.poll(() => adapter.requests.length).toBe(1)
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'discard during disposal' }],
        source: { kind: 'user' },
      }))
      let reentered = false
      ctx.on('agent/inbox/discarded', () => {
        if (reentered) return
        reentered = true
        agent.cancel({ kind: 'user' })
      })

      await handle.dispose()

      expect(reentered).toBe(true)
      expect(agent.inbox.hasPending).toBe(false)
      expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason)
        .toEqual({ kind: 'aborted', reason: { kind: 'disposed' } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('cancel after waking send closes its synchronously opened turn without a step', async () => {
    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'drop me first')
    send(agent, 'drop me second')
    agent.cancel({ kind: 'user' })

    await new Promise(r => setTimeout(r, 30))

    expect(userTexts(agent)).toEqual([])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(0)
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    expect(agent.status).toBe('idle')
  })

  it('disposal from the running notification drops queued work before turn start', async () => {
    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('dispose-running-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const agent = handle.agent

    const running = Promise.withResolvers<undefined>()
    let disposalDone: Promise<void> | undefined
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'running') return
      disposalDone = handle.dispose()
      running.resolve(undefined)
    })

    send(agent, 'drop before claim')
    await running.promise
    if (disposalDone === undefined) throw new Error('running listener did not start disposal')
    await disposalDone
    await driverDone(agent)

    expect(agent.status).toBe('idle')
    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    expect(userTexts(agent)).toEqual([])
    expect(adapter.requests).toHaveLength(0)
  })

  it('a whenIdle() waiter registered BEFORE a pre-step cancel resolves (F1 hang guard)', async () => {
    const adapter = new MockAdapter([textResponse('x')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // This waiter cannot rely on a running→idle transition because cancellation
    // drops the turn before it runs; the skip path must settle it directly.
    send(agent, 'q')
    const idle = agent.whenIdle()
    agent.cancel({ kind: 'user' })

    // Must resolve (not hang). A timeout makes the failure a clear test failure.
    await Promise.race([
      idle,
      new Promise((_r, reject) => setTimeout(() => { reject(new Error('whenIdle hung after pre-step cancel')) }, 1000)),
    ])
    expect(agent.status).toBe('idle')
  })

  it('idle-listener cancellation settles its waiter without cancelling later work', async () => {
    const adapter = new MockAdapter([textResponse('first reply'), textResponse('later reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('idle-listener-cancel'), { provider: 'mock', model: 'mock' })

    const replacementRegistered = Promise.withResolvers<undefined>()
    let replacementObservation: Promise<{ status: string; requests: number; turns: number }> | undefined
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'idle' || replacementObservation !== undefined) return
      send(agent, 'cancelled replacement')
      replacementObservation = agent.whenIdle().then(() => ({
        status: agent.status,
        requests: adapter.requests.length,
        turns: agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length,
      }))
      agent.cancel({ kind: 'user' })
      replacementRegistered.resolve(undefined)
    })

    send(agent, 'first')
    await replacementRegistered.promise
    if (replacementObservation === undefined) throw new Error('idle listener did not register replacement work')

    await expect(Promise.race([
      replacementObservation,
      new Promise((_resolve, reject) => setTimeout(() => { reject(new Error('whenIdle hung after idle-listener cancel')) }, 1000)),
    ])).resolves.toEqual({ status: 'idle', requests: 1, turns: 2 })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'later')
    await idle
    expect(adapter.requests).toHaveLength(2)
    expect(userTexts(agent)).toEqual(['first', 'later'])
  })

  it('replacement work queued after idle-listener cancellation replays at convergence', async () => {
    const adapter = new MockAdapter([
      textResponse('first reply'),
      textResponse('replacement reply'),
      textResponse('wake reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('idle-listener-post-cancel-send'), { provider: 'mock', model: 'mock' })

    const replacementRegistered = Promise.withResolvers<undefined>()
    let replacementIdle: Promise<void> | undefined
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'idle' || replacementIdle !== undefined) return
      send(agent, 'cancelled replacement')
      agent.cancel({ kind: 'user' })
      send(agent, 'surviving replacement')
      replacementIdle = agent.whenIdle()
      replacementRegistered.resolve(undefined)
    })

    send(agent, 'first')
    await replacementRegistered.promise
    if (replacementIdle === undefined) throw new Error('idle listener did not register replacement work')
    await replacementIdle

    // The wake sent after the cancel fired is latched: the surviving
    // replacement runs at convergence without a third message.
    expect(adapter.requests).toHaveLength(2)
    expect(userTexts(agent)).toEqual(['first', 'surviving replacement'])
    expect(agent.inbox.nextTurn).toHaveLength(0)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'wake it')
    await idle
    expect(adapter.requests).toHaveLength(3)
    expect(userTexts(agent)).toEqual(['first', 'surviving replacement', 'wake it'])
  })

  it('cancel() mid-step aborts the active turn and drops every queued tail item', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_s, event) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    expect(agent.status).toBe('running')
    send(agent, 'queued tail')
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    expect(reasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(userTexts(agent)).toEqual(['go'])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(adapter.requests).toHaveLength(1)
  })

  it('cancel from an assistant/message observer skips execution but balances replay', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'danger', {}),
      textResponse('recovered after cancellation'),
    ])
    const ctx = await harness(adapter)
    let executions = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'danger',
      description: 'must not run after cancellation',
      parameters: {},
      async execute() {
        executions += 1
        return [{ type: 'text', text: 'ran' }]
      },
    }))
    const agent = await ctx.agentLoop.create(SessionId('cancel-after-assistant-message'), { provider: 'mock', model: 'mock' })
    const dispose = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'assistant/message') {
        agent.cancel({ kind: 'user' })
      }
    })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_session, event) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    send(agent, 'go')
    await waitForIdle(ctx, agent)
    dispose()

    expect(executions).toBe(0)
    expect(reasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    const call = agent.session.snapshotEvents().find(event => event.type === 'tool/call')
    const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result')
    expect(call?.type === 'tool/call' ? call.data.callId : undefined).toBe('c1')
    expect(result?.type === 'tool/result' ? result.data : undefined).toMatchObject({
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text' }],
        isError: true,
      },
      error: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
    })

    send(agent, 'continue safely')
    await waitForIdle(ctx, agent)
    const replayedResult = adapter.requests[1]!.messages.find(message => message.role === 'tool')
    expect(replayedResult).toMatchObject({ toolCallId: 'c1', isError: true })
    expect(reasons).toEqual([
      { kind: 'aborted', reason: { kind: 'user' } },
      { kind: 'completed' },
    ])
  })

  it('a prompt sent AFTER a cancelled turn settles runs normally (marker reset)', async () => {
    const adapter = new MockAdapter(['hang', textResponse('second reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // First turn hangs; cancel it mid-step.
    send(agent, 'first')
    await new Promise(r => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    // The marker must have been reset after the cancelled turn — a fresh prompt
    // runs to completion rather than being dropped by a stale marker.
    send(agent, 'second')
    await waitForIdle(ctx, agent)

    expect(userTexts(agent)).toContain('second')
    // The second turn completed (its reply was streamed).
    const reasons = agent.session.snapshotEvents().filter(e => e.type === 'turn/end')
    expect(reasons.length).toBe(2)
  })

  it('cancel mid-stream finalizes the streamed prefix onto the surface', async () => {
    const adapter = new MockAdapter(['hang', textResponse('after')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('partial-finalize'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    // The prefix the user watched stream is committed as the step's message,
    // carrying the truncation marker and exact embedded stream that delivered it.
    const message = agent.session.snapshotEvents().find(e => e.type === 'assistant/message')
    expect(message?.type === 'assistant/message' ? message.data.message.content : undefined)
      .toEqual([{ type: 'text', text: 'partial' }])
    expect(message?.type === 'assistant/message' ? message.data.interrupted : undefined).toBe(true)
    expect(message?.type === 'assistant/message'
      ? expandAssistantStream(message.data.stream).some(member => (
        member.chunk.type === 'text-delta' && member.chunk.text === 'partial'
      ))
      : false).toBe(true)
    expect(message?.sourceEventSeqs).toBeUndefined()
    const types = agent.session.snapshotEvents().map(e => e.type)
    expect(types.indexOf('assistant/message')).toBeLessThan(types.indexOf('step/end'))
    expect(types.indexOf('step/end')).toBeLessThan(types.indexOf('turn/end'))

    // The next request derives the finalized prefix: the model sees what the user saw.
    send(agent, 'continue')
    await waitForIdle(ctx, agent)
    const replayed = adapter.requests[1]!.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.content)
      .flatMap(b => b.type === 'text' ? [b.text] : [])
    expect(replayed).toContain('partial')
  })

  it('retains terminal replay state when cancellation races the final stream chunk', async () => {
    const response = textResponse('complete')
    const replayState = { response: { id: 'response' }, blocks: ['text-meta'] }
    response[response.length - 1] = {
      type: 'finish', reason: { kind: 'stop' }, replayState,
    }
    const adapter = new MockAdapter([response])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('terminal-cancel-replay'), {
      provider: 'mock', model: 'mock',
    })
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent && frame.type === 'chunk' && frame.chunk.type === 'finish') {
        agent.cancel({ kind: 'user' })
      }
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    const message = agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
    expect(message?.type === 'assistant/message' ? message.data.message.source.replayState : undefined)
      .toEqual(replayState)
    expect(message?.type === 'assistant/message' ? message.data.interrupted : undefined).toBe(true)
    expect(() => Session.fromRestore(
      agent.session.id,
      structuredClone([...agent.session.snapshotEvents()]),
      structuredClone(agent.session.header),
      SessionLogOffset(0),
      'detached',
    )).not.toThrow()
  })

  it('cancel during reasoning-only streaming finalizes the reasoning prefix', async () => {
    const adapter = new MockAdapter([{
      hangAfter: [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: 0, text: 'thinking about it' },
        { type: 'usage', usage: { inputTokens: 7, outputTokens: 4 } },
      ],
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-finalize'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    const message = agent.session.snapshotEvents().find(e => e.type === 'assistant/message')
    expect(message?.type === 'assistant/message' ? message.data.message.content : undefined)
      .toEqual([{ type: 'reasoning', text: 'thinking about it' }])
    // A usage chunk delivered before the cancel travels with the finalized prefix.
    expect(message?.type === 'assistant/message' ? message.data.usage : undefined)
      .toEqual({ inputTokens: 7, outputTokens: 4 })
  })

  it('cancel drops a half-streamed tool call and keeps the completed text before it', async () => {
    const adapter = new MockAdapter([{
      hangAfter: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'reading the file' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'reading the file' } },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 1, id: ToolCallId('c1'), name: 'read', argumentsDelta: '{"pa' },
      ],
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('tool-call-drop'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    // The undispatched call is dropped whole — no dangling tool_use to pair.
    const message = agent.session.snapshotEvents().find(e => e.type === 'assistant/message')
    expect(message?.type === 'assistant/message' ? message.data.message.content : undefined)
      .toEqual([{ type: 'text', text: 'reading the file' }])
    expect(agent.session.snapshotEvents().some(e => e.type === 'tool/call')).toBe(false)
  })

  it('cancel during error recovery does not finalize the failed stream', async () => {
    const adapter = new MockAdapter([[
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'doomed partial' },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER_ERROR' } } },
    ]])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('recovery-cancel'), { provider: 'mock', model: 'mock' })
    // Cancellation lands while agent/request-error is in flight — the window
    // dsh-llm-retry opens when its backoff waits after appending llm/retry.
    ctx.on('agent/request-error', async ({ agent: subject }) => {
      if (subject === agent) subject.cancel({ kind: 'user' })
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    // The failed stream's prefix stays off the surface: clients reset it on
    // retry, and provider failures commit nothing.
    expect(agent.session.snapshotEvents().some(e => e.type === 'assistant/message')).toBe(false)
    const end = agent.session.snapshotEvents().find(e => e.type === 'turn/end')
    expect(end?.type === 'turn/end' ? end.data.reason.kind : undefined).toBe('aborted')
  })

  it('retry retains the failed attempt while the final message embeds only its own stream', async () => {
    const adapter = new MockAdapter([
      [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'doomed partial' },
        { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER_ERROR' } } },
      ],
      textResponse('recovered'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('retry-discards-content'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }))

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    const messages = agent.session.snapshotEvents().filter(e => e.type === 'assistant/message')
    expect(messages).toHaveLength(1)
    const message = messages[0]!
    expect(message.type === 'assistant/message' ? message.data.message.content : undefined)
      .toEqual([{ type: 'text', text: 'recovered' }])
    expect(message.type === 'assistant/message' ? message.data.interrupted : undefined).toBeUndefined()
    const failed = agent.session.snapshotEvents().find(e => e.type === 'assistant/attempt')
    expect(failed?.type === 'assistant/attempt'
      ? expandAssistantStream(failed.data.stream).some(member => (
        member.chunk.type === 'text-delta' && member.chunk.text === 'doomed partial'
      ))
      : false).toBe(true)
    expect(message.type === 'assistant/message'
      ? expandAssistantStream(message.data.stream).some(member => (
        member.chunk.type === 'text-delta' && member.chunk.text === 'doomed partial'
      ))
      : true).toBe(false)
  })

  it('retains a partial attempt when stream middleware rejects without cancellation', async () => {
    const failure = new Error('provider transport failed')
    const adapter = new MockAdapter([[
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'partial before failure' },
    ]])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('provider-stream-rejection'), { provider: 'mock', model: 'mock' })
    ctx.on('llm/stream', async function* (_options, next) {
      for await (const chunk of next()) {
        yield chunk
        if (chunk.type === 'text-delta') throw failure
      }
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    const attempt = agent.session.snapshotEvents().find(event => event.type === 'assistant/attempt')
    expect(attempt?.type === 'assistant/attempt'
      ? expandAssistantStream(attempt.data.stream).map(member => member.chunk)
      : []).toContainEqual({ type: 'text-delta', index: 0, text: 'partial before failure' })
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end', data: { reason: { kind: 'error', error: { message: failure.message } } },
    })
  })

  it('cancel before any visible content finalizes nothing', async () => {
    const adapter = new MockAdapter([{
      hangAfter: [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: ToolCallId('c1'), name: 'read', argumentsDelta: '{"pa' },
      ],
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('nothing-to-finalize'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    expect(agent.session.snapshotEvents().some(e => e.type === 'assistant/message')).toBe(false)
  })

  it('cancel from a synchronous step/start session-event listener drops the step (post-step-start window)', async () => {
    const adapter = new MockAdapter([textResponse('should not stream')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // A step/start session-event listener fires AFTER step/start is appended
    // (and after the pre-step extension point), so cancelling there lands in the SECOND
    // cancel check (the one that must closeStep() to balance the already-open
    // step) — distinct from a turn-start cancel, caught before the step opens.
    let streamed = false
    ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'chunk') streamed = true })
    const dispose = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'step/start') agent.cancel({ kind: 'user' })
    })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_s, event) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    send(agent, 'go')
    await waitForIdle(ctx, agent)
    dispose()

    // No step streamed, the turn ended with the coarse aborted outcome, and the
    // log is balanced (the open step was closed by the cancel branch).
    expect(streamed).toBe(false)
    expect(reasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    const types = agent.session.snapshotEvents().map(e => e.type)
    expect(types.filter(t => t === 'step/start').length).toBe(types.filter(t => t === 'step/end').length)
  })

  it('disposal from a synchronous step/start session-event listener stops before adapter dispatch', async () => {
    const adapter = new MockAdapter([textResponse('should not stream')])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], adapter)

    const handle = await ctx.agents.create({
      sessionId: SessionId('dispose-step-start-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const agent = handle.agent

    let disposalDone: Promise<void> | undefined
    let streamed = false
    ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'chunk') streamed = true })
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'step/start') disposalDone = handle.dispose()
    })

    send(agent, 'go')
    await disposalDone
    await driverDone(agent)

    expect(streamed).toBe(false)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(false)
    const types = agent.session.snapshotEvents().map(e => e.type)
    expect(types.filter(t => t === 'step/start').length).toBe(types.filter(t => t === 'step/end').length)
  })

  it('cancel during the stopping window ends the turn aborted and runs no further step', async () => {
    const adapter = new MockAdapter([textResponse('one'), textResponse('two')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    let steps = 0
    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'step/start') steps += 1
      if (event.type === 'turn/end') reasons.push(event.data.reason)
    })

    let cancelled = false
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      if (subject === agent && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    // Only ONE step ran (the second was cancelled in the stopping window),
    // and the shared turn signal classified the durable outcome as aborted.
    expect(steps).toBe(1)
    expect(reasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
  })

  it('cancel from a synchronous agent/status(running) listener drops the turn (window 2)', async () => {
    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // `agent/status` is synchronous, so cancellation can land before the
    // durable turn-start commit and must drop the reserved work.
    let streamed = false
    ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'chunk') streamed = true })
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'running') agent.cancel({ kind: 'user' })
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)
    dispose()

    // No turn opened, no step streamed, and a later prompt still runs (the marker
    // was reset).
    expect(streamed).toBe(false)
    expect(agent.session.snapshotEvents().some(e => e.type === 'turn/start')).toBe(false)
  })

  it('a running-listener cancellation replays replacement work at convergence', async () => {
    const adapter = new MockAdapter([textResponse('A reply'), textResponse('B reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    let replaced = false
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject !== agent || status !== 'running' || replaced) return
      replaced = true
      agent.cancel({ kind: 'user' })
      send(agent, 'B')
    })

    send(agent, 'A')
    const idle = agent.whenIdle()
    await idle
    dispose()

    // B's wake was latched behind the cancelled driver: it runs on its own.
    expect(userTexts(agent)).toEqual(['B'])
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(adapter.requests).toHaveLength(1)

    const replacementIdle = waitForIdle(ctx, agent)
    send(agent, 'C')
    await replacementIdle
    expect(userTexts(agent)).toEqual(['B', 'C'])
    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(2)
  })

  it('a prompt queued during pre-step cancellation replays at convergence', async () => {
    const adapter = new MockAdapter([textResponse('A reply'), textResponse('B reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'A')
    const idle = agent.whenIdle()
    agent.cancel({ kind: 'user' })
    send(agent, 'B')

    await idle
    expect(userTexts(agent)).toEqual(['B'])
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(adapter.requests).toHaveLength(1)

    const replacementIdle = waitForIdle(ctx, agent)
    send(agent, 'C')
    await replacementIdle
    expect(userTexts(agent)).toEqual(['B', 'C'])
    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(3)
  })

  it("cancel clears the turn's steering — it is not re-enqueued as a fresh turn", async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await new Promise(r => setTimeout(r, 30))
    expect(agent.status).toBe('running')
    // Steer (joins the running turn's steering FIFO), then cancel: the steering
    // must be dropped, NOT re-enqueued as a new queued turn.
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'steer text' }], source: { kind: 'user' } }))
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    // After the cancelled turn settles, the agent is idle with NO follow-up turn
    // started from the dropped steering.
    await new Promise(r => setTimeout(r, 30))
    expect(agent.status).toBe('idle')
    const turnStarts = agent.session.snapshotEvents().filter(e => e.type === 'turn/start')
    expect(turnStarts.length).toBe(1) // only the original (cancelled) turn
    // The steering text was dropped — it never reached the log.
    const flat = agent.session.snapshotEvents()
      .filter(e => e.type === 'user/message')
      .flatMap(e => e.data.content)
      .flatMap(b => b.type === 'text' ? [b.text] : [])
    expect(flat).not.toContain('steer text')
  })

  it('replays replacement work queued synchronously by an abort observer', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('replacement reply'),
      textResponse('wake reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('abort-observer-replacement'), { provider: 'mock', model: 'mock' })

    send(agent, 'original')
    await expect.poll(() => adapter.requests.length).toBe(1)
    const signal = adapter.requests[0]?.signal
    if (signal === undefined) throw new Error('model request omitted its turn signal')
    signal.addEventListener('abort', () => { send(agent, 'replacement') }, { once: true })
    const idle = agent.whenIdle()
    agent.cancel({ kind: 'user' })
    await Promise.race([
      idle,
      new Promise((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error(`replacement did not settle: ${JSON.stringify({
            status: agent.status,
            requests: adapter.requests.length,
            users: userTexts(agent),
            events: agent.session.snapshotEvents().map(event => event.type),
          })}`))
        }, 1000)
      }),
    ])

    // The abort-observer wake was latched: replacement runs at convergence,
    // so the original turn is followed by a completed replacement turn.
    expect(adapter.requests).toHaveLength(2)
    expect(userTexts(agent)).toEqual(['original', 'replacement'])
    expect(agent.inbox.nextTurn).toHaveLength(0)
    const reasons = agent.session.snapshotEvents()
      .filter(event => event.type === 'turn/end')
      .map(event => event.type === 'turn/end' ? event.data.reason : undefined)
    expect(reasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }, { kind: 'completed' }])

    const replacementIdle = waitForIdle(ctx, agent)
    send(agent, 'wake it')
    await replacementIdle
    expect(adapter.requests).toHaveLength(3)
    expect(userTexts(agent)).toEqual(['original', 'replacement', 'wake it'])
  })

  it('keeps the first typed cause for an active turn', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('typed-first-wins'), { provider: 'mock', model: 'mock' })
    const supplied: { kind: 'parent' | 'user' } = { kind: 'parent' }

    send(agent, 'go')
    await expect.poll(() => adapter.requests.length).toBe(1)
    agent.cancel(supplied)
    agent.cancel({ kind: 'user' })
    await waitForIdle(ctx, agent)

    const runtimeReason: unknown = adapter.requests[0]?.signal?.reason
    expect(runtimeReason).toEqual({ kind: 'parent' })
    expect(runtimeReason).toBe(supplied)
    const turnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' && turnEnd.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'parent' },
    })
  })

  it('preserves the first user cancellation when lifecycle teardown races it', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('cancel-dispose-race'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { agent } = handle

    send(agent, 'go')
    await expect.poll(() => adapter.requests.length).toBe(1)
    agent.cancel({ kind: 'user' })
    await handle.dispose()

    const turnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' && turnEnd.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
  })

  it.each([
    'pre-step',
    'system-prompt',
    'request',
    'stopping',
    'tool',
  ] as const)('lets a cooperative %s boundary settle from the explicit turn signal', async (stage) => {
    const adapter = new MockAdapter(stage === 'tool'
      ? [toolCallResponse('blocked-tool', 'blocked', {})]
      : [textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId(`cooperative-${stage}`), { provider: 'mock', model: 'mock' })
    const started = Promise.withResolvers<undefined>()
    const blockUntilAbort = async (signal: AbortSignal): Promise<void> => {
      started.resolve(undefined)
      if (signal.aborted) return
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }

    switch (stage) {
      case 'pre-step':
        ctx.on('agent/pre-step', async ({ agent: subject, signal }, next) => {
          if (subject === agent) await blockUntilAbort(signal)
          return next()
        })
        break
      case 'system-prompt':
        ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
          if (context.agent === agent) {
            if (context.signal === undefined) throw new Error('turn assembly omitted its signal')
            await blockUntilAbort(context.signal)
          }
          return next()
        })
        break
      case 'request':
        ctx.on('agent/request', async ({ agent: subject, signal }, next) => {
          if (subject === agent) await blockUntilAbort(signal)
          return next()
        })
        break
      case 'stopping':
        ctx.on('agent/turn-stopping', async ({ agent: subject, signal }) => {
          if (subject === agent) await blockUntilAbort(signal)
        })
        break
      case 'tool':
        ctx.tools.register(defineContentToolFixture({
          name: 'blocked',
          description: 'wait for cancellation',
          parameters: {},
          execute: async (_args, exec) => {
            if (exec.signal === undefined) throw new Error('tool execution omitted its signal')
            await blockUntilAbort(exec.signal)
            return [{ type: 'text', text: 'cancelled' }]
          },
        }))
        break
    }

    send(agent, 'go')
    await started.promise
    const idle = agent.whenIdle()
    agent.cancel({ kind: 'user' })
    await idle
    const turnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' && turnEnd.data.reason)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    await ctx.fiber.dispose()
  })
})

describe('failed-turn queue priority', () => {
  it.each((['followup', 'steer'] as const).flatMap(method =>
    (['settled', 'error-listener'] as const).map(window => ({ method, window }))))(
    'the first $method leads preserved work from a $window failure and later sends remain FIFO',
    async ({ method, window }) => {
      const failure = { message: 'provider failed', code: 'SERVER' }
      const adapter = new MockAdapter([
        [{ type: 'finish', reason: { kind: 'error', failure } }],
        textResponse('continue reply'),
        textResponse('old step reply'),
        textResponse('old first reply'),
        textResponse('old second reply'),
        textResponse('later reply'),
      ])
      const ctx = await harness(adapter)
      const agent = await ctx.agentLoop.create(SessionId(`failure-priority-${method}-${window}`), { provider: 'mock', model: 'mock' })
      try {
        ctx.on('agent/pre-step', async ({ agent: subject, turn, step }, next) => {
          if (subject === agent && turn === 1 && step === 1) {
            agent.inject(createUserMessage({
              content: [{ type: 'text', text: 'old step' }],
              source: { kind: 'user' },
            }))
            send(agent, 'old first')
            send(agent, 'old second')
          }
          return next()
        })
        if (window === 'error-listener') {
          ctx.on('agent/error', ({ agent: subject }) => {
            if (subject !== agent) return
            submitPriority(agent, method, 'continue')
            send(agent, 'later')
          })
        }

        send(agent, 'active')
        if (window === 'settled') {
          await agent.whenIdle()
          submitPriority(agent, method, 'continue')
          send(agent, 'later')
        }
        await agent.whenIdle()

        expect(userTexts(agent)).toEqual(['active', 'continue', 'old step', 'old first', 'old second', 'later'])
        expect(adapter.requests.map(request => request.messages
          .filter(message => message.role === 'user').at(-1)?.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])))
          .toEqual([['active'], ['continue'], ['old step'], ['old first'], ['old second'], ['later']])
        expect(agent.inbox.nextTurn).toEqual([])
        expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
          .map(event => event.type === 'turn/end' ? event.data.reason : undefined))
          .toEqual([
            { kind: 'error', error: failure },
            { kind: 'completed' },
            { kind: 'completed' },
            { kind: 'completed' },
            { kind: 'completed' },
          ])
      } finally {
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
        await ctx.fiber.dispose()
      }
    },
  )

  it('keeps failure priority when old work arrives before the first turn/end follow-up', async () => {
    const failure = { message: 'provider failed', code: 'SERVER' }
    const adapter = new MockAdapter([
      [{ type: 'finish', reason: { kind: 'error', failure } }],
      textResponse('continue reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
      textResponse('later reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('failure-priority-late-turn-end'), {
      provider: 'mock',
      model: 'mock',
    })
    let followedUp = false
    ctx.on('agent/error', ({ agent: subject }) => {
      if (subject !== agent) return
      for (const text of ['old first', 'old second']) {
        agent.send(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }), 'next-turn', true)
      }
    })
    ctx.on('session/event', (session, event) => {
      if (session !== agent.session || followedUp || event.type !== 'turn/end') return
      followedUp = true
      queueMicrotask(() => {
        send(agent, 'continue')
        send(agent, 'later')
      })
    })

    try {
      send(agent, 'active')
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'continue', 'old first', 'old second', 'later'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['continue'], ['old first'], ['old second'], ['later']])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })
})

describe('max-tokens queue priority', () => {
  it('parks queued work after a truncated turn and lets the next follow-up lead it', async () => {
    const adapter = new MockAdapter([
      maxTokensResponse('truncated reply'),
      textResponse('continued reply'),
      textResponse('queued reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('max-tokens-priority'), {
      provider: 'mock',
      model: 'mock',
    })
    let queued = false
    ctx.on('agent/pre-step', ({ agent: subject, turn, step }, next) => {
      if (subject === agent && turn === 1 && step === 1 && !queued) {
        queued = true
        send(agent, 'old queued work')
      }
      return next()
    })

    try {
      send(agent, 'active')
      await expect.poll(() => adapter.requests).toHaveLength(1)
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active'])
      expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['old queued work'])
      expect(adapter.requests).toHaveLength(1)

      send(agent, 'continue')
      await agent.whenIdle()

      expect(userTexts(agent)).toEqual(['active', 'continue', 'old queued work'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['continue'], ['old queued work']])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })
})

describe('Agent.wake()', () => {
  it('drains existing idle input without adding a message', async () => {
    const adapter = new MockAdapter([textResponse('pending reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-idle-pending'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'already pending' }],
      source: { kind: 'user' },
    }))

    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    agent.wake()
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['already pending'])
    expect(adapter.requests).toHaveLength(1)
    expect(agent.inbox.nextTurn).toEqual([])
    await ctx.fiber.dispose()
  })

  it('does not open a turn when the idle inbox is empty', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-idle-empty'), {
      provider: 'mock',
      model: 'mock',
    })

    agent.wake()
    await Promise.resolve()

    expect(agent.status).toBe('idle')
    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    expect(adapter.requests).toEqual([])
    await ctx.fiber.dispose()
  })

  it('leaves later input parked after a generic rejection until an explicit wake', async () => {
    const adapter = new MockAdapter([textResponse('survivor reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-rejected-parked'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages.some(message => message.content.some(block =>
        block.type === 'text' && block.text === 'reject me'))) {
        agent.inbox.append('next-turn', createUserMessage({
          content: [{ type: 'text', text: 'survivor' }],
          source: { kind: 'user' },
        }))
        return { kind: 'reject' }
      }
      return next()
    })

    send(agent, 'reject me')
    await agent.whenIdle()

    expect(adapter.requests).toEqual([])
    expect(agent.inbox.nextTurn.flatMap(textOf)).toEqual(['survivor'])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)

    agent.wake()
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['survivor'])
    expect(adapter.requests).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('releases remaining work when wake is requested during a rejected pre-step', async () => {
    const adapter = new MockAdapter([textResponse('survivor reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-rejected-latched'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (!messages.some(message => message.content.some(block =>
        block.type === 'text' && block.text === 'reject me'))) return next()
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'survivor' }],
        source: { kind: 'user' },
      }))
      agent.wake()
      return { kind: 'reject' }
    })

    send(agent, 'reject me')
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['survivor'])
    expect(adapter.requests).toHaveLength(1)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
      .map(event => event.type === 'turn/end' ? event.data.reason : undefined))
      .toEqual([{ kind: 'blocked' }, { kind: 'completed' }])
    await ctx.fiber.dispose()
  })

  it('replays a wake requested behind maintenance', async () => {
    const adapter = new MockAdapter([textResponse('after maintenance')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-maintenance'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'after maintenance' }],
      source: { kind: 'user' },
    }))
    const gate = Promise.withResolvers<undefined>()

    const maintenance = agent.runMaintenance(() => gate.promise)
    agent.wake()
    gate.resolve(undefined)
    await maintenance
    await agent.whenIdle()

    expect(userTexts(agent)).toEqual(['after maintenance'])
    expect(adapter.requests).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('does not replay a wake latched behind maintenance after keepInbox cancellation', async () => {
    const adapter = new MockAdapter([textResponse('unexpected after cancel')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('cancel-maintenance-wake'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'preserved queued work' }],
      source: { kind: 'user' },
    }))
    const gate = Promise.withResolvers<undefined>()

    try {
      const maintenance = agent.runMaintenance(() => gate.promise)
      agent.wake()
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      gate.resolve(undefined)
      await maintenance
      await agent.whenIdle()

      expect(adapter.requests).toEqual([])
      expect(agent.inbox.nextTurn).toHaveLength(1)

      send(agent, 'new wake')
      await agent.whenIdle()
      expect(userTexts(agent)).toEqual(['new wake', 'preserved queued work'])
      expect(adapter.requests).toHaveLength(2)
    } finally {
      gate.resolve(undefined)
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('keeps an in-flight whenIdle waiter pending through maintenance replay', async () => {
    const adapter = new MockAdapter([textResponse('after maintenance')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('wake-maintenance-when-idle'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'after maintenance' }],
      source: { kind: 'user' },
    }))
    const maintenanceGate = Promise.withResolvers<undefined>()
    const preStepGate = Promise.withResolvers<undefined>()
    const preStepEntered = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async (_payload, next) => {
      preStepEntered.resolve(undefined)
      await preStepGate.promise
      return next()
    })
    let idleSettled = false
    let idle: Promise<void> | undefined

    try {
      const maintenance = agent.runMaintenance(() => maintenanceGate.promise)
      agent.wake()
      idle = agent.whenIdle().then(() => { idleSettled = true })
      maintenanceGate.resolve(undefined)
      await maintenance
      await preStepEntered.promise

      expect(idleSettled).toBe(false)
      expect(adapter.requests).toHaveLength(0)
      preStepGate.resolve(undefined)
      await idle

      expect(idleSettled).toBe(true)
      expect(userTexts(agent)).toEqual(['after maintenance'])
      expect(adapter.requests).toHaveLength(1)
    } finally {
      maintenanceGate.resolve(undefined)
      preStepGate.resolve(undefined)
      if (idle !== undefined) await idle
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('ignores wakes after disposal, including reentrant inserts while the inbox clears', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('wake-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { agent } = handle
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'discard me' }],
      source: { kind: 'user' },
    })
    agent.inbox.append('next-turn', pending)
    const off = ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => {
      if (subject !== agent || message.id !== pending.id) return
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'reentrant wake' }],
        source: { kind: 'user' },
      }))
      agent.wake()
    })

    await handle.dispose()
    off()

    expect(() => { agent.wake() }).not.toThrow()
    expect(adapter.requests).toEqual([])
    expect(userTexts(agent)).toEqual([])
    expect(agent.inbox.hasPending).toBe(false)
    expect(ctx.sessionProjections.stateOf(agent.session, 'inbox')).toEqual({
      'next-turn': [],
      'next-step': [],
    })
  })

  it('retries durable inbox clearing when disposal fails', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const handle = await ctx.agents.create({
      sessionId: SessionId('disposed-clear-retry'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const { agent } = handle
    const pending = userMessage('discard after disposal retry')
    agent.inbox.append('next-turn', pending)
    const failure = new Error('disposal clear failed')
    const append = vi.spyOn(agent.session, 'append').mockImplementationOnce(() => { throw failure })

    try {
      expect(() => { agent.cancel({ kind: 'disposed' }) }).toThrow(failure)
      expect(ctx.sessionProjections.stateOf(agent.session, 'inbox')).toEqual({
        'next-turn': [pending],
        'next-step': [],
      })

      expect(() => { agent.cancel({ kind: 'disposed' }) }).not.toThrow()
      expect(ctx.sessionProjections.stateOf(agent.session, 'inbox')).toEqual({
        'next-turn': [],
        'next-step': [],
      })
      expect(adapter.requests).toEqual([])
      expect(userTexts(agent)).toEqual([])
      await handle.dispose()
    } finally {
      append.mockRestore()
      await ctx.fiber.dispose()
    }
  })
})
