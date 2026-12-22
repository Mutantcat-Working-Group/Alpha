/**
 * Session Controller collaboration-mode behavior: per-Session durable selection,
 * durability confirmation, retry semantics, and active-turn preservation.
 */

import { Context } from '@mutantcat/cordis'
import AgentRegistry from '@mutantcat/dsh-agent'
import type { Agent } from '@mutantcat/dsh-agent'
import SessionStore, { SessionId } from '@mutantcat/dsh-session'
import type { SessionEvent } from '@mutantcat/dsh-session'
import type { SessionSetCollaborationModeRequest } from '../src/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { createSessionTestRemote } from './test-remote.ts'

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly cancel: ReturnType<typeof vi.fn>
  readonly interruptModelStep: ReturnType<typeof vi.fn>
  readonly remote: ReturnType<typeof createSessionTestRemote>
}

async function harness(origin?: 'subagent', durable: boolean | 'no-writer' = true): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  ctx.provide('advisorModeCapability', true)
  ctx.provide('teamModeCapability', true)
  ctx.provide('swarmModeCapability', true)
  if (durable === 'no-writer') {
    ctx.provide('sessionPersistence', { flushSession: async () => false } as never)
  } else if (durable) {
    ctx.provide('sessionPersistence', { flushSession: async () => true } as never)
  }
  const sessionId = SessionId(origin === 'subagent' ? 'collaboration-child' : 'collaboration-root')
  const session = ctx.sessions.create(sessionId, {
    meta: origin === undefined
      ? { cwd: '/workspace' }
      : { cwd: '/workspace', origin, parentSession: SessionId('collaboration-parent') },
  })
  const agent = {
    id: session.id,
    session,
    status: 'running',
    ctx,
    cancel: vi.fn(),
    interruptModelStep: vi.fn(() => false),
  } as unknown as Agent
  await ctx.agents.register(agent)
  const remote = createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test' }),
    cwd: '/workspace',
  })
  const cancel = vi.fn()
  const interruptModelStep = vi.fn(() => false)
  agent.cancel = cancel
  agent.interruptModelStep = interruptModelStep
  return { ctx, agent, cancel, interruptModelStep, remote }
}

async function settle(target: Harness): Promise<void> {
  await Promise.allSettled([target.ctx.fiber.dispose()])
}

describe('SessionController collaboration mode', () => {
  it('persists each collaboration mode and isolates unrelated Sessions', async () => {
    const target = await harness()
    try {
      const other = target.ctx.sessions.create(SessionId('collaboration-other'), {
        meta: { cwd: '/workspace' },
      })
      const flushed: SessionId[] = []
      target.ctx.on('session/flush', (session) => { flushed.push(session.id) })

      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'team',
      })).toEqual({ ok: true, value: { mode: 'team' } })
      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'swarm',
      })).toEqual({ ok: true, value: { mode: 'swarm' } })

      expect(flushed).toEqual([target.agent.id, target.agent.id])
      expect(target.ctx.sessionProjections.stateOf(target.agent.session, 'collaborationMode')?.mode)
        .toBe('swarm')
      expect(target.ctx.sessionProjections.stateOf(other, 'collaborationMode')?.mode).toBe('off')
      expect(target.ctx.sessionProjections.snapshot(other).values.collaborationMode).toEqual({ mode: 'off' })
      expect(target.cancel).not.toHaveBeenCalled()
      expect(target.interruptModelStep).not.toHaveBeenCalled()
      expect(target.agent.status).toBe('running')
    } finally {
      await settle(target)
    }
  })

  it('retries the durability barrier for the same mode without appending a duplicate event', async () => {
    const target = await harness()
    try {
      let failFlush = true
      const flushed: SessionId[] = []
      target.ctx.on('session/flush', (session) => {
        flushed.push(session.id)
        if (failFlush) return Promise.reject(new Error('disk full'))
      })

      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'team',
      })).toMatchObject({
        ok: false,
        error: { code: 'gateway/internal', message: /disk full/ },
      })
      const eventsAfterFailure = target.agent.session.snapshotEvents()
        .filter((event: SessionEvent) => event.type === 'collaboration/mode')
      expect(eventsAfterFailure).toHaveLength(1)

      failFlush = false
      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'team',
      })).toEqual({ ok: true, value: { mode: 'team' } })
      const eventsAfterRetry = target.agent.session.snapshotEvents()
        .filter((event: SessionEvent) => event.type === 'collaboration/mode')
      expect(eventsAfterRetry).toHaveLength(1)
      expect(flushed).toEqual([target.agent.id, target.agent.id])
    } finally {
      await settle(target)
    }
  })

  it('reports a missing durability listener instead of claiming persistence', async () => {
    const target = await harness(undefined, false)
    try {
      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'team',
      })).toMatchObject({
        ok: false,
        error: {
          code: 'gateway/internal',
          message: /no session durability listener/,
        },
      })
      expect(target.ctx.sessionProjections.stateOf(target.agent.session, 'collaborationMode')?.mode)
        .toBe('team')
    } finally {
      await settle(target)
    }
  })

  it('does not count unrelated flush listeners as a durable writer', async () => {
    const target = await harness(undefined, false)
    try {
      target.ctx.on('session/flush', () => undefined)
      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'team',
      })).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    } finally {
      await settle(target)
    }
  })

  it('rejects a mounted persistence backend that has no active writer', async () => {
    const target = await harness(undefined, 'no-writer')
    try {
      expect(await target.remote.setCollaborationMode({
        sessionId: target.agent.id,
        mode: 'swarm',
      })).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    } finally {
      await settle(target)
    }
  })

  it('rejects unknown modes and addressed subagent Sessions', async () => {
    const ordinary = await harness()
    const child = await harness('subagent')
    try {
      expect(await ordinary.remote.setCollaborationMode({
        sessionId: ordinary.agent.id,
        mode: 'invalid' as SessionSetCollaborationModeRequest['mode'],
      })).toMatchObject({
        ok: false,
        error: { code: 'gateway/bad-request' },
      })
      expect(await child.remote.setCollaborationMode({
        sessionId: child.agent.id,
        mode: 'team',
      })).toMatchObject({
        ok: false,
        error: { code: 'session/agent-busy' },
      })
      expect(child.agent.session.snapshotEvents()
        .filter(event => event.type === 'collaboration/mode')).toEqual([])
    } finally {
      await settle(ordinary)
      await settle(child)
    }
  })

  it('rejects runtime-owned Agents even when their durable header has no subagent lineage', async () => {
    const target = await harness()
    try {
      const parent = target.agent
      const session = target.ctx.sessions.create(SessionId('runtime-owned-child'))
      const child = {
        id: session.id,
        session,
        status: 'running',
        ctx: target.ctx,
        cancel: vi.fn(),
        interruptModelStep: vi.fn(() => false),
      } as unknown as Agent
      const detach = target.ctx.agents.enter(child, parent)
      await target.ctx.agents.announce(child, 'startup')
      try {
        expect(await target.remote.setCollaborationMode({
          sessionId: child.id,
          mode: 'team',
        })).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
        expect(await target.remote.cancel({ sessionId: child.id }))
          .toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
        expect(session.snapshotEvents()
          .filter(event => event.type === 'collaboration/mode')).toEqual([])
      } finally {
        detach()
      }
    } finally {
      await settle(target)
    }
  })

  it('reports optional controls from the Agent preset instead of another preset', async () => {
    const target = await harness()
    try {
      target.ctx.provide('agentPresets', {
        serviceFor: (_agent: Agent, name: string) => name === 'advisorModeCapability' ? true : undefined,
      } as never)
      expect(await target.remote.capabilities({ sessionId: target.agent.id })).toEqual({
        ok: true, value: { advisor: true, team: false, swarm: false },
      })
    } finally {
      await settle(target)
    }
  })

  it('rejects enabling a collaboration mode that the Agent preset does not provide', async () => {
    const target = await harness()
    try {
      target.ctx.provide('agentPresets', { serviceFor: () => undefined } as never)
      expect(await target.remote.setCollaborationMode({ sessionId: target.agent.id, mode: 'swarm' }))
        .toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
      expect(target.agent.session.snapshotEvents()
        .filter(event => event.type === 'collaboration/mode')).toEqual([])
    } finally {
      await settle(target)
    }
  })
})
