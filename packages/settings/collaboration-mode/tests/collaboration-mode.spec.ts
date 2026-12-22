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
  applyCollaborationModeEvent,
  collaborationModeProjectionDefinition,
  collaborationModeState,
} from '../src/index.ts'
import { writeCollaborationMode } from '../src/write.ts'
import type { CollaborationModeProjectionState } from '../src/index.ts'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

interface ModeHarness {
  ctx: Context
  root: Agent
  other: Agent
}

async function setup(): Promise<ModeHarness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-collaboration-mode-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.sessionProjections.register(collaborationModeProjectionDefinition)
  ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
  const first = await ctx.agentLoop.create(SessionId('mode-root'), { provider: 'mock', model: 'mock' })
  const second = await ctx.agentLoop.create(SessionId('mode-other'), { provider: 'mock', model: 'mock' })
  return { ctx, root: first, other: second }
}

function event<T extends 'collaboration/mode' | 'swarm/mode'>(
  type: T, data: SessionEventMap[T], seq: number,
): SessionEvent<T> {
  return { type, data, seq: SessionSeq(seq), time: seq } as SessionEvent<T>
}

function init(inheritedEventCount = 0): CollaborationModeProjectionState {
  return collaborationModeProjectionDefinition.init({
    version: SESSION_FORMAT_VERSION, id: SessionId('root'), createdAt: 0, isSeeded: inheritedEventCount > 0,
  }, SessionLogOffset(inheritedEventCount))
}

describe('collaboration mode projection', () => {
  it('folds complete Team/Swarm replacements and legacy Swarm toggles', () => {
    const initial = init()
    expect(collaborationModeState({}, {
      stateOf: () => initial,
    })).toBe('off')
    const team = applyCollaborationModeEvent(initial, event('collaboration/mode', { mode: 'team' }, 0))
    expect(team).toEqual({ mode: 'team', inheritedEventCount: 0 })
    const swarm = applyCollaborationModeEvent(team, event('collaboration/mode', { mode: 'swarm' }, 1))
    expect(swarm.mode).toBe('swarm')
    expect(applyCollaborationModeEvent(swarm, event('swarm/mode', { active: false }, 2)).mode).toBe('off')
    const legacyOn = applyCollaborationModeEvent(team, event('swarm/mode', { active: true }, 2))
    expect(legacyOn.mode).toBe('swarm')
    expect(applyCollaborationModeEvent(legacyOn, event('swarm/mode', { active: false }, 3)).mode).toBe('off')
    expect(applyCollaborationModeEvent(swarm, event('swarm/mode', { active: false }, 4)).mode).toBe('off')
    expect(applyCollaborationModeEvent(team, event('swarm/mode', { active: false }, 5))).toBe(team)
    expect(applyCollaborationModeEvent(team, event('collaboration/mode', { mode: 'team' }, 6))).toBe(team)
    expect(collaborationModeProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(swarm)))).toEqual(swarm)
  })

  it('ignores inherited mode events but applies the fork-owned suffix', () => {
    const inheritedTeam = event('collaboration/mode', { mode: 'team' }, 0)
    const inheritedSwarm = event('swarm/mode', { active: true }, 1)
    const state = init(2)
    expect(applyCollaborationModeEvent(state, inheritedTeam)).toBe(state)
    expect(applyCollaborationModeEvent(state, inheritedSwarm)).toBe(state)
    expect(applyCollaborationModeEvent(state, event('collaboration/mode', { mode: 'team' }, 2)))
      .toEqual({ mode: 'team', inheritedEventCount: 2 })
    expect(applyCollaborationModeEvent(state, event('swarm/mode', { active: true }, 2)).mode).toBe('swarm')
    expect(collaborationModeProjectionDefinition.init({
      version: SESSION_FORMAT_VERSION, id: SessionId('fork'), createdAt: 0, isSeeded: true,
    }, SessionLogOffset(2))).toEqual({ mode: 'off', inheritedEventCount: 2 })
  })

  it('reuses stable wire values and leaves unrelated events unchanged', () => {
    const initial = init()
    const unrelated = { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } } as SessionEvent
    expect(applyCollaborationModeEvent(initial, unrelated)).toBe(initial)
    for (const mode of ['off', 'team', 'swarm'] as const) {
      const state = { ...initial, mode }
      const value = collaborationModeProjectionDefinition.wire.view(state)
      expect(value).toEqual({ mode })
      expect(collaborationModeProjectionDefinition.wire.view(state)).toBe(value)
      expect(collaborationModeProjectionDefinition.wire.viewSchema.parse(value)).toEqual(value)
    }
    expect(() => collaborationModeProjectionDefinition.wire.view({ ...initial, mode: 'invalid' } as never))
      .toThrow('unsupported collaboration mode invalid')
  })

  it('publishes per-Session changes through registered live projections', async () => {
    const { ctx, root, other } = await setup()
    const changed = vi.fn()
    ctx.sessionProjections.onChanged(changed)
    root.session.appendIgnorable('collaboration/mode', { mode: 'team' })
    expect(changed).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenLastCalledWith(
      root.session, 'collaborationMode', { mode: 'team' }, root.session.snapshotEvents().at(-1)!.seq,
    )
    expect(ctx.sessionProjections.stateOf(root.session, 'collaborationMode')?.mode).toBe('team')
    expect(ctx.sessionProjections.stateOf(other.session, 'collaborationMode')?.mode).toBe('off')
    await vi.waitFor(() => {
      expect(ctx.sessionProjections.stateOf(root.session, 'collaborationMode')?.mode).toBe('team')
    })
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('team')
    expect(collaborationModeState(other.session, ctx.sessionProjections)).toBe('off')
    root.session.append('turn/start', { turn: 1 })
    expect(changed).toHaveBeenCalledOnce()
  })

  it('keeps the inherited prefix excluded when restoring a fork checkpoint', async () => {
    const { ctx, root } = await setup()
    const parentEvents = [
      event('collaboration/mode', { mode: 'team' }, 0),
      event('collaboration/mode', { mode: 'swarm' }, 1),
    ]
    const forkHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: SessionId('mode-fork'), createdAt: 0, isSeeded: true,
    }
    const restored = ctx.sessionProjections.restore(
      {}, parentEvents, SessionLogOffset(0), forkHeader, SessionLogOffset(2),
    )
    expect(restored.snapshot.values.collaborationMode).toEqual({ mode: 'off' })
    expect(restored.checkpoint.collaborationMode?.val).toEqual({ mode: 'off', inheritedEventCount: 2 })
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('off')
  })
})

describe('collaboration mode writes', () => {
  it('isolates concurrent roots and keeps unchanged selections durable', async () => {
    const { ctx, root, other } = await setup()
    const flush = vi.spyOn(ctx.sessions, 'flush')
    await Promise.all([
      writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team'),
      writeCollaborationMode(other.session, ctx.sessions, ctx.sessionProjections, () => 'swarm'),
    ])
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('team')
    expect(collaborationModeState(other.session, ctx.sessionProjections)).toBe('swarm')
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team'))
      .resolves.toEqual({ mode: 'team', changed: false, participated: true })
    expect(root.session.snapshotEvents().filter(event => event.type === 'collaboration/mode')).toHaveLength(1)
    expect(flush).toHaveBeenCalledTimes(3)
  })

  it('serializes selections against the latest committed mode', async () => {
    const { ctx, root } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    const seen: CollaborationModeProjectionState['mode'][] = []
    const first = writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, (current) => {
      seen.push(current)
      return 'team'
    })
    await entered.promise
    const second = writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, (current) => {
      seen.push(current)
      return current === 'team' ? 'swarm' : 'off'
    })
    release.resolve(undefined)
    await expect(first).resolves.toEqual({ mode: 'team', changed: true, participated: true })
    await expect(second).resolves.toEqual({ mode: 'swarm', changed: true, participated: true })
    expect(seen).toEqual(['off', 'team'])
    expect(root.session.snapshotEvents().filter(event => event.type === 'collaboration/mode')
      .map(event => event.data.mode)).toEqual(['team', 'swarm'])
  })

  it('keeps later writes usable after a flush rejection and reports participation', async () => {
    const { ctx, root } = await setup()
    const failure = new Error('flush failed')
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValueOnce(failure)
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team'))
      .rejects.toBe(failure)
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('team')
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team'))
      .resolves.toEqual({ mode: 'team', changed: false, participated: true })
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValueOnce(false)
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'off'))
      .resolves.toEqual({ mode: 'off', changed: true, participated: false })
  })

  it('continues the per-Session queue after a synchronous selection failure', async () => {
    const { ctx, root } = await setup()
    const failure = new Error('selection failed')
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => {
      throw failure
    })).rejects.toBe(failure)
    await expect(writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team'))
      .resolves.toEqual({ mode: 'team', changed: true, participated: true })
    expect(collaborationModeState(root.session, { stateOf: () => undefined })).toBe('off')
  })

  it('runs a queued selection after the preceding flush rejects', async () => {
    const { ctx, root } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async () => {
      entered.resolve(undefined)
      await release.promise
      throw new Error('first flush failed')
    })
    const first = writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team')
    const firstRejected = expect(first).rejects.toThrow('first flush failed')
    await entered.promise
    const second = writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, current =>
      current === 'team' ? 'swarm' : 'off')
    release.resolve(undefined)
    await firstRejected
    await expect(second).resolves.toEqual({ mode: 'swarm', changed: true, participated: true })
  })

  it('restores the latest own mode and excludes the parent mode from a live fork', async () => {
    const { ctx, root } = await setup()
    await writeCollaborationMode(root.session, ctx.sessions, ctx.sessionProjections, () => 'team')
    await ctx.sessions.flush(root.session)
    const forkId = SessionId('live-fork')
    const handle = await ctx.agents.create({
      sessionId: forkId,
      seed: root.session.snapshotEvents(),
      meta: { isSeeded: true, parentSession: root.id },
      inheritedEventCount: SessionLogOffset(root.session.seq),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    expect(handle.agent.session.inheritedEventCount).toBe(SessionLogOffset(root.session.seq))
    expect(collaborationModeState(handle.agent.session, ctx.sessionProjections)).toBe('off')
    await writeCollaborationMode(handle.agent.session, ctx.sessions, ctx.sessionProjections, () => 'swarm')
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('team')
    expect(collaborationModeState(handle.agent.session, ctx.sessionProjections)).toBe('swarm')
    const liveFork = ctx.sessions.fork(root.session, undefined, SessionId('session-fork'))
    expect(collaborationModeState(liveFork, ctx.sessionProjections)).toBe('off')
  })
})
