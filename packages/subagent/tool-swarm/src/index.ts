/**
 * Persistent per-session swarm mode and bounded one-shot delegation.
 * @module @mutantcat/dsh-tool-swarm
 */

import { Context } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@mutantcat/dsh-agent'
import { brandString } from '@mutantcat/dsh-brand'
import type { CommandDefinitionId } from '@mutantcat/dsh-commands'
import type { ContentBlock } from '@mutantcat/dsh-llm'
import { scopeChainOf, scopeOf } from '@mutantcat/dsh-scope'
import type { ScopeKey } from '@mutantcat/dsh-scope'
import type { Session } from '@mutantcat/dsh-session'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection'
import { defineTool, type ToolDefinition } from '@mutantcat/dsh-tools'
import type { SubagentRun } from '@mutantcat/dsh-subagent'
import {
  collaborationModeProjectionDefinition,
  type CollaborationMode,
} from '@mutantcat/dsh-collaboration-mode'
import { writeCollaborationMode } from '@mutantcat/dsh-collaboration-mode/write'

export type * from './types.ts'

/** Stable Cordis plugin name. */
export const name = 'tool-swarm'

/** Required services for mode state, commands, and child runs. */
export const inject = ['tools', 'subagents', 'sessionProjections', 'agents', 'sessions']

/** Deployment-owned swarm limits. */
export interface Config {
  /** Registered `ctx.subagents` provider used for every member. */
  provider: string
  /** Default concurrent member count when a call omits `max_concurrency`. */
  maxConcurrency?: number
  /** Maximum members accepted in one call. */
  maxItems?: number
}

/** Loader schema for swarm limits. */
export const Config: z<Config> = z.object({
  provider: z.string().required(),
  maxConcurrency: z.natural().min(1).default(5),
  maxItems: z.natural().min(2).default(128),
})

/** Exact model-facing tool name. */
export const AGENT_SWARM = 'AgentSwarm'

const wireStateSchema = zod.object({ active: zod.boolean() }).strict()
const stateSchema = zod.object({
  active: zod.boolean(),
  inheritedEventCount: zod.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict()

/** Whether the shared durable collaboration mode selects Swarm. */
function sharedSwarmMode(ctx: Context, session: Session): boolean {
  return ctx.sessionProjections.stateOf(session, 'collaborationMode')?.mode === 'swarm'
}

/** Fold logged swarm state; sessions without a mode event start inactive. */
export const swarmProjectionDefinition = {
  key: 'swarm',
  stateSchema,
  init: (_header, inheritedEventCount) => ({ active: false, inheritedEventCount }),
  apply: (state, event) => {
    if (event.seq < state.inheritedEventCount) return state
    if (event.type === 'swarm/mode') return state.active === event.data.active ? state : { ...state, active: event.data.active }
    if (event.type === 'collaboration/mode') {
      const active = event.data.mode === 'swarm'
      return state.active === active ? state : { ...state, active }
    }
    return state
  },
  wire: {
    viewSchema: wireStateSchema,
    view: state => state.active ? { active: true } : { active: false },
  },
  stateVersion: 3,
} satisfies ProjectionDefinition<'swarm', { active: boolean; inheritedEventCount: number }>

/** One member's aggregate result, retained in original item order. */
export interface MemberResult {
  index: number
  item: string
  prompt: string
  status: 'completed' | 'failed' | 'aborted'
  runId?: string
  stopReason?: string
  output: string
  diagnostic?: string
}

/** Canonical aggregate returned to the model. */
export interface SwarmResult {
  total: number
  completed: number
  failed: number
  aborted: number
  results: MemberResult[]
}

interface SwarmArgs {
  prompt_template: string
  items: string[]
  max_concurrency?: number
}

/** One started member's settlement and idempotent cleanup operation. */
export interface SwarmOwnedRun {
  /** Result settlement followed by normal member disposal. */
  readonly settlement: Promise<unknown>
  /** Cancel and release this member during owner teardown. */
  dispose: () => Promise<void>
}

/** Owns cancellation and cleanup for one Agent's active swarm tool. */
export interface SwarmOwner {
  readonly controller: AbortController
  readonly runs: Map<SubagentRun, SwarmOwnedRun>
  disposed: boolean
  /** Abort owned members and wait for their settlement; repeated calls share cleanup. */
  cleanup: () => Promise<void>
  /** Provider startups still pending, including late disposal after cancellation. */
  readonly starting: Set<Promise<void>>
}

/**
 * Create an empty owner for explicit tool construction or schema collection.
 * @returns an owner with no active members.
 */
export function createSwarmOwner(): SwarmOwner {
  let cleanup: Promise<void> | undefined
  const runCleanup = (): Promise<void> => {
    cleanup ??= disposeOwner(owner)
    return cleanup
  }
  const owner: SwarmOwner = {
    controller: new AbortController(), runs: new Map(), starting: new Set(), disposed: false,
    cleanup: runCleanup,
  }
  return owner
}

/** Resolve and validate deployment limits for both Loader and direct calls. */
function resolveLimits(config: Config): Required<Config> {
  if (typeof config.provider !== 'string' || config.provider.trim() === '') {
    throw new Error('tool-swarm: provider must be a non-empty string')
  }
  const maxConcurrency = config.maxConcurrency ?? 5
  const maxItems = config.maxItems ?? 128
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error('tool-swarm: maxConcurrency must be a positive safe integer')
  }
  if (!Number.isSafeInteger(maxItems) || maxItems < 2) {
    throw new Error('tool-swarm: maxItems must be a safe integer of at least 2')
  }
  if (maxConcurrency > maxItems) {
    throw new Error('tool-swarm: maxConcurrency must not exceed maxItems')
  }
  return { provider: config.provider, maxConcurrency, maxItems }
}

/** Render only text blocks; other provider content remains in its child log. */
function outputText(output: readonly ContentBlock[]): string {
  return output
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Map a settled run to the aggregate without losing partial output. */
function memberResult(
  index: number,
  item: string,
  prompt: string,
  run: SubagentRun,
  outcome: { status: 'fulfilled'; value: Awaited<SubagentRun['result']> }
    | { status: 'rejected'; reason: unknown },
): MemberResult {
  if (outcome.status === 'rejected') {
    return {
      index, item, prompt, status: 'failed', output: '',
      diagnostic: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    }
  }
  const result = outcome.value
  return {
    index,
    item,
    prompt,
    status: result.stopReason === 'completed' ? 'completed' : result.stopReason === 'aborted' ? 'aborted' : 'failed',
    runId: run.id,
    stopReason: result.stopReason,
    output: outputText(result.output),
    ...result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic },
  }
}

/**
 * Settle and dispose every started run. Cancellation stops new launches and
 * leaves already-started members' results intact.
 */
async function executeItem(
  subagents: Context['subagents'],
  provider: string,
  parent: Agent,
  owner: SwarmOwner,
  item: string,
  prompt: string,
  index: number,
  signal: AbortSignal,
): Promise<MemberResult> {
  signal.throwIfAborted()
  const starting = subagents.start(provider, {
    prompt: [{ type: 'text', text: prompt }],
    parent,
    signal,
    catalogTag: 'swarm',
  })
  let startupSettled!: () => void
  const startup = new Promise<void>((resolve) => { startupSettled = resolve })
  owner.starting.add(startup)
  let lateDisposal = Promise.resolve()
  const pending = waitForStart(starting, signal, (lateStart) => {
    lateDisposal = disposeLateRun(lateStart)
    return lateDisposal
  })
  try {
    const settledStartup = await settle(pending)
    if (settledStartup.status === 'rejected') {
      if (!owner.controller.signal.aborted) throw settledStartup.reason
      return {
        index, item, prompt, status: 'aborted', output: '',
        /* v8 ignore next 3 -- waitForStart normalizes every provider rejection to Error. */
        diagnostic: settledStartup.reason instanceof Error
          ? settledStartup.reason.message
          : String(settledStartup.reason),
      }
    }
    const run = settledStartup.value
    if (run === undefined) {
      return {
        index, item, prompt, status: 'aborted', output: '',
        diagnostic: 'swarm was cancelled before this member finished starting',
      }
    }
    const settlement = (async () => {
      const outcome = await settle(run.result)
      await settle(run.dispose())
      return outcome
    })()
    owner.runs.set(run, { settlement, dispose: () => run.dispose() })
    try {
      return memberResult(index, item, prompt, run, await settlement)
    }
    finally {
      owner.runs.delete(run)
    }
  }
  finally {
    // Cleanup waits for both startup and disposal of a run returned after cancellation.
    void lateDisposal.finally(() => {
      owner.starting.delete(startup)
      startupSettled()
    })
  }
}

/** Stop awaiting startup on cancellation and dispose a run that arrives late. */
function waitForStart(
  starting: Promise<SubagentRun>,
  signal: AbortSignal,
  disposeLate: (starting: Promise<SubagentRun>) => Promise<void>,
): Promise<SubagentRun | undefined> {
  if (signal.aborted) {
    void disposeLate(starting)
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const abort = () => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      void disposeLate(starting)
      resolve(undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    starting.then((run) => {
      if (settled) return
      signal.removeEventListener('abort', abort)
      settled = true
      if (signal.aborted) {
        void disposeLate(Promise.resolve(run))
        resolve(undefined)
      }
      else resolve(run)
    }, (error: unknown) => {
      if (settled) return
      signal.removeEventListener('abort', abort)
      settled = true
      if (signal.aborted) resolve(undefined)
      else reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
    })
  })
}

/** Release a provider run returned after its caller stopped waiting. */
async function disposeLateRun(starting: Promise<SubagentRun>): Promise<void> {
  let run: SubagentRun
  try {
    run = await starting
  }
  catch {
    // The cancelled caller no longer receives startup failures.
    return
  }
  void settle(run.result)
  await settle(run.dispose())
}

/** Settle one owned promise while retaining its rejection as a result. */
async function settle<T>(promise: Promise<T>): Promise<
  { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }
> {
  try {
    return { status: 'fulfilled' as const, value: await promise }
  }
  catch (reason: unknown) {
    return { status: 'rejected' as const, reason }
  }
}

/** Render the complete aggregate as text for Native and replay presentation. */
function renderResult(result: SwarmResult): string {
  const members = result.results.map((member) => {
    const heading = `${String(member.index + 1)}. ${member.item} [${member.status}]`
    const output = member.output === '' ? '' : `\n${member.output}`
    const diagnostic = member.diagnostic === undefined ? '' : `\n${member.diagnostic}`
    return `${heading}${output}${diagnostic}`
  }).join('\n\n')
  return `Swarm: ${result.completed} completed, ${result.failed} failed, ${result.aborted} aborted.\n\n${members}`
}

/**
 * Build an unregistered AgentSwarm tool for schema collection or explicit registration.
 * Construction does not change Session state or register services.
 * @param ctx - services used when the returned tool executes.
 * @param config - fully resolved provider and deployment limits.
 * @param parent - Agent allowed to execute this tool instance.
 * @param owner - cancellation and active-member ownership for this instance.
 * @returns a tool definition bound to the supplied Agent and owner.
 */
export function createSwarmTool(
  ctx: Context,
  config: Required<Config>,
  parent: Agent,
  owner: SwarmOwner,
): ToolDefinition {
  return defineTool({
    name: AGENT_SWARM,
    description: 'Run independent items through subagents with a shared prompt template. '
      + 'The template must contain {{item}}, replaced by each item. Returns every member output or failure in item order.',
    parameters: {
      prompt_template: { type: 'string', required: true, description: 'Shared prompt containing {{item}}.' },
      items: {
        type: 'array', required: true, items: { type: 'string' },
        description: 'Independent items to substitute into the shared prompt.',
      },
      max_concurrency: {
        type: 'integer', description: 'Concurrent member limit, capped by deployment configuration.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer', required: true },
          completed: { type: 'integer', required: true },
          failed: { type: 'integer', required: true },
          aborted: { type: 'integer', required: true },
          results: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                index: { type: 'integer', required: true },
                item: { type: 'string', required: true },
                prompt: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['completed', 'failed', 'aborted'] },
                runId: { type: 'string' },
                stopReason: { type: 'string' },
                output: { type: 'string', required: true },
                diagnostic: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args: SwarmArgs, exec) {
      const agent = exec.agent
      if (agent === undefined || agent.id !== parent.id) throw new Error('AgentSwarm requires its owning agent')
      if (owner.disposed || owner.controller.signal.aborted) throw new Error('AgentSwarm owner is disposed')
      if (!sharedSwarmMode(ctx, agent.session)) {
        throw new Error('AgentSwarm is only available while swarm mode is active')
      }
      if (!args.prompt_template.includes('{{item}}')) {
        throw new Error('prompt_template must contain {{item}}')
      }
      if (args.items.length < 2 || args.items.length > config.maxItems) {
        throw new Error(`AgentSwarm requires between 2 and ${config.maxItems} items`)
      }
      const prompts = args.items.map(item => args.prompt_template.replaceAll('{{item}}', item))
      if (new Set(prompts).size !== prompts.length) {
        throw new Error('AgentSwarm items must produce distinct prompts')
      }
      const maxConcurrency = args.max_concurrency ?? config.maxConcurrency
      if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > config.maxConcurrency) {
        throw new Error(`max_concurrency must be between 1 and ${config.maxConcurrency}`)
      }
      const results = Array.from({ length: args.items.length }, () => undefined as MemberResult | undefined)
      let next = 0
      const work = args.items.map((item, index) => {
        const prompt = prompts[index]
        if (prompt === undefined) throw new Error('AgentSwarm rendered prompt is missing')
        return { item, prompt, index }
      })
      await Promise.all(Array.from({ length: Math.min(maxConcurrency, work.length) }, async () => {
        for (let job = work[next++]; job !== undefined; job = work[next++]) {
          const { item, prompt, index } = job
          if (exec.signal.aborted) {
            results[index] = {
              index, item, prompt,
              status: 'aborted', output: '', diagnostic: 'swarm was cancelled before this member started',
            }
            continue
          }
          results[index] = await executeItem(
            ctx.subagents, config.provider, agent, owner, item, prompt, index, AbortSignal.any([exec.signal, owner.controller.signal]),
          ).catch((error: unknown): MemberResult => ({
            index, item, prompt,
            status: exec.signal.aborted || owner.controller.signal.aborted ? 'aborted' : 'failed', output: '',
            diagnostic: (error as Error).message,
          }))
        }
      }))
      // Every worker fills its assigned slot before Promise.all resolves.
      const ordered = results as MemberResult[]
      return {
        total: ordered.length,
        completed: ordered.filter(result => result.status === 'completed').length,
        failed: ordered.filter(result => result.status === 'failed').length,
        aborted: ordered.filter(result => result.status === 'aborted').length,
        results: ordered,
      } satisfies SwarmResult
    },
    presentCall: args => ({
      card: 'generic', title: AGENT_SWARM, kind: 'other',
      content: [{ type: 'text', text: `${args.items.length} items\n${args.prompt_template}` }],
    }),
    presentResult: (_args, result) => ({
      card: 'generic', title: AGENT_SWARM, content: result.content,
    }),
  })
}

/**
 * Mount swarm mode. Dynamic Agent-scoped tools follow durable Session state;
 * a direct setup applies only to the supplied unpublished Session.
 * @param ctx - composition that owns the command and projection.
 * @param config - provider and concurrency limits.
 * @param session - optional direct-setup Session.
 */
export function apply(ctx: Context, config: Config, session?: Session): void {
  if (ctx.reflect._getImpl('swarmModeCapability') === undefined) {
    ctx.provide('swarmModeCapability', true)
  }
  const limits = resolveLimits(config)
  ctx.effect(
    () => ctx.sessionProjections.register(collaborationModeProjectionDefinition),
    'tool-swarm: collaboration projection',
  )
  ctx.effect(() => ctx.sessionProjections.register(swarmProjectionDefinition), 'tool-swarm: projection')
  const compositionScope: ScopeKey | undefined = scopeOf(ctx)
  interface Lifecycle {
    removed: boolean
  }
  interface Install {
    readonly fiber: ReturnType<Context['inject']>
    readonly lifecycle: Lifecycle
  }
  interface OwnedSwarm {
    readonly owner: SwarmOwner
    readonly lifecycle: Lifecycle
  }
  const lifecycles = new WeakMap<Agent, Lifecycle>()
  const installs = new WeakMap<Agent, Install>()
  const owners = new WeakMap<Agent, OwnedSwarm>()
  const reconciling = new WeakMap<Agent, Promise<void>>()
  const ownerCleanups = new WeakMap<Agent, Set<Promise<void>>>()
  const pendingUninstalls = new Set<Promise<void>>()
  const pendingOwnerCleanups = new Set<Promise<void>>()
  const pendingReconciles = new Set<Promise<void>>()
  const pendingCleanups = new Set<Promise<void>>()
  const rerun = new Set<Agent>()
  let disposed = false
  const belongs = (agent: Agent): boolean => session === undefined
    ? compositionScope !== undefined
      && scopeChainOf(scopeOf(agent.ctx)).includes(compositionScope)
    : agent.session === session
  const active = (agent: Agent): boolean =>
    agent.session.header.origin !== 'subagent'
    && ctx.subagents.getProvider(limits.provider) !== undefined
    && sharedSwarmMode(ctx, agent.session)
  const lifecycleOf = (agent: Agent): Lifecycle => {
    const existing = lifecycles.get(agent)
    if (existing !== undefined && !existing.removed) return existing
    const created: Lifecycle = { removed: false }
    lifecycles.set(agent, created)
    return created
  }
  const stopped = (agent: Agent, lifecycle: Lifecycle): boolean =>
    disposed || lifecycle.removed || !belongs(agent)
  const cleanupOwner = (agent: Agent, lifecycle?: Lifecycle): Promise<void> => {
    const entry = owners.get(agent)
    if (entry === undefined || (lifecycle !== undefined && entry.lifecycle !== lifecycle)) {
      return Promise.resolve()
    }
    owners.delete(agent)
    const cleanups = ownerCleanups.get(agent) ?? new Set<Promise<void>>()
    ownerCleanups.set(agent, cleanups)
    const operation = entry.owner.cleanup().finally(() => {
      cleanups.delete(operation)
      if (cleanups.size === 0 && ownerCleanups.get(agent) === cleanups) ownerCleanups.delete(agent)
      pendingOwnerCleanups.delete(operation)
    })
    cleanups.add(operation)
    pendingOwnerCleanups.add(operation)
    return operation
  }
  const uninstall = (_agent: Agent, fiber: ReturnType<Context['inject']>): Promise<void> => {
    const operation = Promise.resolve()
      .then(() => fiber.dispose())
      .finally(() => {
        pendingUninstalls.delete(operation)
      })
    pendingUninstalls.add(operation)
    return operation
  }
  const reconcile = (agent: Agent): Promise<void> => {
    const lifecycle = lifecycleOf(agent)
    if (stopped(agent, lifecycle)) return Promise.resolve().then(() => undefined)
    const queued = reconciling.get(agent)
    if (queued !== undefined) {
      rerun.add(agent)
      return queued
    }
    const operation = (async () => {
      for (;;) {
        const existing = installs.get(agent)
        if (stopped(agent, lifecycle) || !active(agent)) {
          if (existing === undefined) return
          installs.delete(agent)
          await uninstall(agent, existing.fiber).catch((error: unknown) => {
            ctx.logger.warn(`tool-swarm: failed to remove AgentSwarm: ${String(error)}`)
          })
          continue
        }
        if (existing !== undefined) {
          if (existing.lifecycle !== lifecycle) {
            installs.delete(agent)
            await uninstall(agent, existing.fiber).catch((error: unknown) => {
              ctx.logger.warn(`tool-swarm: failed to remove previous AgentSwarm lifecycle: ${String(error)}`)
            })
            continue
          }
          await existing.fiber.await()
          if (!stopped(agent, lifecycle) && active(agent)) return
          continue
        }
        const cleanups = ownerCleanups.get(agent)
        if (cleanups !== undefined && cleanups.size > 0) {
          await Promise.allSettled([...cleanups])
          continue
        }
        let owned = owners.get(agent)
        const createdOwner = owned === undefined || owned.lifecycle !== lifecycle
        if (owned === undefined || owned.lifecycle !== lifecycle) {
          owned = { owner: createSwarmOwner(), lifecycle }
          owners.set(agent, owned)
        }
        const owner = owned.owner
        const fiber = agent.ctx.inject(['tools'], (runtimeCtx) => {
          runtimeCtx.tools.register(createSwarmTool(ctx, limits, agent, owner))
        })
        installs.set(agent, { fiber, lifecycle })
        try {
          await fiber.await()
        } catch (error: unknown) {
          await disposeFailedInstall(agent, fiber, lifecycle)
          if (createdOwner) {
            await cleanupOwner(agent, lifecycle).catch((cleanupError: unknown) => {
              ctx.logger.warn(`tool-swarm: failed to clean up AgentSwarm owner: ${String(cleanupError)}`)
            })
          }
          throw error
        }
        if (stopped(agent, lifecycle) || !active(agent)) continue
        return
      }
    })()
    const settleReconcile = (): void => {
      pendingReconciles.delete(operation)
      reconciling.delete(agent)
      if (rerun.delete(agent)) void reconcile(agent)
    }
    reconciling.set(agent, operation)
    pendingReconciles.add(operation)
    const tracked = operation.then(settleReconcile, (error: unknown) => {
      settleReconcile()
      if (!disposed && !(lifecycles.get(agent)?.removed ?? false)) {
        ctx.logger.warn(`tool-swarm: failed to reconcile AgentSwarm: ${String(error)}`)
      }
    })
    void tracked
    return operation
  }
  ctx.on('session/event', (changed, event) => {
    if (event.type !== 'swarm/mode' && event.type !== 'collaboration/mode') return
    for (const agent of ctx.agents.list()) {
      if (agent.session === changed) void reconcile(agent)
    }
  }, { global: true })
  ctx.on('subagent/provider-added', (provider) => {
    if (provider.name === limits.provider) {
      for (const agent of ctx.agents.list()) void reconcile(agent)
    }
  })
  /** Dispose a failed install before propagating its original error. */
  async function disposeFailedInstall(
    agent: Agent,
    fiber: ReturnType<Context['inject']>,
    lifecycle: Lifecycle,
  ): Promise<void> {
    if (installs.get(agent)?.fiber === fiber && installs.get(agent)?.lifecycle === lifecycle) {
      installs.delete(agent)
    }
    await uninstall(agent, fiber).catch((disposeError: unknown) => {
      ctx.logger.warn(`tool-swarm: failed to dispose AgentSwarm after install error: ${String(disposeError)}`)
    })
  }
  ctx.on('subagent/provider-removed', (name) => {
    if (name === limits.provider) {
      for (const agent of ctx.agents.list()) void reconcile(agent)
    }
  })
  ctx.on('agent/created', async ({ agent }) => {
    lifecycleOf(agent)
    await reconcile(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const lifecycle = lifecycles.get(agent)
    if (lifecycle !== undefined) lifecycle.removed = true
    const pending = reconciling.get(agent)
    const removeInstalledTool = async (): Promise<void> => {
      const entry = installs.get(agent)
      if (entry === undefined || lifecycle === undefined || entry.lifecycle !== lifecycle) return
      installs.delete(agent)
      await uninstall(agent, entry.fiber).catch((error: unknown) => {
        ctx.logger.warn(`tool-swarm: failed to clean up AgentSwarm: ${String(error)}`)
      })
    }
    const removing = removeInstalledTool()
    const cleanup = async (): Promise<void> => {
      const work = [removing, cleanupOwner(agent, lifecycle).catch((cause: unknown) => {
        ctx.logger.warn(`tool-swarm: failed to clean up AgentSwarm: ${String(cause)}`)
      })]
      await Promise.allSettled(work)
    }
    const operation = pending === undefined ? cleanup() : pending.then(cleanup, cleanup)
    pendingCleanups.add(operation)
    void operation.finally(() => { pendingCleanups.delete(operation) })
  })
  ctx.effect(() => async () => {
    disposed = true
    rerun.clear()
    await Promise.allSettled([...pendingReconciles])
    const liveAgents = ctx.agents.list()
    const entries: { agent: Agent; fiber: ReturnType<Context['inject']> }[] = []
    for (const agent of liveAgents) {
      const entry = installs.get(agent)
      if (entry !== undefined) entries.push({ agent, fiber: entry.fiber })
    }
    const owned = liveAgents.flatMap((agent) => {
      const owner = owners.get(agent)
      return owner === undefined ? [] : [owner.owner]
    })
    await Promise.allSettled([
      ...pendingUninstalls,
      ...pendingOwnerCleanups,
      ...pendingCleanups,
      ...entries.map(({ agent, fiber }) => uninstall(agent, fiber)),
      ...owned.map(owner => owner.cleanup()),
    ])
  }, 'tool-swarm: dynamic tools')
  for (const agent of ctx.agents.list()) void reconcile(agent)

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: brandString<CommandDefinitionId>('@mutantcat/dsh-tool-swarm'),
      name: 'swarm',
      description: 'Turn swarm mode on or off',
      input: { hint: '[on|off]' },
      handler: async ({ agent, rawInput }) => {
        if (agent.session.header.origin === 'subagent') {
          return { kind: 'error', text: 'Switch collaboration mode from the root session.' }
        }
        const argument = rawInput.trim()
        if (argument !== '' && argument !== 'on' && argument !== 'off') {
          return { kind: 'error', text: 'Usage: /swarm [on|off]' }
        }
        const mode = ctx.sessionProjections.stateOf(agent.session, 'collaborationMode')?.mode ?? 'off'
        if (argument === '') {
          return {
            kind: 'success',
            text: mode === 'swarm'
              ? 'Swarm mode is on.'
              : mode === 'team'
                ? 'Swarm mode is off (Agent Teams is on).'
                : 'Swarm mode is off.',
          }
        }
        const selected = (current: CollaborationMode): CollaborationMode =>
          argument === 'on' ? 'swarm' : current === 'swarm' ? 'off' : current
        let targetMode: CollaborationMode = mode
        let persistenceError: string | undefined
        try {
          const result = await writeCollaborationMode(
            agent.session,
            {
              flush: async (session) => {
                const persistence = ctx.get('sessionPersistence')
                if (persistence === undefined) return false
                const durable = await persistence.flushSession(session.id)
                if (!durable) return false
                await ctx.sessions.flush(session)
                return durable
              },
            },
            ctx.sessionProjections,
            selected,
          )
          targetMode = result.mode
          if (!result.participated) {
            persistenceError = 'Swarm mode changed, but persistence was not confirmed.'
          }
        }
        catch (error: unknown) {
          persistenceError = `Swarm mode changed, but persistence was not confirmed: ${String(error)}`
        }
        await reconcile(agent)
        if (persistenceError !== undefined) return { kind: 'error', text: persistenceError }
        return { kind: 'success', text: `Swarm mode ${targetMode === 'swarm' ? 'on' : 'off'}.` }
      },
    })
  })
}

/** Abort and dispose every started member, then wait for owned settlement. */
async function disposeOwner(owner: SwarmOwner): Promise<void> {
  owner.disposed = true
  owner.controller.abort()
  const starting = [...owner.starting]
  const runs = [...owner.runs.values()]
  await Promise.allSettled([
    ...starting,
    ...runs.map(run => run.settlement),
    ...runs.map(async (run) => {
      await run.dispose()
      await run.settlement
    }),
  ])
}
