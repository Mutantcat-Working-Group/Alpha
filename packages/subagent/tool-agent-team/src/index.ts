/** Task-board tools and guidance added for Agents whose subagent tree runs in Team mode. */

import type { Context } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import type { Agent } from '@mutantcat/dsh-agent'
import type { Session } from '@mutantcat/dsh-session'
import type {} from '@mutantcat/dsh-collaboration-mode/types'
import type {} from '@mutantcat/dsh-session-projection'
import { SubagentError } from '@mutantcat/dsh-subagent'
import { scopeChainOf, scopeOf } from '@mutantcat/dsh-scope'
import type { ScopeKey } from '@mutantcat/dsh-scope'
import {
  type TeamTaskId,
  type TeamTaskView,
} from '@mutantcat/dsh-agent-team'
import {
  defineTool,
  ToolArgsError,
  type InferValue,
  type ValueSchemaSpec,
} from '@mutantcat/dsh-tools'
import { brandString } from '@mutantcat/dsh-brand'

/** Cordis plugin name. */
export const name = 'tool-agent-team'
/** Services required by the Team tool plugin. */
export const inject = [
  'agentTeams',
  'subagents',
  'sessionProjections',
  'tools',
  'systemPrompt',
  'agents',
]

/** The Team tool plugin takes no configuration. */
export type Config = Record<never, never>

/** Loader schema for the opt-in Team tool plugin. */
export const Config: z<Config> = z.object({})

/** Model-facing collaboration guidance shared by Lead and teammates. */
const TEAM_POLICY = `Agent Teams is available in this session.

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Use the names returned by subagent, subagent_fork, or list_agents as owner when assigning or filtering shared tasks. The root can reassign tasks to itself or any continuable descendant; other agents claim ready tasks themselves. Shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. The root agent must wait for required teammates before giving the final answer.

Task changes do not start idle agents or add inbox messages. Use send_message when another agent needs to act on a task.`

/** One shared task, matching the public `TeamTaskView`. */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'completed', 'deleted'] },
    owner: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const TASK_LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: { type: 'array', required: true, items: TASK_VIEW_SCHEMA },
    nextCursor: { type: 'integer' },
  },
} as const

function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

const TEAM_TOOL_NAMES = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'] as const

type NamedTaskView = Omit<TeamTaskView, 'ownerId' | 'ownerName'> & { readonly owner?: string }

function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  if (agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  return agent
}

/**
 * Register Team tools and guidance for live root and descendant Agents in
 * Team mode. Team and Swarm share the Session's durable collaboration mode.
 * @param ctx - context carrying Team, subagent, tool, and system prompt services.
 * @param _config - the empty plugin configuration.
 */
export function apply(ctx: Context, _config: Config = {}): void {
  if (ctx.reflect._getImpl('teamModeCapability') === undefined) {
    ctx.provide('teamModeCapability', true)
  }
  const withOwnerName = ({ ownerId, ownerName, ...task }: TeamTaskView): NamedTaskView =>
    ownerId === undefined ? task : { ...task, owner: ownerName ?? ownerId }

  const compositionScope: ScopeKey | undefined = scopeOf(ctx)
  interface Lifecycle {
    removed: boolean
  }
  interface Install {
    readonly fiber: ReturnType<Context['inject']>
    readonly lifecycle: Lifecycle
  }
  const lifecycles = new WeakMap<Agent, Lifecycle>()
  const installs = new WeakMap<Agent, Install>()
  const reconciling = new WeakMap<Agent, Promise<void>>()
  const pendingUninstalls = new Set<Promise<void>>()
  const pendingReconciles = new Set<Promise<void>>()
  const pendingCleanups = new Set<Promise<void>>()
  const rerun = new Set<Agent>()
  const mutatingTools = new WeakSet<Agent>()
  let disposed = false

  const belongs = (agent: Agent): boolean => compositionScope === undefined
    || scopeChainOf(scopeOf(agent.ctx)).includes(compositionScope)
  const enabled = (agent: Agent): boolean => {
    try {
      return ctx.agentTeams.isEnabled(agent)
    } catch (error: unknown) {
      if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
        return false
      }
      throw error
    }
  }
  const lifecycleOf = (agent: Agent): Lifecycle => {
    const existing = lifecycles.get(agent)
    if (existing !== undefined && !existing.removed) return existing
    const created: Lifecycle = { removed: false }
    lifecycles.set(agent, created)
    return created
  }
  const stopped = (agent: Agent, lifecycle: Lifecycle): boolean =>
    disposed || lifecycle.removed || !belongs(agent)
  const uninstall = (agent: Agent, fiber: ReturnType<Context['inject']>): Promise<void> => {
    const operation = Promise.resolve()
      .then(() => {
        mutatingTools.add(agent)
        return fiber.dispose().finally(() => { mutatingTools.delete(agent) })
      })
      .finally(() => {
        pendingUninstalls.delete(operation)
      })
    pendingUninstalls.add(operation)
    return operation
  }
  const reconcile = (agent: Agent): Promise<void> => {
    const lifecycle = lifecycleOf(agent)
    if (stopped(agent, lifecycle)) return Promise.resolve()
    const queued = reconciling.get(agent)
    if (queued !== undefined) {
      rerun.add(agent)
      return queued
    }
    const operation = (async () => {
      for (;;) {
        const existing = installs.get(agent)
        if (stopped(agent, lifecycle) || !enabled(agent)) {
          if (existing === undefined) return
          installs.delete(agent)
          await uninstall(agent, existing.fiber).catch((error: unknown) => {
            ctx.logger.warn(`tool-agent-team: failed to remove Team tools: ${String(error)}`)
          })
          continue
        }
        if (existing !== undefined) {
          if (existing.lifecycle !== lifecycle) {
            installs.delete(agent)
            await uninstall(agent, existing.fiber).catch((error: unknown) => {
              ctx.logger.warn(`tool-agent-team: failed to remove previous Team lifecycle: ${String(error)}`)
            })
            continue
          }
          await existing.fiber.await()
          if (!stopped(agent, lifecycle) && enabled(agent)) return
          continue
        }
        const fiber = agent.ctx.inject(['tools', 'systemPrompt'], (runtimeCtx) => {
          mutatingTools.add(agent)
          try {
            const scope = scopeOf(agent.ctx)
            const occupied = TEAM_TOOL_NAMES.filter(name => runtimeCtx.tools.get(name, scope) !== undefined)
            if (occupied.length > 0) {
              throw new Error(`tool-agent-team: Agent scope already registers ${occupied.join(', ')}`)
            }
            runtimeCtx.systemPrompt.section({
              name: 'team:policy',
              order: runtimeCtx.systemPrompt.getSectionOrder('TEAM_POLICY'),
              text: () => enabled(agent) ? TEAM_POLICY : '',
            })
            runtimeCtx.tools.register(defineTool({
              name: 'team_task_create',
              description: 'Create one unowned pending task on the shared Team task board.',
              parameters: {
                subject: { type: 'string', required: true, description: 'Concise task title.' },
                description: { type: 'string', required: true, description: 'Complete task details and acceptance criteria.' },
                blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
                write_scopes: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Advisory file or directory prefixes relative to the workspace root; no absolute paths or ".." segments. Omit or pass [] if no workspace files will be modified.',
                },
              },
              output: jsonOutput(TASK_VIEW_SCHEMA),
              async execute(args, exec) {
                const caller = callingAgent(exec.agent, 'team_task_create')
                const task = await ctx.agentTeams.createTask(caller, {
                  subject: args.subject,
                  description: args.description,
                  ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(brandString<TeamTaskId>) },
                  ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
                }, exec.signal)
                return withOwnerName(task)
              },
            }))
            runtimeCtx.tools.register(defineTool({
              name: 'team_task_list',
              description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
              parameters: {
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Optional exact status filter.' },
                owner: { type: 'string', description: 'Optional owner agent name filter; cannot be combined with unowned.' },
                unowned: { type: 'boolean', description: 'Filter tasks by whether they have no owner; cannot be combined with owner.' },
                ready: { type: 'boolean', description: 'Optional readiness filter.' },
                cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
                limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
              },
              output: jsonOutput(TASK_LIST_VALUE_SCHEMA),
              isConcurrencySafe: () => true,
              async execute(args, exec) {
                const cursor = args.cursor ?? 0
                const limit = args.limit ?? 50
                if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ToolArgsError(['cursor must be a non-negative safe integer'])
                if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ToolArgsError(['limit must be an integer from 1 through 100'])
                const caller = callingAgent(exec.agent, 'team_task_list')
                if (args.owner !== undefined && args.unowned !== undefined) throw new ToolArgsError(['owner and unowned filters cannot be combined'])
                const owner = args.owner === undefined
                  ? undefined
                  : await ctx.subagents.resolveName(caller, args.owner, exec.signal)
                const filtered = ctx.agentTeams.listTasks(caller).filter(task =>
                  (args.status === undefined || task.status === args.status)
                  && (owner === undefined || task.ownerId === owner)
                  && (args.unowned === undefined || (task.ownerId === undefined) === args.unowned)
                  && (args.ready === undefined || task.ready === args.ready))
                const page = filtered.slice(cursor, cursor + limit)
                return {
                  tasks: page.map(withOwnerName),
                  ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {}),
                }
              },
            }))
            runtimeCtx.tools.register(defineTool({
              name: 'team_task_get',
              description: 'Read the complete latest value of one shared task before changing or executing it.',
              parameters: {
                task_id: { type: 'string', required: true, description: 'Shared task id.' },
              },
              output: jsonOutput(TASK_VIEW_SCHEMA),
              isConcurrencySafe: () => true,
              execute(args, exec) {
                const caller = callingAgent(exec.agent, 'team_task_get')
                const task = ctx.agentTeams.getTask(caller, brandString<TeamTaskId>(args.task_id))
                return Promise.resolve(withOwnerName(task))
              },
            }))
            runtimeCtx.tools.register(defineTool({
              name: 'team_task_update',
              description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
              parameters: {
                task_id: { type: 'string', required: true, description: 'Shared task id.' },
                expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
                action: {
                  type: 'string',
                  required: true,
                  enum: ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'],
                  description: 'Task transition to apply.',
                },
                subject: { type: 'string', description: 'Replacement title for edit.' },
                description: { type: 'string', description: 'Replacement details for edit.' },
                blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
                write_scopes: { type: 'array', items: { type: 'string' }, description: 'Replacement workspace-relative write scopes for edit.' },
                owner: { type: 'string', description: 'Agent name of the root or any continuable descendant for root-only reassign; omit to unassign.' },
              },
              output: jsonOutput(TASK_VIEW_SCHEMA),
              async execute(args, exec) {
                const caller = callingAgent(exec.agent, 'team_task_update')
                const taskId = brandString<TeamTaskId>(args.task_id)
                const task = await ctx.agentTeams.updateTask(caller, {
                  taskId,
                  expectedRevision: args.expected_revision,
                  action: args.action,
                  ...args.subject === undefined ? {} : { subject: args.subject },
                  ...args.description === undefined ? {} : { description: args.description },
                  ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(brandString<TeamTaskId>) },
                  ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
                  ...args.owner === undefined ? {} : { owner: await ctx.subagents.resolveName(caller, args.owner, exec.signal) },
                }, exec.signal)
                return withOwnerName(task)
              },
            }))
          } finally {
            mutatingTools.delete(agent)
          }
        })
        installs.set(agent, { fiber, lifecycle })
        try {
          await fiber.await()
        } catch (error: unknown) {
          if (installs.get(agent)?.fiber === fiber) installs.delete(agent)
          await uninstall(agent, fiber).catch((disposeError: unknown) => {
            ctx.logger.warn(`tool-agent-team: failed to dispose Team tools after install error: ${String(disposeError)}`)
          })
          throw error
        }
        if (stopped(agent, lifecycle) || !enabled(agent)) continue
        return
      }
    })()
    reconciling.set(agent, operation)
    pendingReconciles.add(operation)
    const tracked = operation.finally(() => {
      pendingReconciles.delete(operation)
      reconciling.delete(agent)
      if (rerun.delete(agent)) void reconcile(agent)
    }).catch((error: unknown) => {
      ctx.logger.warn(`tool-agent-team: failed to reconcile Team tools: ${String(error)}`)
    })
    void tracked
    return tracked
  }

  const reconcileAll = (): void => {
    for (const agent of ctx.agents.list()) void reconcile(agent)
  }
  ctx.on('agent/created', async ({ agent }) => {
    lifecycleOf(agent)
    await reconcile(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const lifecycle = lifecycles.get(agent)
    if (lifecycle !== undefined) lifecycle.removed = true
    const pending = reconciling.get(agent)
    const cleanup = async (): Promise<void> => {
      const entry = installs.get(agent)
      if (entry === undefined || lifecycle === undefined || entry.lifecycle !== lifecycle) return
      installs.delete(agent)
      await uninstall(agent, entry.fiber).catch((error: unknown) => {
        ctx.logger.warn(`tool-agent-team: failed to clean up Team tools: ${String(error)}`)
      })
    }
    const removing = Promise.resolve(pending).then(cleanup, cleanup)
    pendingCleanups.add(removing)
    void removing.finally(() => { pendingCleanups.delete(removing) })
  })
  ctx.on('session/event', (session: Session, event) => {
    if (event.type !== 'collaboration/mode' && event.type !== 'swarm/mode') return
    void session
    reconcileAll()
  }, { global: true })
  ctx.on('tools/change', () => {
    for (const agent of ctx.agents.list()) {
      if (!mutatingTools.has(agent)) void reconcile(agent)
    }
  })
  ctx.on('subagent/start', () => { reconcileAll() })
  ctx.effect(() => async () => {
    disposed = true
    rerun.clear()
    await Promise.allSettled([...pendingReconciles, ...pendingCleanups])
    const entries: { agent: Agent; fiber: ReturnType<Context['inject']> }[] = []
    for (const agent of ctx.agents.list()) {
      const entry = installs.get(agent)
      if (entry !== undefined) {
        installs.delete(agent)
        entries.push({ agent, fiber: entry.fiber })
      }
    }
    await Promise.allSettled([
      ...pendingUninstalls,
      ...pendingCleanups,
      ...entries.map(({ agent, fiber }) => uninstall(agent, fiber)),
    ])
  }, 'tool-agent-team: dynamic tools')
  reconcileAll()
}
