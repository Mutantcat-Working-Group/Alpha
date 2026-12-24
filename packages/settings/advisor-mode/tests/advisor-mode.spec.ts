import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@mutantcat/cordis'
import type { Agent } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@mutantcat/dsh-agent-loop-testkit'
import { SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION } from '@mutantcat/dsh-session'
import type { SessionEvent, SessionEventMap, SessionHeader } from '@mutantcat/dsh-session'
import JsonlSessionPersistence from '@mutantcat/dsh-session-persistence-jsonl'
import {
  applyAdvisorModeEvent,
  advisorModeProjectionDefinition,
} from '../src/index.ts'
import { advisorSettings, writeAdvisorMode } from '../src/write.ts'
import type { AdvisorModeProjectionState } from '../src/index.ts'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function setup(): Promise<{ ctx: Context; root: Agent; other: Agent }> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-advisor-mode-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.sessionProjections.register(advisorModeProjectionDefinition)
  ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
  const first = await ctx.agentLoop.create(SessionId('advisor-root'), { provider: 'mock', model: 'mock' })
  const second = await ctx.agentLoop.create(SessionId('advisor-other'), { provider: 'mock', model: 'mock' })
  return { ctx, root: first, other: second }
}

function event<T extends 'advisor/mode'>(type: T, data: SessionEventMap[T], seq: number): SessionEvent<T> {
  return { type, data, seq: SessionSeq(seq), time: seq }
}

function init(inheritedEventCount = 0, origin?: 'subagent'): AdvisorModeProjectionState {
  return advisorModeProjectionDefinition.init({
    version: SESSION_FORMAT_VERSION,
    id: SessionId('root'),
    createdAt: 0,
    isSeeded: inheritedEventCount > 0,
    ...(origin === undefined ? {} : { origin }),
  }, SessionLogOffset(inheritedEventCount))
}

describe('advisor mode projection', () => {
  it('defaults off and folds complete replacements', () => {
    const initial = init()
    expect(advisorSettings(undefined)).toEqual({ enabled: false })
    expect(applyAdvisorModeEvent(initial, event('advisor/mode', {
      enabled: true, model: { provider: 'a', model: 'm1' },
    }, 0))).toEqual({
      enabled: true,
      model: { provider: 'a', model: 'm1' },
      inheritedEventCount: 0,
    })
    const enabled = applyAdvisorModeEvent(initial, event('advisor/mode', {
      enabled: true, model: { provider: 'a', model: 'm1' },
    }, 0))
    expect(applyAdvisorModeEvent(enabled, event('advisor/mode', { enabled: false }, 1))).toEqual({
      enabled: false,
      inheritedEventCount: 0,
    })
    expect(applyAdvisorModeEvent(enabled, event('advisor/mode', {
      enabled: true, model: { provider: 'a', model: 'm1' },
    }, 1))).toBe(enabled)
    expect(advisorModeProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(enabled)))).toEqual(enabled)
  })

  it('leaves unrelated events unchanged', () => {
    const initial = init()
    const unrelated = { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } } as SessionEvent
    expect(applyAdvisorModeEvent(initial, unrelated)).toBe(initial)
  })

  it('ignores inherited events for ordinary forks but retains subagent inheritance', () => {
    const inherited = event('advisor/mode', {
      enabled: true, model: { provider: 'a', model: 'm1' },
    }, 0)
    const fork = init(1)
    expect(fork).toEqual({ enabled: false, inheritedEventCount: 1 })
    expect(applyAdvisorModeEvent(fork, inherited)).toBe(fork)
    expect(applyAdvisorModeEvent(fork, event('advisor/mode', { enabled: true }, 1))).toEqual({
      enabled: true,
      inheritedEventCount: 1,
    })

    const subagent = init(1, 'subagent')
    expect(subagent).toEqual({ enabled: false, inheritedEventCount: 0 })
    expect(applyAdvisorModeEvent(subagent, inherited).enabled).toBe(true)
  })

  it('publishes only the durable wire fields', () => {
    const state = init(2)
    const wire = advisorModeProjectionDefinition.wire.view(state)
    expect(wire).toEqual({ enabled: false })
    expect(advisorModeProjectionDefinition.wire.view(state)).toBe(wire)
    expect(advisorModeProjectionDefinition.wire.viewSchema.parse(wire)).toEqual(wire)
    expect(advisorModeProjectionDefinition.stateVersion).toBe(2)
  })

  it('restores the latest own configuration and keeps the fork prefix excluded', async () => {
    const { ctx, root } = await setup()
    root.session.appendIgnorable('advisor/mode', {
      enabled: true, model: { provider: 'a', model: 'm1' },
    })
    const forkHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: SessionId('advisor-fork'), createdAt: 0, isSeeded: true,
    }
    const restored = ctx.sessionProjections.restore(
      {},
      root.session.snapshotEvents(),
      SessionLogOffset(0),
      forkHeader,
      SessionLogOffset(root.session.seq),
    )
    expect(restored.snapshot.values.advisorMode).toEqual({ enabled: false })
    expect(restored.checkpoint.advisorMode?.val).toEqual({ enabled: false, inheritedEventCount: root.session.seq })
  })
})

describe('advisor mode writes', () => {
  it('isolates Sessions and keeps unchanged selections durable', async () => {
    const { ctx, root, other } = await setup()
    const flush = vi.spyOn(ctx.sessions, 'flush')
    await Promise.all([
      writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => ({
        enabled: true, model: { provider: 'a', model: 'm1' },
      })),
      writeAdvisorMode(other.session, ctx.sessions, ctx.sessionProjections, () => ({
        enabled: true, model: { provider: 'b', model: 'm2' },
      })),
    ])
    expect(advisorSettings(ctx.sessionProjections.stateOf(root.session, 'advisorMode'))).toEqual({
      enabled: true, model: { provider: 'a', model: 'm1' },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(other.session, 'advisorMode'))).toEqual({
      enabled: true, model: { provider: 'b', model: 'm2' },
    })
    await expect(writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, current => current))
      .resolves.toEqual({
        settings: { enabled: true, model: { provider: 'a', model: 'm1' } },
        changed: false,
        participated: true,
      })
    expect(root.session.snapshotEvents().filter(event => event.type === 'advisor/mode')).toHaveLength(1)
    expect(flush).toHaveBeenCalledTimes(3)
  })

  it('serializes concurrent selections against the latest committed configuration', async () => {
    const { ctx, root } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const first = writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => ({
      enabled: true, model: { provider: 'a', model: 'm1' },
    }))
    await entered.promise
    const second = writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, current => ({
      enabled: !current.enabled, model: { provider: 'b', model: 'm2' },
    }))
    release.resolve(undefined)
    await first
    await expect(second).resolves.toMatchObject({ changed: true, participated: true })
    expect(advisorSettings(ctx.sessionProjections.stateOf(root.session, 'advisorMode'))).toEqual({
      enabled: false, model: { provider: 'b', model: 'm2' },
    })
  })

  it('keeps later writes usable after a flush failure and does not duplicate retries', async () => {
    const { ctx, root } = await setup()
    const failure = new Error('flush failed')
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(failure)
    const target = { enabled: true, model: { provider: 'a', model: 'm1' } }
    await expect(writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => target))
      .rejects.toBe(failure)
    await expect(writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => target))
      .resolves.toEqual({ settings: target, changed: false, participated: true })
    expect(root.session.snapshotEvents().filter(event => event.type === 'advisor/mode')).toHaveLength(1)
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValueOnce(false)
    await expect(writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => ({
      enabled: false, model: { provider: 'a', model: 'm1' },
    }))).resolves.toEqual({
      settings: { enabled: false, model: { provider: 'a', model: 'm1' } },
      changed: true,
      participated: false,
    })
  })

  it('restores the latest own configuration after reopening a persisted Session', async () => {
    const { ctx, root } = await setup()
    await writeAdvisorMode(root.session, ctx.sessions, ctx.sessionProjections, () => ({
      enabled: true, model: { provider: 'a', model: 'm1' },
    }))
    const persisted = root.session.snapshotEvents()
    const restored = ctx.sessions.create(SessionId('advisor-restored'), { seed: persisted })
    expect(ctx.sessionProjections.snapshot(restored, ['advisorMode']).values.advisorMode).toEqual({
      enabled: true, model: { provider: 'a', model: 'm1' },
    })
  })
})
