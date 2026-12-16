/**
 * `SessionCommandController.pause()`/`resume()` drive one live ordinary Agent
 * between the running and paused states: pause requires a running turn, resume
 * requires a paused turn, both reject absent and subagent-owned Sessions.
 * @module dsh-api-session-controller/tests/commands-pause-resume
 */

import { Context } from '@mutantcat/cordis'
import AgentRegistry from '@mutantcat/dsh-agent'
import type { Agent, AgentStatus } from '@mutantcat/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@mutantcat/dsh-agent-loop-testkit'
import { createUserMessage } from '@mutantcat/dsh-llm'
import SessionStore, { SessionId } from '@mutantcat/dsh-session'
import type { SessionRequestId } from '../src/types.ts'
import { snapshotSubagentDescriptor } from '@mutantcat/dsh-subagent'
import { subagentIdentityProjectionDefinition } from '@mutantcat/dsh-subagent/src/projection.ts'
import { describe, expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { createSessionTestRemote, installSessionReadTestServices } from './test-remote.ts'

interface Harness {
  ctx: Context
  controller: SessionCommandController
  agent: Agent
  setStatus: (status: AgentStatus) => void
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
}

async function harness(subagent = false): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  ctx.sessionProjections.register(subagentIdentityProjectionDefinition)
  const sessionId = SessionId('pause-resume-session')
  const session = ctx.sessions.create(sessionId, {
    meta: subagent
      ? { cwd: '/workspace', origin: 'subagent' as const, parentSession: SessionId('offline-parent') }
      : { cwd: '/workspace' },
  })
  if (subagent) {
    session.append('subagent/descriptor', snapshotSubagentDescriptor({
      mode: 'continuable', provider: 'test', label: 'child',
    }))
  }
  const pause = vi.fn()
  const resume = vi.fn()
  const agent = {
    id: session.id,
    session,
    status: 'running',
    ctx,
    pause,
    resume,
  } as unknown as Agent
  await ctx.agents.register(agent)
  const agents = {
    selectionFor: () => ({ current: undefined, assembled: undefined }),
  } as unknown as ApiSessionAgentController
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    agent,
    setStatus: (status) => { (agent as { status: AgentStatus }).status = status },
    pause,
    resume,
  }
}

async function expectFailure(operation: Promise<unknown>, code: string): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code })
}

describe('SessionCommandController.pause()', () => {
  it('parks a running ordinary Agent turn', async () => {
    const { controller, agent, pause } = await harness()
    expect(controller.pause({ sessionId: agent.id })).toEqual({ accepted: true })
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('rejects pausing a turn that is not running', async () => {
    const { controller, agent, pause, setStatus } = await harness()
    setStatus('idle')
    await expectFailure(
      Promise.resolve().then(() => controller.pause({ sessionId: agent.id })),
      'session/not-running',
    )
    expect(pause).not.toHaveBeenCalled()
  })

  it('rejects pausing an already-paused turn', async () => {
    const { controller, agent, setStatus } = await harness()
    setStatus('paused')
    await expectFailure(
      Promise.resolve().then(() => controller.pause({ sessionId: agent.id })),
      'session/not-running',
    )
  })

  it('rejects a Session with no live Agent', async () => {
    const { controller } = await harness()
    await expectFailure(
      Promise.resolve().then(() => controller.pause({ sessionId: SessionId('missing') })),
      'session/not-found',
    )
  })

  it('rejects a subagent-owned Session', async () => {
    const { controller, agent } = await harness(true)
    await expectFailure(
      Promise.resolve().then(() => controller.pause({ sessionId: agent.id })),
      'session/agent-busy',
    )
  })
})

describe('SessionCommandController.resume()', () => {
  it('continues a paused ordinary Agent turn', async () => {
    const { controller, agent, resume, setStatus } = await harness()
    setStatus('paused')
    expect(controller.resume({ sessionId: agent.id })).toEqual({ accepted: true })
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('rejects resuming a turn that is not paused', async () => {
    const { controller, agent, resume, setStatus } = await harness()
    setStatus('running')
    await expectFailure(
      Promise.resolve().then(() => controller.resume({ sessionId: agent.id })),
      'session/not-paused',
    )
    expect(resume).not.toHaveBeenCalled()
  })

  it('rejects a Session with no live Agent', async () => {
    const { controller } = await harness()
    await expectFailure(
      Promise.resolve().then(() => controller.resume({ sessionId: SessionId('missing') })),
      'session/not-found',
    )
  })

  it('rejects a subagent-owned Session', async () => {
    const { controller, agent } = await harness(true)
    await expectFailure(
      Promise.resolve().then(() => controller.resume({ sessionId: agent.id })),
      'session/agent-busy',
    )
  })
})

describe('SessionCommandController.prompt() while paused', () => {
  it('queues the new prompt while paused and resumes the turn before older queued work', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      const loop = await mountAgentLoopTestHarness(ctx)
      const adapter = new MockAdapter([
        'hang',
        textResponse('continued'),
        textResponse('old step reply'),
        textResponse('old first reply'),
        textResponse('old second reply'),
      ])
      ctx.llm.registerAdapter(['mock'], adapter)
      const claimed: string[] = []
      ctx.on('agent/inbox/claimed', ({ message }) => {
        claimed.push(...message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      })
      const agent = await loop.create(SessionId('paused-prompt-priority'), { provider: 'mock', model: 'mock' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'active' }], source: { kind: 'user' } }))
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: 'old step' }],
        source: { kind: 'user' },
      }))

      agent.pause()
      await vi.waitFor(() => { expect(agent.status).toBe('paused') })
      await vi.waitFor(() => {
        expect(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')).toHaveLength(1)
      })
      for (const text of ['old first', 'old second']) {
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      }
      expect(agent.inbox.nextStep.map(message => message.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['old step']])

      const remote = createSessionTestRemote(ctx, {
        defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
        cwd: '/workspace',
      })
      const response = await remote.prompt({
        requestId: 'paused-prompt' as SessionRequestId,
        sessionId: agent.id,
        mode: 'queue',
        content: [{ type: 'text', text: 'continue' }],
      })
      expect(response).toEqual({ ok: true, value: { accepted: true } })
      expect(agent.status).toBe('running')
      await agent.whenIdle()

      expect(claimed).toEqual(['active', 'continue', 'old step', 'old first', 'old second'])
      expect(adapter.requests.map(request => request.messages
        .filter(message => message.role === 'user').at(-1)?.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual([['active'], ['continue'], ['old step'], ['old first'], ['old second']])
      expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message')
        .flatMap(event => event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toEqual(['active', 'continue', 'old step', 'old first', 'old second'])
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
