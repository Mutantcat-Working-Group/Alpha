import { describe, expect, it } from 'vitest'
import { SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, SessionId } from '@mutantcat/dsh-session'
import type { SessionEvent, SessionEventMap, SessionEventType, SessionHeader } from '@mutantcat/dsh-session'
import { applyTeamProjectionEvent, emptyTeamState, teamProjectionDefinition, teamProjectionView } from '../src/projection.ts'
import type { TeamProjectionState } from '../src/projection.ts'
import { TeamId, TeamTaskId } from '../src/types.ts'
import type { TeamTaskSnapshot } from '../src/types.ts'

const ROOT = SessionId('team-root')
const TEAM = TeamId(ROOT)
const CHILD = SessionId('child-a')
const HEADER: SessionHeader = { version: SESSION_FORMAT_VERSION, id: ROOT, createdAt: 0, isSeeded: false }

function event<T extends Extract<SessionEventType, `team/${string}`>>(
  type: T, data: SessionEventMap[T], seq: number,
): SessionEvent<T> {
  return { type, data, seq: SessionSeq(seq), time: seq } as SessionEvent<T>
}

function task(overrides: Partial<TeamTaskSnapshot> = {}): TeamTaskSnapshot {
  return {
    id: TeamTaskId('task-1'), revision: 1, subject: 'subject', description: 'description',
    status: 'pending', blockedBy: [], writeScopes: [], ...overrides,
  }
}

function project(events: readonly SessionEvent[], inherited = 0): TeamProjectionState {
  let state = emptyTeamState(ROOT, SessionLogOffset(inherited))
  for (const record of events) state = applyTeamProjectionEvent(state, record)
  return state
}

function view(events: readonly SessionEvent[]) {
  return teamProjectionView(project(events))
}

describe('Agent Teams projection events', () => {
  it('folds contiguous revisions and retains the last valid tasks on failure', () => {
    expect(view([])).toEqual({ tasks: [] })
    const first = event('team/task', { version: 2, teamId: TEAM, task: task() }, 0)
    const invalid = event('team/task', { version: 2, teamId: TEAM, task: task({ revision: 3 }) }, 1)
    const failed = project([first, invalid])
    expect(failed.tasks).toEqual([task()])
    expect(failed.failure).toContain('revision is not contiguous')
    expect(teamProjectionView(failed)).toMatchObject({ tasks: [{ id: 'task-1' }], failure: expect.any(String) as unknown })
    expect(project([event('team/task', { version: 2, teamId: TEAM, task: task({ revision: 3 }) }, 0)]).failure)
      .toContain('begin at revision 1')
  })

  it('rejects malformed, unsupported, and invalid graph payloads', () => {
    const first = event('team/task', { version: 2, teamId: TEAM, task: task() }, 0)
    const second = event('team/task', {
      version: 2, teamId: TEAM, task: task({ id: TeamTaskId('task-2'), blockedBy: [TeamTaskId('task-1')] }),
    }, 1)
    const cases: Array<{ records: SessionEvent[]; message: RegExp }> = [
      { records: [event('team/task', {
        version: 2, teamId: TEAM, task: task({ blockedBy: [TeamTaskId('missing')] }),
      }, 0)], message: /missing or deleted/ },
      { records: [event('team/task', {
        version: 2, teamId: TEAM, task: task({ blockedBy: [TeamTaskId('task-1')] }),
      }, 0)], message: /cannot block itself/ },
      { records: [first, event('team/task', {
        version: 2, teamId: TEAM, task: task({ id: TeamTaskId('task-2'), blockedBy: [TeamTaskId('task-1'), TeamTaskId('task-1')] }),
      }, 1)], message: /repeats blocker/ },
      { records: [first, second, event('team/task', {
        version: 2, teamId: TEAM, task: task({ revision: 2, blockedBy: [TeamTaskId('task-2')] }),
      }, 2)], message: /dependency cycle/ },
      { records: [first, event('team/task', {
        version: 2, teamId: TEAM, task: task({ revision: 2, status: 'deleted' }),
      }, 1), second], message: /missing or deleted/ },
      { records: [event('team/task', { version: 1 as 2, teamId: TEAM, task: task() }, 0)], message: /unsupported Agent Teams event version 1/ },
      { records: [JSON.parse('{"type":"team/task","seq":0,"data":{"version":2,"teamId":42,"task":{}}}') as SessionEvent], message: /payload is invalid/ },
      { records: [event('team/task', {
        version: 2, teamId: TEAM, task: task({ ownerName: 'reviewer' }),
      }, 0)], message: /payload is invalid/ },
    ]
    for (const { records, message } of cases) expect(project(records).failure).toMatch(message)
  })

  it('retains non-Error projection failures and ignores later records', () => {
    const malformed = JSON.parse('{"type":"team/task","seq":0,"data":null}') as SessionEvent
    Object.defineProperty(malformed, 'data', { get() { throw 'broken record' } })
    const failed = project([malformed])
    expect(failed.failure).toBe('broken record')
    expect(applyTeamProjectionEvent(failed, event('team/task', {
      version: 2, teamId: TEAM, task: task(),
    }, 1))).toBe(failed)
  })

  it('ignores inherited and foreign Team records without rewriting them', () => {
    const foreign = event('team/task', { version: 2, teamId: TeamId('ancestor'), task: task() }, 0)
    const before = JSON.stringify(foreign)
    expect(applyTeamProjectionEvent(emptyTeamState(ROOT, SessionLogOffset(1)), foreign))
      .toEqual(emptyTeamState(ROOT, SessionLogOffset(1)))
    expect(JSON.stringify(foreign)).toBe(before)
    const inherited = event('team/task', { version: 1 as 2, teamId: TeamId('ancestor'), task: task() }, 0)
    expect(project([inherited], 1).failure).toBeUndefined()
    const ownForeignId = event('team/task', { version: 2, teamId: TeamId('ancestor'), task: task() }, 1)
    expect(project([ownForeignId]).tasks).toEqual([])
  })

  it('keeps checkpoint state and fork inheritance explicit', () => {
    const state = project([event('team/task', { version: 2, teamId: TEAM, task: task() }, 0)])
    expect(Object.keys(state).sort()).toEqual(['id', 'inheritedEventCount', 'nextTaskNumber', 'tasks'])
    expect(teamProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state)
    const fork = teamProjectionDefinition.init({ ...HEADER, id: SessionId('fork'), isSeeded: true }, SessionLogOffset(1))
    expect(fork.inheritedEventCount).toBe(1)
    expect(fork.id).toBe(SessionId('fork'))
    const own = applyTeamProjectionEvent(fork, event('team/task', {
      version: 2, teamId: TeamId('fork'), task: task(),
    }, 1))
    expect(teamProjectionView(own).tasks).toHaveLength(1)
  })

  it('leaves numeric allocation unchanged for nonstandard ids', () => {
    const state = project([event('team/task', {
      version: 2, teamId: TEAM, task: task({ id: TeamTaskId('external-task') }),
    }, 0)])
    expect(state.nextTaskNumber).toBe(1)
  })

  it('rejects persisted numeric ids outside the safe integer range', () => {
    expect(project([event('team/task', {
      version: 2, teamId: TEAM, task: task({ id: TeamTaskId('task-9007199254740992') }),
    }, 0)]).failure).toContain('payload is invalid')
  })

  it('ignores historical roster and mailbox payloads by reference', () => {
    const state = project([event('team/task', { version: 2, teamId: TEAM, task: task() }, 0)])
    const projected = teamProjectionView(state)
    for (const type of ['team/member', 'team/message/queued', 'team/message/delivered']) {
      for (const data of [null, { version: 1, teamId: TEAM }, { version: 2, teamId: TEAM }]) {
        const record = JSON.parse(JSON.stringify({ type, seq: 1, time: 1, data })) as SessionEvent
        const before = JSON.stringify(record)
        expect(applyTeamProjectionEvent(state, record)).toBe(state)
        expect(teamProjectionView(state)).toBe(projected)
        expect(JSON.stringify(record)).toBe(before)
      }
    }
  })

  it('derives detached views and reuses them until the task collection changes', () => {
    const claimed = event('team/task', {
      version: 2, teamId: TEAM,
      task: task({ revision: 2, status: 'in_progress', ownerId: CHILD, ownerName: 'reviewer/checker', writeScopes: ['src'] }),
    }, 1)
    const blocked = event('team/task', {
      version: 2, teamId: TEAM,
      task: task({ id: TeamTaskId('task-2'), writeScopes: ['src/web'], blockedBy: [TeamTaskId('task-1')] }),
    }, 2)
    const deleted = event('team/task', {
      version: 2, teamId: TEAM, task: task({ id: TeamTaskId('task-2'), revision: 2, status: 'deleted' }),
    }, 3)
    const state = project([event('team/task', { version: 2, teamId: TEAM, task: task() }, 0), claimed, blocked])
    const projected = teamProjectionView(state)
    expect(projected).toEqual({
      tasks: [
        {
          id: 'task-1', revision: 2, subject: 'subject', description: 'description', status: 'in_progress',
          blockedBy: [], writeScopes: ['src'], ownerId: CHILD, ownerName: 'reviewer/checker',
          ready: false, writeScopeWarnings: [],
        },
        {
          id: 'task-2', revision: 1, subject: 'subject', description: 'description', status: 'pending',
          blockedBy: ['task-1'], writeScopes: ['src/web'], ready: false,
          writeScopeWarnings: ['write scopes overlap with task-1'],
        },
      ],
    })
    expect(teamProjectionDefinition.wire.viewSchema.parse(projected)).toEqual(projected)
    expect(teamProjectionView(state)).toBe(projected)
    projected.tasks[0]!.writeScopes.push('mutated')
    expect(teamProjectionView(state)).toBe(projected)
    expect(teamProjectionView(project([event('team/task', { version: 2, teamId: TEAM, task: task() }, 0), claimed, blocked, deleted])))
      .toMatchObject({ tasks: [{ id: 'task-1' }] })
  })

  it('leaves unrelated events and subagent catalog records unchanged', () => {
    const state = project([])
    const catalog = {
      type: 'subagent/catalog', seq: SessionSeq(0), time: 0,
      data: { version: 0 as const, childId: CHILD, childCreatedAt: 0, mode: 'continuable' as const, label: 'worker' },
    } as SessionEvent
    expect(applyTeamProjectionEvent(state, catalog)).toBe(state)
  })
})
