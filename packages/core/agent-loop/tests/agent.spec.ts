import { createUserMessage } from '@mutantcat/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import AgentRegistry, { type Agent } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import LlmRuntime from '@mutantcat/dsh-llm'
import type { MessageSource } from '@mutantcat/dsh-llm'
import type { ContextFormed } from '@mutantcat/dsh-llm'
import SessionStore, { SessionId } from '@mutantcat/dsh-session'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime from '@mutantcat/dsh-tools'
import { MockAdapter, textResponse } from './mock-adapter.ts'

declare module '@mutantcat/dsh-llm' {
  interface MessageSourceMap {
    'p': { kind: 'p' } & ContextFormed
    'test': { kind: 'test' } & ContextFormed
  }
}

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

describe('Agent', () => {
  it('keeps atomically moved steering pending when the durable move fails', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('steer-pending-observer'), { provider: 'mock', model: 'mock' })
    const queued = createUserMessage({ content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', queued)
    const append = vi.spyOn(agent.session, 'append')
      .mockImplementationOnce(() => { throw new Error('durable move rejected steering') })
    expect(() => { agent.steerPending(queued.id) }).toThrow('durable move rejected steering')
    append.mockRestore()
    expect(agent.inbox.nextTurn).toEqual([queued])
    expect(agent.inbox.nextStep).toEqual([])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')).toHaveLength(1)
    await agent.whenIdle()
  })

  it('moves queued steering ahead of older turns while the model is running', async () => {
    let observedStatus: string | undefined
    let observedTurns: readonly ReturnType<typeof createUserMessage>[] | undefined
    let observedSteps: readonly ReturnType<typeof createUserMessage>[] | undefined
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'steer' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } })
    const live: { agent?: Agent } = {}
    const adapter = new MockAdapter([() => {
      const agent = live.agent
      if (agent === undefined) throw new Error('agent was not created before the response')
      observedStatus = agent.status
      agent.steerPending(second.id)
      observedTurns = agent.inbox.nextTurn
      observedSteps = agent.inbox.nextStep
      return textResponse('first response')
    }, textResponse('steering response'), textResponse('third turn')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('steer-pending-running'), { provider: 'mock', model: 'mock' })
    live.agent = agent
    agent.followup(first)
    agent.followup(second)
    agent.followup(third)

    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    expect(observedStatus).toBe('running')
    expect(observedTurns).toEqual([third])
    expect(observedSteps).toEqual([second])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message')
      .map(event => event.type === 'user/message' ? event.data : undefined))
      .toEqual([first, second, third])
    expect(agent.inbox.hasPending).toBe(false)
  })

  it('claims a FIFO steering batch together in one request', async () => {
    const first = createUserMessage({ content: [{ type: 'text', text: 'first steer' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second steer' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'later turn' }], source: { kind: 'user' } })
    const adapter = new MockAdapter([textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('steer-pending-batch'), { provider: 'mock', model: 'mock' })
    agent.inbox.append('next-turn', first)
    agent.inbox.append('next-turn', second)
    agent.steerPendingBatch([first.id, second.id])
    agent.followup(third)

    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[0]?.messages.filter(message => message.role === 'user'
      && JSON.stringify(message.content).match(/first steer|second steer/))
      .map(message => JSON.stringify(message.content)))
      .toEqual([JSON.stringify(first.content), JSON.stringify(second.content)])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/moved')).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message')
      .map(event => event.type === 'user/message' ? event.data : undefined))
      .toEqual([first, second, third])
  })

  it('idle inject() durably stages context without opening a turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'context' }], source: { kind: 'p' } }))

    expect(agent.session.snapshotEvents().map(event => event.type)).toEqual(['agent/inbox/spliced'])
    expect(agent.status).toBe('idle')
    expect(adapter.requests).toHaveLength(0)
    await agent.whenIdle()
  })

  it('inject() preserves an unknown producer source', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    const source = { kind: 'unknown-producer' } as unknown as MessageSource
    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'empty plugin source' }], source }))

    const injected = agent.session.snapshotEvents().at(-1)
    expect(injected?.type === 'agent/inbox/spliced' && injected.data.inserted[0]?.source)
      .toEqual({ kind: 'unknown-producer' })
  })

  it('emits exact inserted, claimed, and discarded inbox messages', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('inbox-events'), { provider: 'mock', model: 'mock' })
    const inserted: unknown[] = []
    const claimed: unknown[] = []
    const discarded: unknown[] = []
    const lifecycle: string[] = []
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/start') lifecycle.push('turn/start')
    })
    ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
      if (subject === agent) inserted.push({ message })
    })
    ctx.on('agent/inbox/claimed', ({ agent: subject, message, turn }) => {
      if (subject === agent) {
        lifecycle.push('agent/inbox/claimed')
        claimed.push({ message, turn })
      }
    })
    ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => {
      if (subject === agent) discarded.push({ message })
    })
    const context = createUserMessage({
      content: [{ type: 'text', text: 'discard me' }],
      source: { kind: 'test' },
    })
    agent.inject(context)
    agent.inbox.remove(context.id)
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.followup(prompt)
    await agent.whenIdle()

    expect(inserted).toEqual([{ message: context }, { message: prompt }])
    expect(discarded).toEqual([{ message: context }])
    expect(claimed).toEqual([{ message: prompt, turn: 1 }])
    expect(lifecycle).toEqual(['turn/start', 'agent/inbox/claimed'])
  })

  it('idle inject() rejects invalid input before enqueue', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    expect(() => {
      agent.inject(createUserMessage({ content: [{ type: 'text', text: 'x', bad: 1n } as never], source: { kind: 'p' } }))
    }).toThrow(/non-JSON-serializable/)
    expect(agent.session.snapshotEvents()).toHaveLength(0)
  })

  it('steer() while idle becomes a woken prompt turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'steer idle' }], source: { kind: 'test' } }))
    await agent.whenIdle()

    expect(agent.session.snapshotEvents().some(event => event.type === 'user/message')).toBe(true)
    expect(adapter.requests).toHaveLength(1)
  })

  it('emits one running and idle transition for one completed turn', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    const statuses: string[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })

    send(agent, 'hi')
    await agent.whenIdle()

    expect(statuses).toEqual(['running', 'idle'])
  })

  it('whenIdle() resolves immediately without active work', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    await agent.whenIdle()

    expect(agent.status).toBe('idle')
  })

  it('whenIdle() waits for active work until explicit cancellation', async () => {
    const ctx = await harness(new MockAdapter(['hang']))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'queued')
    let settled = false
    const idle = agent.whenIdle().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    agent.cancel({ kind: 'user' })
    await idle
    expect(agent.status).toBe('idle')
  })

  it('contains a throwing status listener on both transitions', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/status', ({ status }) => {
      throw new Error(`bad ${status} listener`)
    })

    send(agent, 'go')
    await agent.whenIdle()

    expect(agent.status).toBe('idle')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('agent event "agent/status" listener threw'),
    )
  })
})
