/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
  PreStepDecision,
  RequestErrorAction,
} from '@mutantcat/dsh-agent'
import {
  AgentBusyError,
  AgentDisposedError,
  agentEvents,
  assembleContextFor,
} from '@mutantcat/dsh-agent'
import type { GenerateOptions, LlmCallConfig, Message, MessageId, PreparedLlmCall } from '@mutantcat/dsh-llm'
import {
  LlmError,
  createAssistantMessage,
  errorChain,
  markAgentLoopRequest,
} from '@mutantcat/dsh-llm'
import { assertNever, deepFreeze } from '@mutantcat/dsh-util-values'
import type { Scope } from '@mutantcat/dsh-scope'
import { createScope } from '@mutantcat/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, TurnEndReason, UserMessage } from '@mutantcat/dsh-session'
import { canonicalHeader, headerEquals } from '@mutantcat/dsh-session'
import { joinContextSections, renderContextSections, renderPrompt } from '@mutantcat/dsh-system-prompt'
import type { PromptAssembly } from '@mutantcat/dsh-system-prompt'
import type {} from '@mutantcat/dsh-session-projection'
import type { Context } from '@mutantcat/cordis'
import { ReactLoopInbox } from './inbox.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import { SystemPromptProjection } from './runtime-context.ts'
import { executeToolCalls } from './tool-calls.ts'
import { ToolCallRecovery } from './tool-recovery.ts'

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
    abortKeepInbox: boolean
    inboxPreserved: boolean
    cancelStarted: boolean
  }
  | {
    kind: 'running'
    abort: AbortController
    turn: number
    step: number
    wakeRequested: boolean
    paused: boolean
    abortKeepInbox: boolean
    inboxPreserved: boolean
    cancelStarted: boolean
  }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
  }

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Copy the declared fields of the cause used to abort a loop-owned signal.
 * Transports may add properties to the caller's live reason object.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // cancel() is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  /**
   * The in-flight model step's provider wait. Present only while a step awaits
   * its provider, so an interrupt asked for between steps cuts nothing.
   */
  private stepInterrupt: AbortController | null = null
  /**
   * The between-steps park gate while `paused`. Present only while the loop
   * waits between steps, so a pause asked for outside a turn parks nothing.
   * Resume or cancellation resolves it to wake the parked loop.
   */
  private pauseGate: PromiseWithResolvers<void> | null = null
  private readonly systemPrompt: SystemPromptProjection
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()
  /** The first follow-up after cancellation, failure, pause, or truncation leads older queued work. */
  private leftoverQueueLeads = false
  /** The one newly submitted message that must be claimed before older queued work. */
  private leftoverQueueLeadId: MessageId | undefined
  /** A failed driver is publishing its error before its turn settles and the loop converges to idle. */
  private failureUnwinding = false
  /** Disposal permanently closes this driver's wake path. */
  private disposed = false

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.inbox = new ReactLoopInbox(
      this.ctx.sessionProjections,
      session,
      this.dispatch,
      () => this.disposed,
      (replacedId, replacement) => {
        if (this.leftoverQueueLeadId !== replacedId) return
        const pending = this.inbox.nextTurn.some(message => message.id === replacement.id)
          || this.inbox.nextStep.some(message => message.id === replacement.id)
        this.leftoverQueueLeadId = pending ? replacement.id : undefined
      },
    )
    if (this.inbox.hasPending) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const lastEnd = session.snapshotEvents().findLast(event => event.type === 'turn/end')
      const kind = lastEnd?.data.reason.kind
      this.leftoverQueueLeads = kind === 'aborted' || kind === 'error' || kind === 'max-tokens'
    }
    /* v8 ignore next -- the loop registers its own turnBoundary unit, so the key is always present */
    const lastTurn = this.loopCtx.sessionProjections.stateOf(session, 'turnBoundary')?.lastTurn ?? 0
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
    this.systemPrompt = new SystemPromptProjection(session)
  }

  get status(): AgentStatus {
    if (this.phase.kind === 'idle' || this.phase.kind === 'maintenance') return 'idle'
    return this.phase.paused ? 'paused' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.assertNotDisposed()
    if (!this.inbox.acceptsMutations) throw new AgentBusyError(this.id)
    // Waking input cannot join a stopping activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterStop = wakeup && this.phase.kind !== 'idle'
      && (this.phase.abort.signal.aborted || this.failureUnwinding)
    const resolvedTarget = wakingAfterStop ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterStop)
  }

  followup(input: UserMessage): void {
    this.assertNotDisposed()
    // Read the phase before the insertion: a splice observer may reenter
    // cancel(), which clears the queue this decision was taken from.
    const leadsLeftovers = this.leftoverQueueLeads
    if (!leadsLeftovers) {
      this.send(input, 'next-turn', true)
      return
    }
    this.submitLeading(input, 'next-turn')
  }

  /** Claim one newly submitted message before any older queued step or turn. */
  private submitLeading(input: UserMessage, target: InboxTarget): void {
    const wakingAfterStop = this.phase.kind !== 'idle'
      && (this.phase.abort.signal.aborted || this.failureUnwinding)
    // Consume priority before observers can submit another follow-up.
    this.leftoverQueueLeads = false
    this.leftoverQueueLeadId = input.id
    let inserted = false
    try {
      inserted = this.inbox.prepend(wakingAfterStop ? 'next-turn' : target, input)
    } catch (error: unknown) {
      this.restoreQueueLead(input)
      throw error
    }
    if (!inserted) {
      this.restoreQueueLead(input)
      if (this.disposed) throw new AgentDisposedError(this.id)
      throw new AgentBusyError(this.id)
    }
    this.wakeDriver(wakingAfterStop)
  }

  /** Keep the next submission eligible to lead after a rejected priority insert. */
  private restoreQueueLead(input: UserMessage): void {
    // A rejected durable append leaves no queued message. Restore priority
    // unless a reentrant lifecycle operation already replaced this state.
    if (this.leftoverQueueLeadId === input.id) {
      this.leftoverQueueLeadId = undefined
      this.leftoverQueueLeads = true
    }
  }

  steer(input: UserMessage, options: { readonly priority?: boolean } = {}): void {
    if (options.priority === true || this.leftoverQueueLeads) {
      this.assertNotDisposed()
      this.submitLeading(input, 'next-step')
      return
    }
    this.send(input, 'next-step', true)
  }

  steerPending(messageId: MessageId): void {
    this.steerPendingBatch([messageId])
  }

  /** Move a FIFO batch atomically before waking the driver once. */
  steerPendingBatch(messageIds: readonly MessageId[]): void {
    this.assertNotDisposed()
    if (!this.inbox.acceptsMutations) throw new AgentBusyError(this.id)
    if (messageIds.length === 0) return
    const wakingAfterStop = this.phase.kind !== 'idle'
      && (this.phase.abort.signal.aborted || this.failureUnwinding)
    const target = wakingAfterStop ? 'next-turn' : 'next-step'
    if (!this.inbox.moveBatch(messageIds, target)) {
      if (this.disposed) throw new AgentDisposedError(this.id)
      throw new AgentBusyError(this.id)
    }
    this.leftoverQueueLeads = false
    this.leftoverQueueLeadId = wakingAfterStop ? messageIds[0] : undefined
    if (this.phase.kind === 'running' && this.phase.paused) {
      this.phase.paused = false
      const gate = this.pauseGate
      this.pauseGate = null
      gate?.resolve()
      this.dispatch.emit('agent/status', { status: 'running' })
    }
    this.wakeDriver(wakingAfterStop)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    const disposing = cause.kind === 'disposed'
    if (this.disposed && !disposing) return
    const failures: unknown[] = []
    if (disposing) {
      this.disposed = true
    }
    const ownsAbort = this.phase.kind !== 'idle'
      && !this.phase.abort.signal.aborted && !this.phase.cancelStarted
    if (this.phase.kind !== 'idle') {
      const keepInbox = options.keepInbox === true
      if (ownsAbort) {
        this.phase.cancelStarted = true
        this.phase.abortKeepInbox = keepInbox
        this.phase.inboxPreserved = keepInbox
        // A wake latched behind maintenance or an earlier stopping activity
        // belongs to the activity being cancelled. Preserved inbox work stays
        // queued, but it must not start a replacement turn on its own.
        this.phase.wakeRequested = false
      } else {
        // Later cancellations may revoke preservation, never restore input
        // that an earlier cancellation in this abort generation cleared.
        this.phase.inboxPreserved = this.phase.inboxPreserved && keepInbox
      }
    }
    try {
      if (disposing) {
        try {
          this.inbox.dispose()
        } catch (error: unknown) {
          failures.push(error)
        }
      }
      if (disposing || !options.keepInbox) {
        this.leftoverQueueLeads = false
        this.leftoverQueueLeadId = undefined
        if (!disposing) {
          try {
            this.inbox.clear()
          } catch (error: unknown) {
            failures.push(error)
          }
        }
        if (this.phase.kind !== 'idle') this.phase.wakeRequested = false
      } else if (ownsAbort) {
        this.leftoverQueueLeads = this.inbox.hasPending
      }
    } finally {
      if (this.phase.kind !== 'idle' && ownsAbort) {
        // Wake a parked loop so it observes the abort; a paused turn ends aborted.
        const gate = this.pauseGate
        this.pauseGate = null
        gate?.resolve()
        this.phase.abort.abort(cause)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, `agent "${this.id}" cancellation cleanup failed`)
  }

  interruptModelStep(): boolean {
    const step = this.stepInterrupt
    if (step === null || step.signal.aborted) return false
    step.abort()
    return true
  }

  /**
   * Park the running turn between steps. The in-flight model step is cut so
   * the park takes effect now (a step running tools parks at its next
   * boundary); the turn stays open and its delivered prefix settles as an
   * interrupted assistant message. {@link resume} continues the turn: the next
   * step reassembles its request from the log up to the pause point. No-op
   * outside a running turn or when already paused.
   */
  pause(): void {
    if (this.phase.kind !== 'running' || this.phase.paused) return
    this.leftoverQueueLeads = true
    // The gate is installed before the flag so a loop reaching the park always
    // finds a gate to await.
    this.pauseGate = Promise.withResolvers<void>()
    this.phase.paused = true
    this.interruptModelStep()
    this.dispatch.emit('agent/status', { status: 'paused' })
  }

  /**
   * Continue a parked turn from the pause point. The loop resumes between
   * steps and reassembles its next request from the log; queued input sent
   * while parked is claimed by that step. No-op outside a paused turn.
   */
  resume(): void {
    if (this.phase.kind !== 'running' || !this.phase.paused) return
    if (!this.phase.abort.signal.aborted) this.leftoverQueueLeads = false
    this.phase.paused = false
    const gate = this.pauseGate
    this.pauseGate = null
    gate?.resolve()
    this.dispatch.emit('agent/status', { status: 'running' })
  }

  /** Consume already-pending input without creating another inbox message. */
  wake(): void {
    if (this.disposed || !this.inbox.hasPending) return
    if (this.phase.kind !== 'idle') {
      this.phase.wakeRequested = true
      return
    }
    this.wakeDriver()
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertNotDisposed()
    if (this.phase.kind !== 'idle') throw new AgentBusyError(this.id)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
      abortKeepInbox: false,
      inboxPreserved: false,
      cancelStarted: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /** Reject new work before it can mutate a disposed Agent's inbox or lifecycle. */
  private assertNotDisposed(): void {
    if (this.disposed) throw new AgentDisposedError(this.id)
  }

  /**
   * Start one driver, or latch its wake behind maintenance or a stopping
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterStop - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterStop = false): void {
    if (this.disposed) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and stopping drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterStop)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.leftoverQueueLeads = false
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
      paused: false,
      abortKeepInbox: false,
      inboxPreserved: false,
      cancelStarted: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    this.failureUnwinding = true
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    if (this.phase.kind === 'running') this.leftoverQueueLeads = true
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      this.failureUnwinding = false
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const phase = this.phase
    const signal = phase.abort.signal
    let claimed: UserMessage[]
    let claimedTurn: UserMessage | undefined
    if (this.leftoverQueueLeadId === undefined) {
      claimedTurn = target === 'next-turn' ? this.inbox.nextTurn[0] : undefined
      claimed = this.inbox.claim(target, position.turn)
    } else {
      const leadId = this.leftoverQueueLeadId
      claimedTurn = this.inbox.nextTurn.find(message => message.id === leadId)
      claimed = this.inbox.claim(target, position.turn, leadId)
      this.leftoverQueueLeadId = undefined
      if (claimed.length === 0) {
        claimedTurn = target === 'next-turn' ? this.inbox.nextTurn[0] : undefined
        claimed = this.inbox.claim(target, position.turn)
      }
    }
    const restoreClaimed = (): void => {
      const canRestore = (): boolean => phase.abortKeepInbox && phase.inboxPreserved
      if (!canRestore()) return
      const retained = claimed.filter(message => message.id !== claimedTurn?.id)
      for (const message of retained.toReversed()) {
        if (!canRestore()) return
        if (this.inbox.nextTurn.some(candidate => candidate.id === message.id)) {
          this.inbox.remove(message.id)
        }
        if (!canRestore()) return
        if (!this.inbox.nextStep.some(candidate => candidate.id === message.id)) {
          this.inbox.prepend('next-step', message)
        }
      }
    }
    let assembly: PromptAssembly
    let decision: PreStepDecision
    try {
      assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal))
      signal.throwIfAborted()
      const sections = renderContextSections(assembly)
      const context = this.runtimeContext.project(joinContextSections(sections), sections)
      decision = await this.dispatch.waterfall(
        'agent/pre-step', {
          messages: claimed,
          ...position,
          signal,
          get inboxPreserved(): boolean {
            return phase.abortKeepInbox && phase.inboxPreserved
          },
        },
        (): Promise<PreStepDecision> => Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: context === undefined ? claimed : [...claimed, context],
        }),
      )
    } catch (error: unknown) {
      try {
        this.loopCtx.agents.finalizeStepDecision({
          agent: this,
          messages: claimed,
          decision: { kind: 'reject' },
          ...position,
          signal,
          get inboxPreserved(): boolean {
            return phase.abortKeepInbox && phase.inboxPreserved
          },
          failure: { error },
        })
      } catch (finalizerError: unknown) {
        this.loopCtx.logger.warn(`agent "${this.id}": step finalizer failed after pre-step error: ${String(finalizerError)}`)
      }
      try {
        restoreClaimed()
      } catch (restoreError: unknown) {
        this.loopCtx.logger.warn(`agent "${this.id}": could not restore claimed input after pre-step error: ${String(restoreError)}`)
      }
      throw error
    }
    try {
      decision = this.loopCtx.agents.finalizeStepDecision({
        agent: this,
        messages: claimed,
        decision,
        ...position,
        signal,
        get inboxPreserved(): boolean {
          return phase.abortKeepInbox && phase.inboxPreserved
        },
      })
    } catch (error: unknown) {
      try {
        restoreClaimed()
      } catch (restoreError: unknown) {
        this.loopCtx.logger.warn(`agent "${this.id}": could not restore claimed input after finalizer error: ${String(restoreError)}`)
      }
      throw error
    }
    restoreClaimed()
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    return { ...decision, assembly }
  }

  /** Whether the assembled tool schemas differ from the logged request header's. */
  private toolsChanged(tools: PromptAssembly['tools']): boolean {
    const baseline = this.session.requestHeader()
    if (baseline === undefined) return false
    return !headerEquals(baseline, canonicalHeader({ ...baseline, tools: [...tools] }))
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        // Park between steps while paused; resume or cancellation resolves the
        // gate. The next step reassembles its request from the log, so the turn
        // continues from the pause point without re-sending its input.
        while (phase.paused && !signal.aborted) {
          await (this.pauseGate?.promise ?? Promise.resolve())
        }
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' }
          return false
        }
        if (turnEnds && decision.messages.length === 0) break
        // A removed waking message or an enter decision rewritten to empty
        // still owns the initial turn boundary, but it spends no model call.
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: 'completed' }
          return false
        }
        signal.throwIfAborted()
        this.session.append('step/start', { turn, step })
        phase.step = step
        const toolRecovery = new ToolCallRecovery()
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) toolRecovery.observe(event)
        })
        try {
          // max-tokens is sticky: once any step hits the ceiling, later steps
          // that complete normally must not downgrade the turn outcome.
          const stepEnd = await this.step(decision)
          // max-tokens stays sticky: a later completed step must not
          // downgrade the turn outcome.
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
        } catch (error: unknown) {
          try {
            for (const event of toolRecovery.results()) {
              this.session.append('tool/result', event.data, {
                surfaceOp: 'append',
                ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
              })
            }
          } catch (recoveryError: unknown) {
            throw new AggregateError([error, recoveryError], 'Step failed and its pending tool results could not be recorded', { cause: error })
          }
          throw error
        } finally {
          stopRecovery()
          this.session.append('step/end', { turn, step })
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      // Every failure is structured: an `LlmError` keeps its facts, anything
      // else flattens to `errorChain` text under the `UNKNOWN` code.
      turnEnds = {
        kind: 'error',
        error: error instanceof LlmError
          ? error.failure
          : { message: errorChain(error), code: 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    if (turnEnds.kind === 'max-tokens') {
      this.leftoverQueueLeads = true
      return false
    }
    phase.abort = new AbortController()
    phase.cancelStarted = false
    phase.abortKeepInbox = false
    phase.inboxPreserved = false
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly } = decision
    const renderedPrompt = renderPrompt(assembly)
    let firstAttempt = true
    while (true) {
      const { config, preparedCall } = await this.prepareRequest(turn, step, signal)
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      const commits = this.systemPrompt.project(renderedPrompt, {
        inHistory: preparedCall?.systemPromptUpdate === 'in-history',
        startsSeries: startsRequestSeries
          || this.requestSurfaceGeneration !== this.session.surface.contentGeneration
          || this.toolsChanged(assembly.tools),
      })
      for (const { message, intent } of commits) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      if (firstAttempt) {
        for (const message of decision.messages) {
          this.session.append('user/message', message, { surfaceOp: 'append' })
        }
      }
      firstAttempt = false
      // Cutting this wait short keeps the turn: the delivered prefix settles as
      // an interrupted assistant message and the loop admits the next step,
      // which assembles its request from the selection installed meanwhile. The
      // step interrupt reaches the provider by joining it into the request
      // signal, so a provider still waiting on its first chunk is cut too.
      const interrupt = new AbortController()
      const request = this.buildRequest(
        config, preparedCall, assembly.tools, startsRequestSeries, AbortSignal.any([signal, interrupt.signal]),
      )
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      let started = false
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        this.stepInterrupt = interrupt
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          interrupt.signal.throwIfAborted()
          live.push(chunk)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted || interrupt.signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: request.provider,
                    model: request.model,
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        // A step interrupt is not a turn cancellation: the turn continues to
        // its next step, which is what makes a mid-turn model switch apply now.
        if (interrupt.signal.aborted && !signal.aborted) return null
        throw error
      } finally {
        if (this.stepInterrupt === interrupt) this.stepInterrupt = null
      }
      try {
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          const action = await this.dispatch.waterfall(
            'agent/request-error', {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          signal.throwIfAborted()
          if (action?.kind !== 'retry') {
            throw new LlmError(finish.failure.message, finish.failure.code, finish.failure)
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        live.settle(
          'assistant/message',
          () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...live.usage === undefined ? {} : { usage: live.usage },
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq,
        )
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        const { concluded } = await executeToolCalls(
          this.loopCtx, turn, step, toolCalls, signal,
          (context) => {
            if (this.disposed) this.inbox.acceptResultContext(context)
            else this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          },
        )
        return concluded ? { kind: 'completed' } : null
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  /** Resolve request config and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    signal: AbortSignal,
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }> {
    const { session } = this

    // A loop instance starts from its declared route, restoring only an explicit
    // effort owned by that exact model. Later steps re-resolve marked defaults.
    const persistedHeader = session.requestHeader()
    const persistedConfig = persistedHeader?.config
    const route = { provider: this.options.provider ?? '', model: this.options.model ?? '' }
    const persistedReasoningEffort = persistedConfig?.provider === route.provider
      && persistedConfig.model === route.model
      && persistedHeader?.adapterDefaults?.reasoningEffort !== true
      ? persistedConfig.reasoningEffort
      : undefined
    const reasoningEffort = this.options.reasoningEffort ?? persistedReasoningEffort
    const maxTokens = this.options.maxTokens
    const seedConfig = deepFreeze(structuredClone(
      this.requestHeaderLogged
        // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
        ? requestProposal(persistedHeader!)
        : {
          ...route,
          ...reasoningEffort === undefined ? {} : { reasoningEffort },
          ...maxTokens === undefined ? {} : { maxTokens },
        },
    ))
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (!proposedConfig.provider || !proposedConfig.model) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`)
    }
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      config = proposedConfig
    }
    signal.throwIfAborted()
    return { config, ...preparedCall === undefined ? {} : { preparedCall } }
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    if (!this.requestHeaderLogged) {
      this.session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' })
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      })
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    const boundaryMessages = session.deriveMessages()
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      messages: boundaryMessages,
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
