/** Shared task boards owned by subagent tree roots. */

import { Context, Service } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import type { Agent } from '@mutantcat/dsh-agent'
import type {} from '@mutantcat/dsh-session-projection'
import type {} from '@mutantcat/dsh-subagent'
import { collaborationModeProjectionDefinition, collaborationModeState } from '@mutantcat/dsh-collaboration-mode'
import { TeamError } from './error.ts'
import { TeamJournal } from './journal.ts'
import { teamProjectionDefinition } from './projection.ts'
import { TeamTaskBoard } from './task-board.ts'
import type { TeamTaskId } from './types.ts'
import type { Config, CreateTeamTaskRequest, TeamTaskView, UpdateTeamTaskRequest } from './types.ts'

export type * from './types.ts'
export { TeamId, TeamMessageId, TeamTaskId } from './types.ts'
export { TeamError } from './error.ts'
export { teamProjectionDefinition } from './projection.ts'

declare module '@mutantcat/cordis' {
  interface Context {
    agentTeams: TeamService
  }
}

const DEFAULT_MAX_TASKS = 256
/** Services required by the Team task-board plugin. */
export const inject = ['agents', 'sessions', 'sessionProjections', 'subagents']

/** Validate one positive safe-integer deployment limit. */
function positiveLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TeamError(`${name} must be a positive safe integer`, 'TEAM_INVALID_CONFIG')
  }
  return value
}

/** Agent Teams service backed by the exact live Lead Session log. */
export class TeamService extends Service {
  static inject = ['agents', 'sessions', 'sessionProjections', 'subagents']

  static Config: z<Config> = z.object({
    maxTasks: z.number().step(1).min(1).default(DEFAULT_MAX_TASKS),
  })

  private readonly tasks: TeamTaskBoard

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'agentTeams')
    const maxTasks = config.maxTasks === undefined
      ? positiveLimit('maxTasks', DEFAULT_MAX_TASKS)
      : positiveLimit('maxTasks', config.maxTasks)
    ctx.effect(() => {
      const disposeTeam = ctx.sessionProjections.register(teamProjectionDefinition)
      const disposeMode = ctx.sessionProjections.register(collaborationModeProjectionDefinition)
      return () => { disposeMode(); disposeTeam() }
    }, 'agentTeams.projections')
    this.tasks = new TeamTaskBoard(ctx, new TeamJournal(ctx), maxTasks)
  }

  /**
   * Read the Team selection shared by the caller's subagent tree.
   * @param caller - exact live Agent whose tree is checked.
   * @returns whether the root Session selects Team mode.
   */
  isEnabled(caller: Agent): boolean {
    return collaborationModeState(this.ctx.subagents.rootOf(caller).session, this.ctx.sessionProjections) === 'team'
  }

  /**
   * Create one unowned pending task in the Team Lead log.
   * @param caller - exact live Team member creating the task.
   * @param request - task text, blockers, and advisory write scopes.
   * @param signal - caller cancellation for the operation.
   * @returns the revision-one task view.
   */
  async createTask(caller: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
    return await this.tasks.create(caller, this.ctx.subagents.rootOf(caller), request, signal)
  }

  /**
   * Return one task, including a deleted tombstone.
   * @param caller - exact live Team member reading the task.
   * @param id - Team-local task identity.
   * @returns the latest task value and derived readiness diagnostics.
   */
  getTask(caller: Agent, id: TeamTaskId): TeamTaskView {
    return this.tasks.get(this.ctx.subagents.rootOf(caller), id)
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param caller - exact live Team member reading the board.
   * @returns detached current task views.
   */
  listTasks(caller: Agent): TeamTaskView[] {
    return this.tasks.list(this.ctx.subagents.rootOf(caller))
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param request - task identity, expected revision, action, and action fields.
   * @param signal - caller cancellation for the operation.
   * @returns the committed next task revision.
   */
  async updateTask(caller: Agent, request: UpdateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
    return await this.tasks.update(caller, this.ctx.subagents.rootOf(caller), request, signal)
  }
}

export default TeamService
