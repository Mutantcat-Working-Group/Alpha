/** Host-only Team task state projected from committed Session events. */

import { z } from 'zod'
import { brandString } from '@mutantcat/dsh-brand'
import { SessionLogOffset } from '@mutantcat/dsh-session'
import type { SessionEvent, SessionEventMap, SessionId } from '@mutantcat/dsh-session'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection'
import type { TeamId, TeamProjection, TeamTaskSnapshot, TeamTaskView } from './types.ts'
import type { TeamTaskId } from './types.ts'
import { assertTaskGraphCandidate } from './task-graph.ts'
import { projectTaskView } from './task-view.ts'

const nonNegativeSafeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positiveSafeInteger = nonNegativeSafeInteger.min(1)
const sessionIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const teamIdSchema = z.string().min(1).transform(value => brandString<TeamId>(value))
const numericTaskIdPattern = /^task-(\d+)$/u
const teamTaskIdSchema = z.string().min(1).refine((value) => {
  const match = numericTaskIdPattern.exec(value)
  return match === null || Number.isSafeInteger(Number(match[1]))
}, { message: 'numeric task id suffix must be a safe integer' }).transform(value => brandString<TeamTaskId>(value))

const teamTaskSnapshotSchema = z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
}).strict().refine(task => task.ownerName === undefined || task.ownerId !== undefined, {
  message: 'task ownerName requires ownerId',
}) as z.ZodType<TeamTaskSnapshot>

const teamEventSelectorSchema = z.object({
  version: nonNegativeSafeInteger,
  teamId: teamIdSchema,
}).loose()
const teamTaskEventSchema = z.object({
  version: z.literal(2),
  teamId: teamIdSchema,
  task: teamTaskSnapshotSchema,
}).strict() as z.ZodType<SessionEventMap['team/task']>

/** Task board selected by durable Team identity. */
export interface TeamState {
  readonly id: TeamId
  readonly tasks: readonly TeamTaskSnapshot[]
  readonly nextTaskNumber: number
}

/**
 * Construct empty state for one Team identity.
 * @param rootId - Session identity owning the Team.
 * @param inheritedEventCount - fork-inherited prefix excluded from replay.
 * @returns empty checkpoint-safe Team state.
 */
export function emptyTeamState(
  rootId: SessionId,
  inheritedEventCount: SessionLogOffset = SessionLogOffset(0),
): TeamProjectionState {
  return { inheritedEventCount, id: brandString<TeamId>(rootId), tasks: [], nextTaskNumber: 1 }
}

/** Checkpoint-safe state for the Team owned by the projected Session. */
export interface TeamProjectionState extends TeamState {
  readonly inheritedEventCount: number
  readonly failure?: string
}

declare module '@mutantcat/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    agentTeam: TeamProjectionState
  }
  interface SessionProjectionMap {
    agentTeam: TeamProjection
  }
}

const teamProjectionEntrySchema = z.object({
  inheritedEventCount: nonNegativeSafeInteger,
  id: teamIdSchema,
  tasks: z.array(teamTaskSnapshotSchema),
  nextTaskNumber: positiveSafeInteger,
  failure: z.string().optional(),
}).strict() as z.ZodType<TeamProjectionState>

/** Decode one persisted Team value and retain its schema failure as the cause. */
function parsePersisted<T>(type: string, schema: z.ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value)
  } catch (error: unknown) {
    throw new Error(`persisted Agent Teams ${type} payload is invalid`, { cause: error })
  }
}

function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  const next = [...items]
  if (index < 0) next.push(item)
  else next[index] = item
  return next
}

function applyTask(state: TeamProjectionState, task: TeamTaskSnapshot): TeamProjectionState {
  const index = state.tasks.findIndex(candidate => candidate.id === task.id)
  const prior = state.tasks[index]
  if (prior === undefined && task.revision !== 1) {
    throw new Error(`team task "${task.id}" must begin at revision 1`)
  }
  if (prior !== undefined && task.revision !== prior.revision + 1) {
    throw new Error(`team task "${task.id}" revision is not contiguous`)
  }
  assertTaskGraphCandidate(state.tasks, task)
  let nextTaskNumber = state.nextTaskNumber
  const match = numericTaskIdPattern.exec(task.id)
  if (match !== null) {
    const number = Number(match[1])
    nextTaskNumber = Math.max(nextTaskNumber, number === Number.MAX_SAFE_INTEGER ? number : number + 1)
  }
  return { ...state, tasks: replaceAt(state.tasks, index, task), nextTaskNumber }
}

/**
 * Fold task events; historical roster and mailbox records are intentionally ignored.
 * @param state - Team state before the committed event.
 * @param event - committed Session event.
 * @returns the next state, or the original reference when unchanged.
 */
export function applyTeamProjectionEvent(state: TeamProjectionState, event: SessionEvent): TeamProjectionState {
  if (state.failure !== undefined || event.type !== 'team/task') return state
  try {
    const selector = parsePersisted(event.type, teamEventSelectorSchema, event.data)
    if (selector.teamId !== state.id) return state
    if (selector.version !== 2) {
      throw new Error(`unsupported Agent Teams event version ${String(selector.version)}`)
    }
    return applyTask(state, parsePersisted(event.type, teamTaskEventSchema, event.data).task)
  } catch (error: unknown) {
    return { ...state, failure: error instanceof Error ? error.message : String(error) }
  }
}

const teamTaskViewSchema = z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  ready: z.boolean(),
  writeScopeWarnings: z.array(z.string()),
}).strict() as z.ZodType<TeamTaskView>
const teamProjectionSchema = z.object({
  tasks: z.array(teamTaskViewSchema),
  failure: z.string().optional(),
}).strict() as z.ZodType<TeamProjection>
const teamProjectionViews = new WeakMap<readonly TeamTaskSnapshot[], TeamProjection>()

/**
 * Build one detached client view, reusing it while the task collection is unchanged.
 * @param state - current Team projection state.
 * @returns detached non-deleted tasks and any projection failure.
 */
export function teamProjectionView(state: TeamProjectionState): TeamProjection {
  if (state.failure !== undefined) {
    return {
      tasks: state.tasks.filter(task => task.status !== 'deleted').map(task => projectTaskView(state, task)),
      failure: state.failure,
    }
  }
  let view = teamProjectionViews.get(state.tasks)
  if (view === undefined) {
    view = {
      tasks: state.tasks.filter(task => task.status !== 'deleted').map(task => projectTaskView(state, task)),
    }
    teamProjectionViews.set(state.tasks, view)
  }
  return view
}

/** Team projection selected by the projected Session identity. */
export const teamProjectionDefinition = {
  key: 'agentTeam',
  stateVersion: 7,
  stateSchema: teamProjectionEntrySchema,
  init: (header, inheritedEventCount) => emptyTeamState(header.id, inheritedEventCount),
  apply: applyTeamProjectionEvent,
  wire: { viewSchema: teamProjectionSchema, view: teamProjectionView },
} satisfies ProjectionDefinition<'agentTeam', TeamProjectionState>
