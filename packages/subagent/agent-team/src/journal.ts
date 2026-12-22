/** Serialized Team task transactions over the exact live Lead Session log. */

import type { Agent } from '@mutantcat/dsh-agent'
import type { Context } from '@mutantcat/cordis'
import type { SessionId } from '@mutantcat/dsh-session'
import { TeamError } from './error.ts'
import type { TeamState } from './projection.ts'
import { TeamId } from './types.ts'
import type { TeamTaskSnapshot } from './types.ts'

/** Owns per-Lead transaction order and committed Team event publication. */
export class TeamJournal {
  private readonly tails = new Map<SessionId, Promise<void>>()

  /** @param ctx - context carrying the Session durability service. */
  constructor(private readonly ctx: Context) {}

  /**
   * Read authoritative Team state for one exact live Lead.
   * @param root - exact live Lead Session.
   * @returns the current validated Team projection.
   */
  state(root: Agent): TeamState {
    const projection = this.ctx.sessionProjections.stateOf(root.session, 'agentTeam')
    if (projection === undefined) throw new Error('Agent Teams projection is not registered')
    if (projection.failure !== undefined) throw new TeamError(projection.failure, 'TEAM_STATE_CORRUPT')
    return projection
  }

  /**
   * Serialize one Lead's asynchronous mutation operation.
   * @param rootId - exact Lead Session identity.
   * @param operation - mutation to run after prior transactions settle.
   * @returns the operation result.
   */
  async transact<T>(rootId: SessionId, operation: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(rootId) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(rootId, tail)
    try {
      return await run
    } finally {
      if (this.tails.get(rootId) === tail) this.tails.delete(rootId)
    }
  }

  /**
   * Append and flush one task revision, reporting unconfirmed durability explicitly.
   * @param root - exact live Lead Session receiving the task event.
   * @param task - complete next task revision.
   * @returns once the Session durability barrier confirms the append.
   */
  async appendAndFlush(root: Agent, task: TeamTaskSnapshot): Promise<void> {
    root.session.append('team/task', { version: 2, teamId: TeamId(root.id), task })
    try {
      const participated = await this.ctx.sessions.flush(root.session)
      // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- Legacy flush results omit the flag.
      if (participated === false) throw new Error('No session durability listener participated')
    } catch (error: unknown) {
      throw new TeamError(
        `task "${task.id}" revision ${task.revision} is visible, but persistence was not confirmed; read the task before retrying`,
        'TEAM_TASK_PERSISTENCE_UNCONFIRMED',
        { cause: error },
      )
    }
  }
}
