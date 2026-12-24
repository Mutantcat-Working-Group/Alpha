/**
 * `Agent.pause()` parks a running turn between steps: the in-flight model step
 * is cut, its delivered prefix settles as an interrupted assistant message,
 * and the turn stays open. `Agent.resume()` continues the turn — the next step
 * reassembles its request from the log, so the model sees everything up to the
 * pause point and keeps going without re-sending the turn's input.
 * @module dsh-agent-loop/tests/pause-resume
 */

import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@mutantcat/dsh-llm'
import { Context } from '@mutantcat/cordis'
import LlmRuntime from '@mutantcat/dsh-llm'
import SessionStore, { SessionId } from '@mutantcat/dsh-session'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime from '@mutantcat/dsh-tools'
import AgentRegistry, { AgentBusyError, type Agent } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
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

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Wait until the mock adapter has recorded at least `count` model requests. */
async function awaitRequests(adapter: MockAdapter, count: number): Promise<void> {
  while (adapter.requests.length < count) await new Promise(resolve => setTimeout(resolve, 5))
}

/** Wait until the session log contains at least `count` events of `type`. */
async function awaitEventCount(agent: Agent, type: string, count: number): Promise<void> {
  while (agent.session.snapshotEvents().filter(event => event.type === type).length < count) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('Agent.pause() / resume()', () => {
  it('pauses and resumes are no-ops outside a running turn', async () => {
    const ctx = await harness(new MockAdapter([textResponse('unused')]))
    const agent = await ctx.agentLoop.create(SessionId('idle-pause'), { provider: 'mock', model: 'mock' })

    expect(agent.status).toBe('idle')
    agent.pause()
    agent.resume()
    expect(agent.status).toBe('idle')
  })

  it('parks the turn between steps and continues it from the pause point', async () => {
    const adapter = new MockAdapter(['hang', textResponse('continued reply')])
    const ctx = await harness(adapter)
    const statuses: string[] = []
    ctx.on('agent/status', ({ status }) => { statuses.push(status) })
    const agent = await ctx.agentLoop.create(SessionId('pause-resume'), { provider: 'mock', model: 'mock' })

    send(agent, 'first prompt')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.pause()
    expect(agent.status).toBe('paused')

    // The cut step settles its delivered prefix as an interrupted message; the
    // turn stays open, so no turn/end is appended while parked.
    await awaitEventCount(agent, 'assistant/message', 1)
    const interrupted = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(interrupted).toHaveLength(1)
    expect(interrupted[0]?.data).toMatchObject({ interrupted: true, message: { content: [{ type: 'text', text: 'partial' }] } })
    expect(agent.session.snapshotEvents().some(event => event.type === 'turn/end')).toBe(false)

    agent.resume()
    expect(agent.status).toBe('running')
    await agent.whenIdle()

    // The turn continued from the pause point: a second model call whose request
    // was reassembled from the log (the interrupted prefix included), then the
    // turn completed normally.
    expect(adapter.requests).toHaveLength(2)
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(end?.data.reason).toEqual({ kind: 'completed' })
    const messages = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(messages).toHaveLength(2)
    expect(messages[1]?.data).toMatchObject({ message: { content: [{ type: 'text', text: 'continued reply' }] } })
    expect(statuses).toContain('paused')
    expect(statuses).toContain('running')
  })

  it('reassembles the resumed request from the log up to the pause point', async () => {
    const adapter = new MockAdapter(['hang', textResponse('after resume')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-reassembly'), { provider: 'mock', model: 'mock' })

    send(agent, 'task to resume')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.pause()
    await awaitEventCount(agent, 'assistant/message', 1)
    agent.resume()
    await agent.whenIdle()

    // The second request must carry the original user message and the
    // interrupted assistant prefix, proving the turn continued rather than
    // re-sending a duplicate turn.
    const secondRequest = adapter.requests[1]
    const roles = (secondRequest?.messages ?? []).map(message => message.role)
    expect(roles).toContain('user')
    expect(roles).toContain('assistant')
    const assistantText = (secondRequest?.messages ?? [])
      .filter(message => message.role === 'assistant')
      .map(message => JSON.stringify(message.content))
      .join('')
    expect(assistantText).toContain('partial')
  })

  it('delivers input queued while parked when the turn resumes', async () => {
    const adapter = new MockAdapter(['hang', textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-queued'), { provider: 'mock', model: 'mock' })

    send(agent, 'first')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.pause()
    await awaitEventCount(agent, 'assistant/message', 1)
    // Queue follow-up input while the turn is parked.
    send(agent, 'queued while paused')

    agent.resume()
    await agent.whenIdle()

    const userMessages = agent.session.snapshotEvents().filter(event => event.type === 'user/message')
    expect(userMessages).toHaveLength(2)
  })

  it('steering a queued turn while parked resumes the current turn', async () => {
    const adapter = new MockAdapter(['hang', textResponse('steered while paused')])
    const ctx = await harness(adapter)
    const statuses: string[] = []
    ctx.on('agent/status', ({ status }) => { statuses.push(status) })
    const agent = await ctx.agentLoop.create(SessionId('pause-steer'), { provider: 'mock', model: 'mock' })

    send(agent, 'first')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))
    agent.pause()
    await awaitEventCount(agent, 'assistant/message', 1)
    expect(agent.status).toBe('paused')

    const queued = createUserMessage({
      content: [{ type: 'text', text: 'queued while paused' }],
      source: { kind: 'user' },
    })
    agent.followup(queued)
    agent.steerPending(queued.id)

    expect(agent.status).toBe('running')
    await agent.whenIdle()
    expect(statuses).toContain('paused')
    expect(adapter.requests).toHaveLength(2)
    expect(agent.inbox.hasPending).toBe(false)
    const prompts = agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    expect(prompts).toEqual(['first', 'queued while paused'])
  })

  it('runs only the first follow-up submitted while paused ahead of older queued turns', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('new reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
      textResponse('later reply'),
    ])
    const ctx = await harness(adapter)
    const partial = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial.resolve(undefined)
    })
    const agent = await ctx.agentLoop.create(SessionId('pause-priority'), { provider: 'mock', model: 'mock' })

    try {
      send(agent, 'first prompt')
      await partial.promise
      send(agent, 'old first')
      send(agent, 'old second')

      agent.pause()
      send(agent, 'new')
      send(agent, 'later')
      expect(agent.inbox.nextTurn.map(message => JSON.stringify(message.content))).toEqual([
        expect.stringContaining('new'),
        expect.stringContaining('old first'),
        expect.stringContaining('old second'),
        expect.stringContaining('later'),
      ])

      agent.resume()
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['first prompt', 'new', 'old first', 'old second', 'later'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps priority available when the leading message cannot be appended', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('retry reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
    ])
    const ctx = await harness(adapter)
    const partial = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial.resolve(undefined)
    })
    const agent = await ctx.agentLoop.create(SessionId('pause-priority-append-failure'), {
      provider: 'mock',
      model: 'mock',
    })

    try {
      send(agent, 'first prompt')
      await partial.promise
      send(agent, 'old first')
      send(agent, 'old second')
      agent.pause()

      vi.spyOn(agent.session, 'append').mockImplementationOnce(() => {
        throw new Error('append unavailable')
      })
      expect(() => { send(agent, 'failed priority') }).toThrow('append unavailable')
      send(agent, 'retry')

      expect(agent.inbox.nextTurn.flatMap(message =>
        message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual(['retry', 'old first', 'old second'])

      agent.resume()
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['first prompt', 'retry', 'old first', 'old second'])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('rejects a reentrant priority submit while the inbox clears without consuming priority', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-priority-clear-reentrant'), {
      provider: 'mock',
      model: 'mock',
    })
    const off = ctx.on('agent/inbox/discarded', ({ agent: subject }) => {
      if (subject !== agent) return
      expect(() => { send(agent, 'rejected while clearing') }).toThrow(AgentBusyError)
    })

    try {
      send(agent, 'active')
      await awaitRequests(adapter, 1)
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'old' }],
        source: { kind: 'user' },
      }))
      agent.pause()

      agent.inbox.clear()

      expect(agent.inbox.nextTurn).toEqual([])
      expect(agent.inbox.nextStep).toEqual([])
      agent.inbox.append('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'old after clear' }],
        source: { kind: 'user' },
      }))
      send(agent, 'retry')
      expect(agent.inbox.nextTurn.flatMap(message =>
        message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual(['retry', 'old after clear'])
    } finally {
      off()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('keeps later steering FIFO after the first paused steer leads older work', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('new first reply'),
      textResponse('new second reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
    ])
    const ctx = await harness(adapter)
    const partial = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial.resolve(undefined)
    })
    const agent = await ctx.agentLoop.create(SessionId('pause-steer-order'), {
      provider: 'mock',
      model: 'mock',
    })

    try {
      send(agent, 'first prompt')
      await partial.promise
      send(agent, 'old first')
      send(agent, 'old second')
      agent.pause()
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'new first' }], source: { kind: 'user' } }))
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'new second' }], source: { kind: 'user' } }))

      expect(agent.inbox.nextStep.flatMap(message =>
        message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual(['new first', 'new second'])

      agent.resume()
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['first prompt', 'new first', 'new second', 'old first', 'old second'])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('forces priority steering ahead of old steps and turns after resume', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('new reply'),
      textResponse('old step reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
    ])
    const ctx = await harness(adapter)
    const partial = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial.resolve(undefined)
    })
    const agent = await ctx.agentLoop.create(SessionId('pause-forced-steer-order'), {
      provider: 'mock',
      model: 'mock',
    })
    try {
      send(agent, 'first prompt')
      await partial.promise
      send(agent, 'old first')
      send(agent, 'old second')
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'old step' }], source: { kind: 'user' } }))
      agent.pause()
      agent.resume()
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'new' }], source: { kind: 'user' } }), {
        priority: true,
      })
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['first prompt', 'new', 'old step', 'old first', 'old second'])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('keeps cancellation priority when resume races the aborted driver', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('new reply'),
      textResponse('old reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-cancel-resume-priority'), {
      provider: 'mock',
      model: 'mock',
    })

    try {
      send(agent, 'active')
      await awaitRequests(adapter, 1)
      send(agent, 'old')

      agent.pause()
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.resume()
      send(agent, 'new')
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['active', 'new', 'old'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['new'], ['old']])
    } finally {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('does not grant priority to a follow-up reentered from the priority insert', async () => {
    const adapter = new MockAdapter([
      'hang',
      textResponse('resume reply'),
      textResponse('new reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
      textResponse('reentrant reply'),
      textResponse('later reply'),
    ])
    const ctx = await harness(adapter)
    const partial = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') partial.resolve(undefined)
    })
    const agent = await ctx.agentLoop.create(SessionId('pause-priority-reentrant'), {
      provider: 'mock',
      model: 'mock',
    })
    const off = ctx.on('agent/inbox/inserted', ({ message }) => {
      if (!message.content.some(block => block.type === 'text' && block.text === 'new')) return
      send(agent, 'reentrant')
    })

    try {
      send(agent, 'first prompt')
      await partial.promise
      send(agent, 'old first')
      send(agent, 'old second')

      agent.pause()
      send(agent, 'new')
      send(agent, 'later')
      expect(agent.inbox.nextTurn.flatMap(message =>
        message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual(['new', 'old first', 'old second', 'reentrant', 'later'])

      agent.resume()
      await agent.whenIdle()

      const prompts = agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      expect(prompts).toEqual(['first prompt', 'new', 'old first', 'old second', 'reentrant', 'later'])
    } finally {
      off()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
  })

  it('treats a second pause of a parked turn as a no-op', async () => {
    const adapter = new MockAdapter(['hang', textResponse('after')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-twice'), { provider: 'mock', model: 'mock' })

    send(agent, 'prompt')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.pause()
    await awaitEventCount(agent, 'assistant/message', 1)
    agent.pause()
    expect(agent.status).toBe('paused')

    agent.resume()
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
  })

  it('cancelling a parked turn ends it aborted and returns to idle', async () => {
    const adapter = new MockAdapter(['hang', textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pause-cancel'), { provider: 'mock', model: 'mock' })

    send(agent, 'prompt')
    await awaitRequests(adapter, 1)
    await new Promise(resolve => setTimeout(resolve, 30))

    agent.pause()
    await awaitEventCount(agent, 'assistant/message', 1)

    agent.cancel({ kind: 'user' })
    await agent.whenIdle()

    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(end?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    expect(agent.status).toBe('idle')
  })
})
