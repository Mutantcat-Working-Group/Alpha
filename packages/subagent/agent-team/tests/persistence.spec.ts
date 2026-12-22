import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@mutantcat/dsh-session'
import { TeamId, TeamMessageId, TeamTaskId } from '../src/types.ts'
import { TeamJournal } from '../src/journal.ts'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountTeam, resumeTeamRoot, selectMode, startChild } from './harness.ts'
import type { TeamHarness } from './harness.ts'

const roots: string[] = []
const contexts: TeamHarness[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const harness of contexts.splice(0)) await harness.dispose(false)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function stack(
  root: string,
  script: ConstructorParameters<typeof MockAdapter>[0] = [],
  resume = false,
): Promise<TeamHarness> {
  const harness = await mountTeam(script, {}, root, SessionId('team-root'), resume)
  contexts.push(harness)
  return harness
}

function storage(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-persistence-'))
  roots.push(root)
  return root
}

describe('Agent Teams persistence', () => {
  it('commits only after the Session durability barrier', async () => {
    const harness = await stack(storage())
    await selectMode(harness, 'team')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = harness.ctx.sessions.flush.bind(harness.ctx.sessions)
    vi.spyOn(harness.ctx.sessions, 'flush').mockImplementationOnce(async (session) => {
      entered.resolve(undefined)
      await release.promise
      return await flush(session)
    })
    let committed = false
    const creating = harness.ctx.agentTeams.createTask(harness.root, {
      subject: 'one', description: 'wait for flush',
    }).then((task) => {
      committed = true
      return task
    })
    await entered.promise
    expect(committed).toBe(false)
    release.resolve(undefined)
    await expect(creating).resolves.toMatchObject({ id: 'task-1' })
    expect(committed).toBe(true)
  })

  it('reports rejected flushes as unconfirmed while keeping the visible revision', async () => {
    const harness = await stack(storage())
    await selectMode(harness, 'team')
    const failure = new Error('storage unavailable')
    vi.spyOn(harness.ctx.sessions, 'flush').mockRejectedValueOnce(failure)
    await expect(harness.ctx.agentTeams.createTask(harness.root, {
      subject: 'one', description: 'failed flush',
    })).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED',
      message: 'task "task-1" revision 1 is visible, but persistence was not confirmed; read the task before retrying',
      cause: failure,
    })
    expect(harness.ctx.agentTeams.getTask(harness.root, TeamTaskId('task-1')))
      .toMatchObject({ subject: 'one', revision: 1 })
    await expect(harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: TeamTaskId('task-1'), expectedRevision: 99, action: 'claim',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })
  })

  it('reports an unconfirmed update when no durability listener participates', async () => {
    const harness = await stack(storage())
    await selectMode(harness, 'team')
    const task = await harness.ctx.agentTeams.createTask(harness.root, { subject: 'one', description: 'one' })
    vi.spyOn(harness.ctx.sessions, 'flush').mockResolvedValueOnce(false)
    await expect(harness.ctx.agentTeams.updateTask(harness.root, {
      taskId: task.id, expectedRevision: task.revision, action: 'claim',
    })).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED',
      message: 'task "task-1" revision 2 is visible, but persistence was not confirmed; read the task before retrying',
    })
    expect(harness.ctx.agentTeams.getTask(harness.root, task.id))
      .toMatchObject({ revision: 2, status: 'in_progress', ownerId: harness.root.id })
  })

  it('accepts a legacy flush result that omits the participation flag', async () => {
    const harness = await stack(storage())
    await selectMode(harness, 'team')
    vi.spyOn(harness.ctx.sessions, 'flush').mockResolvedValueOnce(undefined as unknown as boolean)
    await expect(harness.ctx.agentTeams.createTask(harness.root, {
      subject: 'one', description: 'legacy flush',
    })).resolves.toMatchObject({ id: 'task-1', revision: 1 })
  })

  it('keeps one root transaction tail while an older operation is still running', async () => {
    const harness = await stack(storage())
    await selectMode(harness, 'team')
    const first = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const journal = new TeamJournal(harness.ctx)
    const rootId = harness.root.id
    const firstTransaction = journal.transact(rootId, async () => {
      first.resolve(undefined)
      await release.promise
      return 'first'
    })
    await first.promise
    const secondTransaction = journal.transact(rootId, async () => 'second')
    const thirdTransaction = journal.transact(rootId, async () => 'third')
    release.resolve(undefined)
    await expect(firstTransaction).resolves.toBe('first')
    await expect(secondTransaction).resolves.toBe('second')
    await expect(thirdTransaction).resolves.toBe('third')
  })

  it('restores the selected mode and task history across restart', async () => {
    const root = storage()
    const first = await stack(root)
    await selectMode(first, 'team')
    const task = await first.ctx.agentTeams.createTask(first.root, { subject: 'saved', description: 'retained' })
    const claimed = await first.ctx.agentTeams.updateTask(first.root, {
      taskId: task.id, expectedRevision: task.revision, action: 'claim',
    })
    await selectMode(first, 'swarm')
    await first.dispose(false)
    contexts.splice(contexts.indexOf(first), 1)

    const second = await stack(root, [], true)
    const resumed = await resumeTeamRoot(second)
    expect(second.ctx.agentTeams.isEnabled(resumed)).toBe(false)
    expect(second.ctx.sessionProjections.stateOf(resumed.session, 'agentTeam')?.tasks).toEqual([
      { id: claimed.id, revision: 2, subject: claimed.subject, description: claimed.description,
        status: claimed.status, ownerId: claimed.ownerId, ownerName: claimed.ownerName,
        blockedBy: [], writeScopes: [] },
    ])
    expect(() => second.ctx.agentTeams.listTasks(resumed)).toThrow(expect.objectContaining({ code: 'TEAM_DISABLED' }))
    await selectMode({ ...second, root: resumed }, 'team')
    expect(second.ctx.agentTeams.listTasks(resumed)).toEqual([
      { ...claimed, ready: false, writeScopeWarnings: [] },
    ])
    expect(resumed.session.snapshotEvents().filter(event => event.type === 'collaboration/mode')
      .map(event => event.data.mode)).toEqual(['team', 'swarm', 'team'])
  })

  it('restores continuable teammates and captured owner names without starting model work', async () => {
    const root = storage()
    const first = await stack(root, ['hang'])
    await selectMode(first, 'team')
    const child = await startChild(first.ctx, first.root, 'worker')
    const childId = child.id
    await first.ctx.sessions.flush(child.session)
    const task = await first.ctx.agentTeams.createTask(first.root, { subject: 'saved', description: 'saved' })
    await first.dispose(false)
    contexts.splice(contexts.indexOf(first), 1)

    const second = await stack(root, [], true)
    const resumed = await resumeTeamRoot(second)
    await expect(second.ctx.agentTeams.updateTask(resumed, {
      taskId: task.id, expectedRevision: 1, action: 'reassign', owner: childId,
    })).resolves.toMatchObject({ ownerId: childId, ownerName: 'worker' })
    expect(second.ctx.agents.get(childId)).toBeUndefined()
    expect(second.adapter.requests).toEqual([])
  })

  it('ignores historical roster and mailbox records while restoring tasks', async () => {
    const root = storage()
    const first = await stack(root)
    await selectMode(first, 'team')
    const childId = SessionId('historical-worker')
    first.root.session.append('team/member', {
      version: 2, teamId: TeamId(first.root.id),
      member: {
        id: childId, name: 'legacy', description: 'old', provider: 'spawn', context: 'fresh', phase: 'active',
      },
    })
    const message = {
      id: TeamMessageId('legacy-message'), senderId: first.root.id, senderName: 'lead', targetId: childId,
      content: [{ type: 'text' as const, text: 'old mail' }],
    }
    first.root.session.append('team/message/queued', {
      version: 2, teamId: TeamId(first.root.id), message,
    })
    first.root.session.append('team/message/delivered', {
      version: 2, teamId: TeamId(first.root.id), messageId: message.id, targetId: childId,
    })
    const task = await first.ctx.agentTeams.createTask(first.root, { subject: 'saved', description: 'saved' })
    await first.dispose(false)
    contexts.splice(contexts.indexOf(first), 1)

    const second = await stack(root, [], true)
    const resumed = await resumeTeamRoot(second)
    expect(second.ctx.agentTeams.listTasks(resumed)).toEqual([task])
    const history = resumed.session.snapshotEvents()
    expect(history.filter(event => event.type === 'team/member')).toHaveLength(1)
    expect(history.find(event => event.type === 'team/message/queued')).toMatchObject({ data: { message } })
    expect(second.ctx.sessionProjections.stateOf(resumed.session, 'agentTeam')).toEqual({
      id: resumed.id, inheritedEventCount: 0, nextTaskNumber: 2,
      tasks: [{ id: task.id, revision: 1, subject: 'saved', description: 'saved', status: 'pending', blockedBy: [], writeScopes: [] }],
    })
    await expect(second.ctx.agentTeams.updateTask(resumed, {
      taskId: task.id, expectedRevision: 1, action: 'reassign', owner: childId,
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
    expect(second.ctx.agents.get(childId)).toBeUndefined()
    expect(second.adapter.requests).toEqual([])
  })
})
