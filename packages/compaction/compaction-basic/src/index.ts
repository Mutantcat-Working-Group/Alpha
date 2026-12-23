/**
 * Basic replay-aware compaction backend.
 *
 * @module @mutantcat/dsh-compaction-basic
 */

import { Context } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import { CompactionEngine, isCompactCheckpointSource, ManualCompactionError } from '@mutantcat/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@mutantcat/dsh-compaction'
import type { EpochHeader, Session, SessionSeq } from '@mutantcat/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@mutantcat/dsh-llm'
import { resolveImageAttachmentAccess } from '@mutantcat/dsh-llm'
import type { ImageAttachmentAccessResolver, LlmCallConfig } from '@mutantcat/dsh-llm'
import { assertNever } from '@mutantcat/dsh-util-values'
import type { Agent, PreStepDecision } from '@mutantcat/dsh-agent'
import type { CommandId } from '@mutantcat/dsh-commands/brand'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@mutantcat/dsh-compaction-tool-result-pruner'
import {
  resolveHeadroomTokens,
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import {
  effectiveCompactionHeader,
  overflowCompactionHeader,
} from './effective-header.ts'
import { summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryPlan, SummaryResult } from './summarizer.ts'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Whether one surface node is already a compaction checkpoint message. */
function isCompactCheckpointNode(session: Session, seq: SessionSeq): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const event = session.eventAt(seq)
  return event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)
}

/** Whether every surface node in one selected compaction range is already a checkpoint. */
function isCompactCheckpointRange(session: Session, start: SessionSeq, end: SessionSeq): boolean {
  const nodes = session.surface.nodes
  const first = nodes.indexOf(start)
  const last = nodes.indexOf(end)
  if (first < 0 || last < first) return false
  for (let index = first; index <= last; index += 1) {
    const seq = nodes[index]
    if (seq === undefined || !isCompactCheckpointNode(session, seq)) return false
  }
  return true
}

/** Resolve the conversation target used to select an optional policy override. */
function conversationTarget(
  agent: Agent,
  header?: EpochHeader,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const effective = header ?? effectiveCompactionHeader(agent.session, agent.options).header
  const config = effective?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly headerOverrides = new WeakMap<Agent, EpochHeader[]>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    ctx.sessionProjections.register(answeredRouteProjectionDefinition)
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // Price the proposed route before the loop commits its header or new input.
    ctx.on('agent/request', async ({ agent, signal }, next) => {
      const config = await next()
      const previous = agent.session.requestHeader()
      if (signal.aborted || previous === undefined || config.provider === '' || config.model === ''
        || (previous.config.provider === config.provider && previous.config.model === config.model)) return config
      try {
        const result = await this.compactPressure(agent, { ...previous, config }, signal, true)
        if (result !== null) logResult(result, 'model switch')
      }
      catch (error: unknown) {
        signal.throwIfAborted()
        const message = error instanceof Error ? error.message : String(error)
        throw new LlmError(
          `Cannot switch to ${config.provider}/${config.model}: context compaction failed: ${message}. `
          + 'Retry or select a model with a larger context window.',
          'MODEL_SWITCH_COMPACTION_FAILED',
          { cause: error },
        )
      }
      return config
    }, { prepend: true })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const header = overflowCompactionHeader(agent.session, agent.options)
      if (header === undefined) return next()
      const target = header.config
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.withHeaderOverride(agent, header, () =>
          this.compactIfNeeded(agent, 'context-overflow', signal))
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    header?: EpochHeader,
    plan?: SummaryPlan,
  ): Promise<SummaryResult> {
    const resolvedHeader = header ?? effectiveCompactionHeader(agent.session, agent.options).header
    const target = conversationTarget(agent, resolvedHeader)
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    return summarizeWithLlm(this.ctx, config, input, agent, signal, resolvedHeader, plan)
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const effective = effectiveCompactionHeader(agent.session, agent.options)
    const override = this.currentHeaderOverride(agent)
    if (override !== undefined) {
      return this.compactWithHeader(agent, trigger, signal, override)
    }
    if (!effective.latest || effective.header === undefined) return null
    return this.compactWithHeader(agent, trigger, signal, effective.header)
  }

  /**
   * Run one compaction policy pass against an already-resolved effective
   * header. Keeping this separate preserves the public `compactRegion`
   * dispatch while ensuring overflow recovery and pending selections cannot
   * silently re-resolve to a different route mid-transaction.
   */
  private async compactWithHeader(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
    header: EpochHeader,
  ): Promise<CompactionResult | null> {
    switch (trigger) {
      case 'context-overflow': {
        const prune = this.ctx.get('toolResultPruner')
        if (prune !== undefined) {
          prune.pruneSession(agent.session)
        }
        const measurement = this.ctx.tokenMeter.measure(agent.session, header)
        const range = selectCompactableRange(agent.session, measurement, 0)
        if (range === null) return null
        return this.withHeaderOverride(agent, header, () =>
          this.compactRegion(range.start, range.end, agent, signal))
      }
      case 'pressure':
        return this.compactPressure(agent, header, signal, false)
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /** Compact against one resolved target, optionally requiring it to fit after a model switch. */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    requireBelowThreshold: boolean,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session, header)

    const prune = this.ctx.get('toolResultPruner')

    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const context = info.context
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const reservedCompletionTokens = resolveReservedCompletionTokens(
      header.config.maxTokens,
      info.defaultMaxTokens,
      context.contextWindow,
    )
    const spec = resolveCompactSpec(policy, context.contextWindow, reservedCompletionTokens)
    if (measurement.totalTokens < spec.thresholdTokens) return null

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session, header)
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null

    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        if (result === null && !requireBelowThreshold) return null
        throw new Error(
          'no safe compaction range can reduce context below threshold '
          + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
        )
      }
      if (isCompactCheckpointRange(agent.session, range.start, range.end)) {
        if (result === null && !requireBelowThreshold) return null
        break
      }
      result = await this.withHeaderOverride(agent, header, () =>
        this.compactRegion(range.start, range.end, agent, signal))
      measurement = meter.measure(agent.session, header)
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }

    throw new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const header = this.currentHeaderOverride(agent)
      ?? effectiveCompactionHeader(agent.session, agent.options).header
    return this.compactRegionWithHeader(start, end, agent, signal, header)
  }

  /** Compact one region against an explicitly resolved effective header. */
  private compactRegionWithHeader(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal: AbortSignal | undefined,
    header: EpochHeader | undefined,
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(header),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /** Resolve the pinned header for a nested public dispatch, if any. */
  private currentHeaderOverride(agent: Agent): EpochHeader | undefined {
    const stack = this.headerOverrides.get(agent)
    return stack?.at(-1)
  }

  /**
   * Pin one schema for the duration of a nested public dispatch so async
   * re-resolution cannot switch routes mid-transaction.
   */
  private async withHeaderOverride<T>(
    agent: Agent,
    header: EpochHeader,
    operation: () => Promise<T>,
  ): Promise<T> {
    const stack = this.headerOverrides.get(agent) ?? []
    stack.push(header)
    this.headerOverrides.set(agent, stack)
    try {
      return await operation()
    } finally {
      stack.pop()
      if (stack.length === 0) this.headerOverrides.delete(agent)
    }
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const header = effectiveCompactionHeader(agent.session, agent.options).header
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session, header),
            0,
          )
          if (range === null) return null
          return await compactSurfaceRegion(
            this.regionDependencies(header),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(
    header: EpochHeader | undefined,
  ): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      header,
      summarize: (input, owner, abort, resolvedHeader, plan) =>
        this.summarize(input, owner, abort, resolvedHeader, plan),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      summaryPlan: (agent, resolvedHeader, signal) =>
        this.summaryPlan(agent, resolvedHeader, signal),
    }
  }

  /** Resolve target, policy, capacity, and request projections once for the default summarizer. */
  private async summaryPlan(
    agent: Agent,
    header?: EpochHeader,
    signal?: AbortSignal,
  ): Promise<SummaryPlan | undefined> {
    if (this.summarize !== BasicCompactionEngine.prototype.summarize) return undefined

    const answered = this.ctx.sessionProjections.stateOf(agent.session, 'compactionAnsweredRoute')
    if (answered !== undefined && answered !== null) {
      const policy = resolveTargetPolicy(this.config, answered)
      return this.completeSummaryPlan(policy.summarizationProvider.length > 0
        ? { provider: policy.summarizationProvider, model: policy.summarizationModel }
        : answered, policy, signal)
    }

    const target = conversationTarget(agent, header) ?? routeOf(agent.options)
    if (target !== undefined) {
      const policy = resolveTargetPolicy(this.config, target)
      return this.completeSummaryPlan(policy.summarizationProvider.length > 0
        ? { provider: policy.summarizationProvider, model: policy.summarizationModel }
        : target, policy, signal)
    }

    // A deployment may configure an auxiliary route before any conversation target exists.
    if (this.config.summarizationProvider.length > 0) {
      return this.completeSummaryPlan({
        provider: this.config.summarizationProvider,
        model: this.config.summarizationModel,
      }, this.config, signal)
    }
    return undefined
  }

  /** Resolve model capacity and route-aware request projections for one chosen target. */
  private async completeSummaryPlan(
    target: { provider: string; model: string },
    policy: Pick<ResolvedTargetPolicy, 'maxTokens' | 'headroomTokens'>,
    signal?: AbortSignal,
  ): Promise<SummaryPlan> {
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const contextWindow = info.context?.contextWindow
    const completionBudget = resolveSummaryCompletionBudget(
      policy.maxTokens,
      contextWindow,
      info.maxOutputTokens,
    )
    let inputBudget: number | undefined
    if (contextWindow !== undefined) {
      const headroom = resolveHeadroomTokens(policy, contextWindow)
      inputBudget = Math.min(
        contextWindow - headroom - completionBudget,
        providerInputBudget(contextWindow, completionBudget),
      )
      if (inputBudget <= 0) {
        throw new TargetPressureConfigError(
          `${target.provider}/${target.model}`,
          `compaction-basic: ${target.provider}/${target.model} reserves `
          + `${headroom} headroom tokens and `
          + `${completionBudget} completion tokens of its ${contextWindow}-token context window, `
          + 'leaving no summarization input budget; reduce compaction headroomTokens or maxTokens, '
          + 'or configure a larger summarization model contextWindow',
        )
      }
    }
    const attachments = this.ctx.get('attachments') as {
      imageHostPath(ref: Parameters<ImageAttachmentAccessResolver>[0]): string | undefined
    } | undefined
    const fs = this.ctx.get('fs') as {
      processPathFromHostPath(hostPath: string): string | undefined
    } | undefined
    const resolveImageAccess: ImageAttachmentAccessResolver | undefined = attachments === undefined || fs === undefined
      ? undefined
      : (ref) => {
        try {
          return resolveImageAttachmentAccess(
            attachments as Parameters<typeof resolveImageAttachmentAccess>[0],
            hostPath => fs.processPathFromHostPath(hostPath),
            ref,
          )
        } catch (_invalidAttachmentRef) {
          return undefined
        }
      }
    const pricing = this.ctx.llm.imageRequestPricing(target.provider, target.model)
    return {
      target: { provider: target.provider, model: target.model },
      maxTokens: completionBudget,
      ...inputBudget === undefined ? {} : { inputBudget },
      estimateContext: {
        ...pricing === undefined ? {} : { imageRequestPricing: pricing },
        fileRequestText: ref => this.ctx.llm.fileRequestText(ref),
        ...resolveImageAccess === undefined ? {} : { resolveImageAccess },
      },
    }
  }
}

function routeOf(options: Agent['options']): { provider: string; model: string } | undefined {
  return options.provider !== undefined && options.provider.length > 0
    && options.model !== undefined && options.model.length > 0
    ? { provider: options.provider, model: options.model }
    : undefined
}

/**
 * Reserve an explicitly configured output cap for routed pressure budgeting.
 * A catalog output capability is not a request cap: pi-ai chooses that default
 * and clamps it against the actual input, so silently reserving it would make
 * pressure compaction run unnecessarily early.
 * @param explicitCap - output cap stored on the request envelope, when present.
 * @param defaultCap - adapter-configured request default, when present.
 * @param contextWindow - positive combined input and output capacity.
 * @returns completion tokens to reserve for pressure budgeting.
 */
export function resolveReservedCompletionTokens(
  explicitCap: number | undefined,
  defaultCap: number | undefined,
  contextWindow: number,
): number {
  const requested = explicitCap ?? defaultCap
  if (requested === undefined) return 0
  return Math.min(requested, Math.max(0, contextWindow - PI_AI_CONTEXT_SAFETY_TOKENS))
}

/** Fixed prompt margin pi-ai keeps regardless of input size. */
const PI_AI_CONTEXT_SAFETY_TOKENS = 4096

/** Fractional prompt-estimate margin pi-ai keeps while output room stays large. */
const PI_AI_CONTEXT_SAFETY_RATIO = 0.15

/** Minimum output room that keeps the fractional margin in pi-ai's context clamp. */
const PI_AI_MIN_OUTPUT_WITH_RATIO_MARGIN = 32_768

/**
 * Largest estimated input that still leaves the requested completion budget
 * after pi-ai's dynamic prompt margin.
 * @param contextWindow - positive model context window.
 * @param completionBudget - requested completion cap.
 * @returns maximum input estimate pi-ai can accept with that completion cap.
 */
function providerInputBudget(contextWindow: number, completionBudget: number): number {
  if (completionBudget <= PI_AI_MIN_OUTPUT_WITH_RATIO_MARGIN) {
    return contextWindow - PI_AI_CONTEXT_SAFETY_TOKENS - completionBudget
  }
  let low = 0
  let high = Math.max(0, contextWindow - completionBudget)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const margin = Math.max(
      PI_AI_CONTEXT_SAFETY_TOKENS,
      Math.ceil(middle * PI_AI_CONTEXT_SAFETY_RATIO),
    )
    if (contextWindow - middle - margin >= completionBudget) low = middle
    else high = middle - 1
  }
  return low
}

/**
 * Bound a summary completion cap by the model's nominal answer share and its
 * declared output capability, in addition to the configured policy cap.
 * @param policyMaxTokens - configured summary output cap.
 * @param contextWindow - summary model context window, when known.
 * @param modelMaxOutputTokens - summary model output capability, when known.
 * @returns positive output cap sent with the summary request.
 */
export function resolveSummaryCompletionBudget(
  policyMaxTokens: number,
  contextWindow: number | undefined,
  modelMaxOutputTokens: number | undefined,
): number {
  let budget = policyMaxTokens
  if (contextWindow !== undefined) {
    budget = Math.min(budget, Math.max(1, Math.floor(contextWindow * 0.1)))
  }
  if (modelMaxOutputTokens !== undefined) {
    budget = Math.min(budget, modelMaxOutputTokens)
  }
  return Math.max(1, budget)
}

export default BasicCompactionEngine
