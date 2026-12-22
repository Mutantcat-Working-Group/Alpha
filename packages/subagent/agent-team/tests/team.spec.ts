import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@mutantcat/dsh-session'
import { Context } from '@mutantcat/cordis'
import { TeamTaskId, TeamId } from '../src/types.ts'
import { TeamJournal } from '../src/journal.ts'
import TeamService from '../src/index.ts'
import type { TeamTaskSnapshot } from '../src/types.ts'
import { mountEnabledTeam, mountTeam, mountTeamWithChild, selectMode, startChild } from './harness.ts'
import type { TeamHarness } from './harness.ts'

const harnesses: TeamHarness[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const harness of harnesses.splice(0).reverse()) await harness.dispose()
})

async function tracked<T extends TeamHarness>(promise: Promise<T>): Promise<T> {
  const harness = await promise
  harnesses.push(harness)
  return harness
}

function record(root: TeamHarness, task: TeamTaskSnapshot): void {
  root.root.session.append('team/task', { version: 2, teamId: TeamId(root.root.id), task })
}

describe('Agent Teams task commands', () => {
  it('gates all task access on the root collaboration mode', async () => {
    const harness = await tracked(mountTeam())
    expect(harness.ctx.agentTeams.isEnabled(harness.root)).toBe(false)
    expect(() => harness.ctx.agentTeams.listTasks(harness.root)).toThrow(expect.objectContaining({ code: 'TEAM_DISABLED' }))
    await expect(harness.ctx.agentTeams.createTask(harness.root, { subject: 'off', description: 'off' }))
      .rejects.toMatchObject({ code: 'TEAM_DISABLED' })
    expect(harness.root.session.snapshotEvents().some(event => event.type === 'team/task')).toBe(false)

    await selectMode(harness, 'team')
    expect(harness.ctx.agentTeams.isEnabled(harness.root)).toBe(true)
    const task = await harness.ctx.agentTeams.createTask(harness.root, { subject: 'on', description: 'on' })
    await selectMode(harness, 'off')
    expect(() => harness.ctx.agentTeams.getTask(harness.root, task.id)).toThrow(expect.objectContaining({ code: 'TEAM_DISABLED' }))
    await selectMode(harness, 'team')
    expect(harness.ctx.agentTeams.listTasks(harness.root)).toEqual([task])
    await selectMode(harness, 'swarm')
    expect(() => harness.ctx.agentTeams.listTasks(harness.root)).toThrow(expect.objectContaining({ code: 'TEAM_DISABLED' }))
  })

  it('enforces task limits and retains deleted ids as tombstones', async () => {
    const harness = await tracked(mountEnabledTeam({ maxTasks: 1 }))
    const first = await harness.ctx.agentTeams.createTask(harness.root, { subject: 'first', description: 'first' })
    await expect(harness.ctx.agentTeams.createTask(harness.root, { subject: 'overflow', description: 'overflow' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_LIMIT' })
    const deleted = await harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: first.id, expectedRevision: 1, action: 'delete',
    })
    expect(deleted.status).toBe('deleted')
    const second = await harness.ctx.agentTeams.createTask(harness.root, { subject: 'second', description: 'second' })
    expect(second.id).toBe(TeamTaskId('task-2'))
    expect(harness.ctx.agentTeams.getTask(harness.root, first.id)).toMatchObject({ id: 'task-1', status: 'deleted' })
    expect(harness.ctx.agentTeams.listTasks(harness.root).map(task => task.id)).toEqual(['task-2'])
    await expect(harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: first.id, expectedRevision: deleted.revision, action: 'edit', subject: 'late',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DELETED' })
  })

  it('fails loudly when the numeric task id space is exhausted', async () => {
    const harness = await tracked(mountEnabledTeam())
    record(harness, {
      id: TeamTaskId(`task-${Number.MAX_SAFE_INTEGER}`), revision: 1,
      subject: 'last', description: 'last safe id', status: 'pending', blockedBy: [], writeScopes: [],
    })
    await expect(harness.ctx.agentTeams.createTask(harness.root, { subject: 'next', description: 'next' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_LIMIT' })
  })

  it('enforces DAG readiness, CAS, ownership, and lifecycle transitions', async () => {
    const harness = await tracked(mountTeamWithChild('alpha'))
    const { ctx, root, child } = harness
    const blocker = await ctx.agentTeams.createTask(root, { subject: 'blocker', description: 'blocker' })
    const dependent = await ctx.agentTeams.createTask(child, {
      subject: 'dependent', description: 'dependent', blockedBy: [blocker.id],
    })
    expect(dependent.ready).toBe(false)
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: dependent.id, expectedRevision: 1, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    const claimed = await ctx.agentTeams.updateTask(root, {
      taskId: blocker.id, expectedRevision: 1, action: 'claim',
    })
    expect(claimed).toMatchObject({ ownerId: root.id, ownerName: 'lead', status: 'in_progress' })
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: blocker.id, expectedRevision: 1, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: blocker.id, expectedRevision: 2, action: 'edit', subject: 'stolen',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: blocker.id, expectedRevision: 2, action: 'delete',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: blocker.id, expectedRevision: 2, action: 'delete',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_HAS_DEPENDENTS' })
    const completed = await ctx.agentTeams.updateTask(root, {
      taskId: blocker.id, expectedRevision: claimed.revision, action: 'complete',
    })
    expect(completed.ready).toBe(false)
    expect(ctx.agentTeams.getTask(child, dependent.id).ready).toBe(true)
    const assigned = await ctx.agentTeams.updateTask(root, {
      taskId: dependent.id, expectedRevision: 1, action: 'reassign', owner: child.id,
    })
    expect(assigned).toMatchObject({ status: 'in_progress', ownerId: child.id, ownerName: 'alpha' })
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: dependent.id, expectedRevision: assigned.revision, action: 'reassign', owner: root.id,
    })).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    const released = await ctx.agentTeams.updateTask(child, {
      taskId: dependent.id, expectedRevision: assigned.revision, action: 'release',
    })
    expect(released).toMatchObject({ status: 'pending', ready: true })
    expect(released).not.toHaveProperty('ownerId')
    expect(released).not.toHaveProperty('ownerName')
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: completed.id, expectedRevision: completed.revision, action: 'reassign', owner: child.id,
    })).rejects.toMatchObject({ code: 'TEAM_TASK_INVALID_TRANSITION' })
    const reopened = await ctx.agentTeams.updateTask(root, {
      taskId: completed.id, expectedRevision: completed.revision, action: 'reopen',
    })
    expect(reopened).not.toHaveProperty('ownerName')
  })

  it('rejects missing, duplicate, self, and cyclic dependency relations', async () => {
    const harness = await tracked(mountEnabledTeam())
    const { ctx, root } = harness
    const first = await ctx.agentTeams.createTask(root, { subject: 'one', description: 'one' })
    const second = await ctx.agentTeams.createTask(root, {
      subject: 'two', description: 'two', blockedBy: [first.id],
    })
    await expect(ctx.agentTeams.createTask(root, {
      subject: 'missing', description: 'missing', blockedBy: [TeamTaskId('missing')],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_NOT_FOUND' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: first.id, expectedRevision: 1, action: 'set_dependencies', blockedBy: [first.id],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DEPENDENCY_CYCLE' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: first.id, expectedRevision: 1, action: 'set_dependencies', blockedBy: [second.id],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_DEPENDENCY_CYCLE' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: first.id, expectedRevision: 1, action: 'set_dependencies', blockedBy: [second.id, second.id],
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
  })

  it('normalizes write scopes and derives advisory overlap warnings', async () => {
    const harness = await tracked(mountEnabledTeam())
    const { ctx, root } = harness
    const active = await ctx.agentTeams.createTask(root, {
      subject: 'active', description: 'active', writeScopes: ['src', './src', 'src\\'],
    })
    expect(active.writeScopes).toEqual(['src'])
    await ctx.agentTeams.updateTask(root, { taskId: active.id, expectedRevision: 1, action: 'claim' })
    const overlap = await ctx.agentTeams.createTask(root, {
      subject: 'overlap', description: 'overlap', writeScopes: ['src/feature'],
    })
    const disjoint = await ctx.agentTeams.createTask(root, {
      subject: 'disjoint', description: 'disjoint', writeScopes: ['src-other'],
    })
    expect(overlap.writeScopeWarnings).toEqual(['write scopes overlap with task-1'])
    expect(disjoint.writeScopeWarnings).toEqual([])
    await ctx.agentTeams.updateTask(root, { taskId: overlap.id, expectedRevision: 1, action: 'claim' })
    expect(ctx.agentTeams.getTask(root, active.id).writeScopeWarnings).toEqual(['write scopes overlap with task-2'])
    await ctx.agentTeams.updateTask(root, { taskId: overlap.id, expectedRevision: 2, action: 'complete' })
    expect(ctx.agentTeams.getTask(root, active.id).writeScopeWarnings).toEqual([])
    expect(ctx.agentTeams.getTask(root, overlap.id).writeScopeWarnings).toEqual([])
  })

  it('rejects malformed task input and write scopes without appending', async () => {
    const harness = await tracked(mountEnabledTeam())
    const { ctx, root } = harness
    for (const request of [
      { subject: ' ', description: 'invalid' },
      { subject: 'invalid', description: '' },
      { subject: 'x'.repeat(201), description: 'too long' },
    ]) {
      await expect(ctx.agentTeams.createTask(root, request)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    }
    for (const scope of ['', '.', '..', '/root', 'C:\\root', 'C:root', 'a//b', 'a/../b']) {
      await expect(ctx.agentTeams.createTask(root, {
        subject: 'scope', description: 'scope', writeScopes: [scope],
      })).rejects.toMatchObject({ code: 'TEAM_INVALID_WRITE_SCOPE' })
    }
    const task = await ctx.agentTeams.createTask(root, { subject: 'task', description: 'task' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: 1, action: 'edit',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    for (const action of ['release', 'complete', 'reopen'] as const) {
      await expect(ctx.agentTeams.updateTask(root, {
        taskId: task.id, expectedRevision: 1, action,
      })).rejects.toMatchObject({ code: 'TEAM_TASK_INVALID_TRANSITION' })
    }
    expect(ctx.agentTeams.listTasks(root)).toHaveLength(1)
  })

  it('shares the root board with named and unnamed descendants', async () => {
    const harness = await tracked(mountTeam(['hang', 'hang', 'hang']))
    await selectMode(harness, 'team')
    const firstChild = await startChild(harness.ctx, harness.root, 'alpha')
    const firstLive = harness.ctx.agents.get(firstChild.id)
    if (firstLive === undefined) throw new Error('named child is not live')
    const unnamed = await startChild(harness.ctx, harness.root)
    const unnamedLive = harness.ctx.agents.get(unnamed.id)
    if (unnamedLive === undefined) throw new Error('unnamed child is not live')
    const nested = await startChild(harness.ctx, firstLive, 'nested')
    const nestedLive = harness.ctx.agents.get(nested.id)
    if (nestedLive === undefined) throw new Error('nested child is not live')
    const live = [harness.root, firstLive, unnamedLive, nestedLive].filter(agent => harness.ctx.agents.get(agent.id) === agent)
    const task = await harness.ctx.agentTeams.createTask(nestedLive, { subject: 'deep', description: 'deep' })
    for (const caller of live) {
      const current = harness.ctx.agents.get(caller.id)
      if (current === undefined) throw new Error(`${caller.id} is no longer live`)
      expect(current).toBe(caller)
      expect(harness.ctx.agentTeams.getTask(caller, task.id)).toEqual(task)
      expect(unnamed.session.snapshotEvents().some(event => event.type === 'team/task')).toBe(false)
      expect(nested.session.snapshotEvents().some(event => event.type === 'team/task')).toBe(false)
    }
    const unnamedCurrent = harness.ctx.agents.get(unnamed.id)
    if (unnamedCurrent === undefined) throw new Error('unnamed child is no longer live')
    const claimed = await harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: task.id, expectedRevision: 1, action: 'reassign', owner: nested.id,
    })
    expect(claimed.ownerName).toBe('alpha/nested')
    await expect(harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: task.id, expectedRevision: claimed.revision, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_ALREADY_CLAIMED' })
    const assigned = await harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: task.id, expectedRevision: claimed.revision, action: 'reassign', owner: nested.id,
    })
    expect(assigned.ownerName).toBe('alpha/nested')
    expect(() => harness.ctx.agentTeams.listTasks({ ...harness.root }))
      .toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }))
  })

  it('restores the generated name for a descendant created without an explicit name', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-unnamed-'))
    const first = await tracked(mountTeam(['hang'], {}, storageRoot, SessionId('first-root')))
    await selectMode(first, 'team')
    const unnamed = await startChild(first.ctx, first.root)
    const childId = unnamed.id
    await first.dispose(false)
    harnesses.splice(harnesses.indexOf(first), 1)

    const second = await tracked(mountTeam([], {}, storageRoot, SessionId('first-root'), true))
    const resumed = second.root
    const task = await second.ctx.agentTeams.createTask(resumed, { subject: 'review', description: 'review' })
    const assigned = await second.ctx.agentTeams.updateTask(resumed, {
      taskId: task.id, expectedRevision: 1, action: 'reassign', owner: childId,
    })
    expect(assigned.ownerId).toBe(childId)
    expect(assigned.ownerName).toBe('agent-1')
    await expect(second.ctx.agentTeams.updateTask(resumed, {
      taskId: task.id, expectedRevision: assigned.revision, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_ALREADY_CLAIMED' })
  })

  it('rejects reads and mutations after projection corruption', async () => {
    const harness = await tracked(mountEnabledTeam())
    record(harness, {
      id: TeamTaskId('task-1'), revision: 2, subject: 'bad', description: 'missing initial revision',
      status: 'pending', blockedBy: [], writeScopes: [],
    })
    expect(() => harness.ctx.agentTeams.listTasks(harness.root))
      .toThrow(expect.objectContaining({ code: 'TEAM_STATE_CORRUPT' }))
    expect(() => harness.ctx.agentTeams.listTasks(harness.root)).toThrow(/begin at revision 1/)
    const count = harness.root.session.snapshotEvents().length
    await expect(harness.ctx.agentTeams.createTask(harness.root, { subject: 'blocked', description: 'blocked' }))
      .rejects.toMatchObject({ code: 'TEAM_STATE_CORRUPT' })
    expect(harness.root.session.snapshotEvents()).toHaveLength(count)
  })

  it('rejects unavailable subagent runtime errors', async () => {
    const harness = await tracked(mountEnabledTeam())
    const failure = new Error('runtime unavailable')
    vi.spyOn(harness.ctx.subagents, 'rootOf').mockImplementation(() => { throw failure })
    expect(() => harness.ctx.agentTeams.listTasks(harness.root)).toThrow(failure)
  })

  it('supports complete edits, explicit unassignment, self-assignment, and unnamed descendants', async () => {
    const harness = await tracked(mountTeamWithChild())
    const { ctx, root, child } = harness
    const task = await ctx.agentTeams.createTask(root, { subject: 'one', description: 'one' })
    const edited = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: 1, action: 'edit',
      subject: 'two', description: 'updated details', writeScopes: ['src', './src'],
    })
    expect(edited).toMatchObject({ subject: 'two', description: 'updated details', writeScopes: ['src'] })
    const descriptionOnly = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: edited.revision, action: 'edit', description: 'description only',
    })
    expect(descriptionOnly).toMatchObject({ subject: 'two', description: 'description only', writeScopes: ['src'] })
    const scopesOnly = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: descriptionOnly.revision, action: 'edit', writeScopes: ['test'],
    })
    expect(scopesOnly).toMatchObject({ subject: 'two', description: 'description only', writeScopes: ['test'] })
    const subjectOnly = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: scopesOnly.revision, action: 'edit', subject: 'three',
    })
    expect(subjectOnly).toMatchObject({ subject: 'three', description: 'description only', writeScopes: ['test'] })
    const cleared = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: subjectOnly.revision, action: 'set_dependencies', blockedBy: [],
    })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: cleared.revision, action: 'set_dependencies',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' })
    const claimed = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: cleared.revision, action: 'claim',
    })
    await expect(ctx.agentTeams.updateTask(child, {
      taskId: task.id, expectedRevision: claimed.revision, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_ALREADY_CLAIMED' })
    const released = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: claimed.revision, action: 'reassign',
    })
    expect(released).toMatchObject({ status: 'pending' })
    expect(released).not.toHaveProperty('ownerId')
    const assigned = await ctx.agentTeams.updateTask(root, {
      taskId: task.id, expectedRevision: released.revision, action: 'reassign', owner: root.id,
    })
    expect(assigned).toMatchObject({ ownerId: root.id, ownerName: 'lead' })
    const blocker = await ctx.agentTeams.createTask(root, { subject: 'block', description: 'block' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: TeamTaskId('missing'), expectedRevision: 1, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_NOT_FOUND' })
    const blocked = await ctx.agentTeams.createTask(root, {
      subject: 'blocked', description: 'blocked', blockedBy: [blocker.id],
    })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: 1, action: 'reassign', owner: child.id,
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    const restored = await ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: 1, action: 'set_dependencies', blockedBy: [],
    })
    const original = ctx.subagents.listDescendants.bind(ctx.subagents)
    vi.spyOn(ctx.subagents, 'listDescendants').mockImplementation(async (...args) =>
      (await original(...args)).map((entry) => {
        const { path: _path, ...withoutPath } = entry
        return withoutPath
      }))
    const unnamed = await ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: restored.revision, action: 'reassign', owner: child.id,
    })
    expect(unnamed).toMatchObject({ ownerId: child.id })
    expect(unnamed).not.toHaveProperty('ownerName')
    const unassigned = await ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: unnamed.revision, action: 'reassign',
    })
    const blockedClaim = await ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: unassigned.revision, action: 'claim',
    })
    expect(blockedClaim).toMatchObject({ ownerId: root.id, ownerName: 'lead' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: blockedClaim.revision, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' })
    await expect(ctx.agentTeams.updateTask(root, {
      taskId: blocked.id, expectedRevision: blockedClaim.revision, action: 'reassign', owner: SessionId('missing'),
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
  })

  it('reports missing projections and allows direct default configuration', async () => {
    const journal = new TeamJournal({ sessionProjections: { stateOf: () => undefined } } as never)
    expect(() => journal.state({} as never)).toThrow('projection is not registered')
    const harness = await tracked(mountEnabledTeam())
    expect(harness.ctx.agentTeams).toBeDefined()
    const ctx = new Context()
    try {
      ctx.sessionProjections = { register: () => () => {} } as never
      const service = new TeamService(ctx)
      expect(service.name).toBe('agentTeams')
      expect(typeof service.isEnabled).toBe('function')
    }
    finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([0, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid maxTasks=%s', async (maxTasks) => {
    const ctxHarness = mountTeam([], { maxTasks })
    await expect(ctxHarness).rejects.toThrow(/maxTasks/)
  })
})
