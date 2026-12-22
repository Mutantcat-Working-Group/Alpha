/**
 * Optional advisor tool over the existing spawn provider. The advisor route
 * lives in the owning Session; spawning a child never changes the parent route.
 * @module @mutantcat/dsh-advisor
 */

import type { Context } from '@mutantcat/cordis'
import { defineTool } from '@mutantcat/dsh-tools'
import {
  LlmError, ReasoningEffortId, sanitizeModelSelection, type ContentBlock, type LlmCallConfig,
} from '@mutantcat/dsh-llm'
import type { SubagentResult, SubagentRun } from '@mutantcat/dsh-subagent'
import type { Agent } from '@mutantcat/dsh-agent'
import {
  advisorModeProjectionDefinition,
} from '@mutantcat/dsh-advisor-mode'
import type {} from '@mutantcat/dsh-session-projection'
import { scopeChainOf, scopeOf } from '@mutantcat/dsh-scope'

export const name = 'advisor'
export const inject = ['tools', 'subagents', 'sessionProjections', 'agents']

interface AskAdvisorArgs {
  question: string
  context?: string
  attachmentIds?: string[]
}

/**
 * Keep only a reasoning effort the advisor route advertises. A stale saved
 * effort must not prevent the advisor from starting after the model changes.
 */
async function advisorOptions(
  ctx: Context,
  provider: string,
  model: string,
  effort: string | undefined,
  signal: AbortSignal,
) {
  const llm = ctx.get('llm')
  let requested: LlmCallConfig = {
    provider,
    model,
    ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
  }
  let prepared: Awaited<ReturnType<NonNullable<typeof llm>['prepareCall']>> | undefined
  if (llm !== undefined) {
    const sanitized = await sanitizeModelSelection(llm, {
      provider,
      model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }, signal)
    requested = {
      ...sanitized,
    }
    try {
      prepared = await llm.prepareCall(requested, signal)
    } catch (error) {
      if (
        !(error instanceof LlmError)
        || error.code !== 'UNSUPPORTED_REASONING_EFFORT'
        || requested.reasoningEffort === undefined
      ) throw error
      prepared = await llm.prepareCall({ provider, model }, signal)
    }
  }
  const route = prepared?.config ?? requested
  const inputModalities = prepared?.inputModalities
  return {
    agentOptions: {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    },
    imageCapable: inputModalities === undefined || inputModalities.includes('image'),
  }
}

function outputText(result: SubagentResult): string {
  return result.output
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function failure(result: SubagentResult): string {
  const reason = result.stopReason === 'completed' ? undefined : `advisor run ended: ${result.stopReason}`
  if (reason === undefined) return ''
  const diagnostic = result.diagnostic === undefined ? '' : `\nDiagnostic: ${result.diagnostic}`
  const partial = outputText(result)
  return `${reason}${diagnostic}${partial === '' ? '' : `\nPartial output:\n${partial}`}`
}

async function settle(run: SubagentRun): Promise<string> {
  let result: SubagentResult
  try {
    result = await run.result
  } finally {
    await run.dispose()
  }
  const error = failure(result)
  if (error !== '') throw new Error(error)
  return outputText(result)
}

function promptOf(args: AskAdvisorArgs): ContentBlock[] {
  return [{
    type: 'text',
    text: args.context === undefined
      ? `Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\n${args.question}`
      : `Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\n${args.question}\n\nContext:\n${args.context}`,
  }]
}

/** Visit retained images, including legacy nested tool-result content. */
function collectImageBlocks(
  content: readonly unknown[],
  visit: (block: Extract<ContentBlock, { type: 'image' }>) => void,
): void {
  for (const value of content) {
    if (typeof value !== 'object' || value === null) continue
    const block = value as { readonly type?: unknown; readonly content?: unknown }
    if (block.type === 'image') {
      const image = value as Extract<ContentBlock, { type: 'image' }>
      if (image.offloaded !== true) visit(image)
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      collectImageBlocks(block.content, visit)
    }
  }
}

/** Resolve explicitly requested images from the calling Session's durable model history. */
function advisorImages(
  session: Agent['session'],
  ids: readonly string[] | undefined,
): Extract<ContentBlock, { type: 'image' }>[] {
  if (ids === undefined || ids.length === 0) return []
  const order = [...new Set(ids)]
  const requested = new Set(order)
  const found = new Map<string, Extract<ContentBlock, { type: 'image' }>>()
  for (const message of session.deriveMessages()) {
    collectImageBlocks(message.content, (block) => {
      const key = String(block.attachment.attachmentId)
      if (requested.has(key) && !found.has(key)) found.set(key, block)
    })
  }
  return order.flatMap((id) => {
    const block = found.get(id)
    return block === undefined ? [] : [block]
  })
}

/**
 * Register ask_advisor in each Agent whose Session enables advisor mode.
 * @param ctx - Host context owning projections, subagents, and tool services.
 */
export function apply(ctx: Context): void {
  if (ctx.reflect._getImpl('advisorModeCapability') === undefined) {
    ctx.provide('advisorModeCapability', true)
  }
  ctx.effect(
    () => ctx.sessionProjections.register(advisorModeProjectionDefinition),
    'advisor: projection',
  )
  const compositionScope = scopeOf(ctx)
  const installs = new WeakMap<Agent, ReturnType<Context['inject']>>()
  const reconciling = new WeakMap<Agent, Promise<void>>()
  const uninstalls = new WeakMap<Agent, Map<ReturnType<Context['inject']>, Promise<void>>>()
  const pendingUninstalls = new Set<Promise<void>>()
  const pendingReconciles = new Set<Promise<void>>()
  const pendingCleanups = new Set<Promise<void>>()
  const removed = new WeakSet<Agent>()
  const rerun = new Set<Agent>()
  const mutatingTools = new WeakSet<Agent>()
  let disposed = false
  const belongs = (agent: Agent): boolean =>
    agent.session.header.origin !== 'subagent'
    && (compositionScope === undefined || scopeChainOf(scopeOf(agent.ctx)).includes(compositionScope))
  const available = (agent: Agent): boolean => {
    const state = ctx.sessionProjections.stateOf(agent.session, 'advisorMode')
    return state?.enabled === true && state.model !== undefined
      && ctx.subagents.getProvider('spawn') !== undefined
  }
  const stopped = (agent: Agent): boolean => disposed || removed.has(agent) || !belongs(agent)
  const uninstall = (agent: Agent, fiber: ReturnType<Context['inject']>): Promise<void> => {
    let byFiber = uninstalls.get(agent)
    if (byFiber === undefined) {
      byFiber = new Map()
      uninstalls.set(agent, byFiber)
    }
    const pending = byFiber.get(fiber)
    if (pending !== undefined) return pending
    const operation = Promise.resolve()
      .then(() => {
        mutatingTools.add(agent)
        return fiber.dispose().finally(() => { mutatingTools.delete(agent) })
      })
      .finally(() => {
        byFiber.delete(fiber)
        if (byFiber.size === 0) uninstalls.delete(agent)
        pendingUninstalls.delete(operation)
      })
    byFiber.set(fiber, operation)
    pendingUninstalls.add(operation)
    return operation
  }
  const reconcile = (agent: Agent): Promise<void> => {
    if (stopped(agent)) return Promise.resolve()
    const queued = reconciling.get(agent)
    if (queued !== undefined) {
      rerun.add(agent)
      return queued
    }
    const operation = (async () => {
      for (;;) {
        const existing = installs.get(agent)
        if (stopped(agent) || !available(agent)) {
          if (existing === undefined) return
          installs.delete(agent)
          await uninstall(agent, existing).catch((error: unknown) => {
            ctx.logger.warn(`advisor: failed to remove ask_advisor: ${String(error)}`)
          })
          continue
        }
        if (existing !== undefined) {
          await existing.await()
          if (!stopped(agent) && available(agent)) return
          continue
        }
        const fiber = agent.ctx.inject(['tools'], (runtimeCtx) => {
          mutatingTools.add(agent)
          try {
            runtimeCtx.tools.register(defineTool({
              name: 'ask_advisor',
              description: 'Ask the configured advisor model for guidance. The advisor runs separately and does not change the executor model or session route.',
              parameters: {
                question: { type: 'string', required: true, description: 'The question for the advisor.' },
                context: { type: 'string', description: 'Relevant code, constraints, or prior findings; the advisor does not inherit this conversation.' },
                attachmentIds: {
                  type: 'array', items: { type: 'string' },
                  description: 'Optional full image attachment ids (for example sha256:...) already present in this conversation to show the advisor.',
                },
              },
              output: {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { text: { type: 'string', required: true } },
                },
                render: (_args, value) => [{ type: 'text', text: (value).text }],
              },
              isConcurrencySafe: () => true,
              async execute(raw, exec) {
                const args = raw
                const parent = exec.agent
                if (parent === undefined) throw new Error('ask_advisor requires a calling agent')
                const current = ctx.sessionProjections.stateOf(parent.session, 'advisorMode')
                const model = current?.model
                if (current?.enabled !== true || model === undefined) {
                  throw new Error('advisor mode is disabled or has no advisor model')
                }
                exec.signal.throwIfAborted()
                const route = await advisorOptions(ctx, model.provider, model.model, model.reasoningEffort, exec.signal)
                exec.signal.throwIfAborted()
                const images = advisorImages(parent.session, args.attachmentIds)
                for (const id of args.attachmentIds ?? []) {
                  if (!images.some(image => String(image.attachment.attachmentId) === id)) {
                    throw new Error(`image attachment "${id}" is not present in this conversation`)
                  }
                }
                if (images.length > 0 && !route.imageCapable) {
                  throw new Error(`advisor model "${model.model}" does not support image input`)
                }
                // Subagent-origin sessions never register ask_advisor. Filtering
                // this scoped parent tool by name would fail global-tool validation.
                const run = await ctx.subagents.start('spawn', {
                  label: 'Advisor',
                  prompt: [...promptOf(args), ...images],
                  parent,
                  signal: exec.signal,
                  agentOptions: route.agentOptions,
                })
                return { text: await settle(run) }
              },
            }))
          } finally {
            mutatingTools.delete(agent)
          }
        })
        installs.set(agent, fiber)
        try {
          await fiber.await()
        } catch (error: unknown) {
          if (installs.get(agent) === fiber) installs.delete(agent)
          await uninstall(agent, fiber).catch((disposeError: unknown) => {
            ctx.logger.warn(`advisor: failed to dispose ask_advisor after install error: ${String(disposeError)}`)
          })
          throw error
        }
        if (stopped(agent) || !available(agent)) continue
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
      ctx.logger.warn(`advisor: failed to reconcile ask_advisor: ${String(error)}`)
    })
    void tracked
    return tracked
  }
  ctx.on('subagent/provider-added', (provider) => {
    if (provider.name === 'spawn') {
      for (const agent of ctx.agents.list()) void reconcile(agent)
    }
  })
  ctx.on('subagent/provider-removed', (provider) => {
    if (provider === 'spawn') {
      for (const agent of ctx.agents.list()) void reconcile(agent)
    }
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'advisor/mode') return
    for (const agent of ctx.agents.list()) {
      if (agent.session === session) void reconcile(agent)
    }
  })
  ctx.on('agent/created', async ({ agent }) => {
    removed.delete(agent)
    const pending = uninstalls.get(agent)
    if (pending !== undefined) await Promise.allSettled([...pending.values()])
    await reconcile(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    removed.add(agent)
    const pending = reconciling.get(agent)
    const cleanup = async (): Promise<void> => {
      const entry = installs.get(agent)
      if (entry === undefined) return
      installs.delete(agent)
      await uninstall(agent, entry).catch((error: unknown) => {
        ctx.logger.warn(`advisor: failed to clean up ask_advisor: ${String(error)}`)
      })
    }
    const operation = pending === undefined ? cleanup() : pending.then(cleanup, cleanup)
    pendingCleanups.add(operation)
    void operation.finally(() => { pendingCleanups.delete(operation) })
  })
  ctx.on('tools/change', () => {
    for (const agent of ctx.agents.list()) {
      if (!mutatingTools.has(agent)) void reconcile(agent)
    }
  })
  ctx.effect(() => async () => {
    disposed = true
    rerun.clear()
    await Promise.allSettled([...pendingReconciles, ...pendingCleanups])
    const entries: { agent: Agent; fiber: ReturnType<Context['inject']> }[] = []
    for (const agent of ctx.agents.list()) {
      const entry = installs.get(agent)
      if (entry !== undefined) {
        installs.delete(agent)
        entries.push({ agent, fiber: entry })
      }
    }
    await Promise.allSettled([
      ...pendingUninstalls,
      ...pendingCleanups,
      ...entries.map(({ agent, fiber }) => uninstall(agent, fiber)),
    ])
  }, 'advisor: dynamic tools')
  for (const agent of ctx.agents.list()) void reconcile(agent)
}
