/**
 * Public agent types and live-runtime events. Durable transcript facts and
 * turn/step boundaries remain `@mutantcat/dsh-session` events.
 *
 * @module @mutantcat/dsh-agent
 */

import type { Context } from '@mutantcat/cordis'
import type { Scoped } from '@mutantcat/dsh-scope'
import type {
  LlmAttemptId, LlmCallConfig, LlmFailure, MessageId, ReasoningEffortId, ResolvedRetryPolicy, StreamChunk,
} from '@mutantcat/dsh-llm'
import type { AgentCancelCause, Session, SessionId, SessionSeq, UserMessage } from '@mutantcat/dsh-session'
export type { AgentCancelCause } from '@mutantcat/dsh-session'
import type { Agent, InboxTarget } from './types.ts'
export type { Agent } from './types.ts'
import type {} from '@mutantcat/dsh-system-prompt'
declare module '@mutantcat/dsh-system-prompt' {
  interface AssembleContext {
    /** Agent for this assembly; absent on diagnostics. When present, `scope` must identify the same agent. */
    agent?: Agent
  }
}

/** Merge-extensible agent creation options. Persona belongs to system-prompt sections. */
export interface AgentOptions {
  /** Provider route (must have a registered adapter at call time). */
  provider?: string
  /** Model id interpreted by the selected provider adapter. */
  model?: string
  /** Adapter-owned reasoning effort for the selected provider/model route. */
  reasoningEffort?: ReasoningEffortId
  /** Maximum output tokens for each conversation-model request. */
  maxTokens?: number
}

/** Options for {@link Agent.cancel}. */
export interface CancelOptions {
  /**
   * Preserve queued and steering inbox items instead of discarding them. The
   * active turn is still aborted, but un-started and pending work survives for a
   * later turn and no canceled inbox splice is logged.
   */
  keepInbox?: boolean | undefined
}

/** Agent-owned access to pending work; concrete storage belongs to the driver. */
export interface Inbox {
  /** Prompts awaiting individual turns. */
  readonly nextTurn: readonly UserMessage[]
  /** Input awaiting the next step boundary. */
  readonly nextStep: readonly UserMessage[]
  /** Whether either pending-message list contains work. */
  readonly hasPending: boolean

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   */
  prepend(target: InboxTarget, message: UserMessage): void

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: MessageId, newMessage: UserMessage): boolean

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: MessageId): boolean

  /**
   * Atomically move one pending message into another list at a bounded index.
   * The required durable event keeps the same identity and never reports it discarded.
   * @param messageId - identity of the pending message to move.
   * @param target - destination pending list, different from the current list.
   * @param start - insertion index in the destination list.
   * @returns whether the message moved; false when it was no longer pending.
   */
  moveTo(messageId: MessageId, target: InboxTarget, start: number): boolean

  /**
   * Atomically move a FIFO batch into another list in one durable event.
   * @param messageIds - source identities in FIFO order.
   * @param target - destination list, different from the source list.
   * @returns whether the complete batch moved.
   * @throws when the batch contains duplicate, missing, or already-target identities.
   */
  moveBatch(messageIds: readonly MessageId[], target: InboxTarget): boolean

  /**
   * Move one pending message one position earlier in its own list, so it is
   * claimed before the message that preceded it. A message already first in
   * its list is left where it is.
   * @param messageId - identity of the pending message to raise.
   * @returns whether the message moved.
   */
  raise(messageId: MessageId): boolean

  /**
   * Apply standard splice semantics and durably record the normalized result.
   * @param target - pending list to mutate.
   * @param start - splice position.
   * @param deleteCount - maximum number of messages to remove.
   * @param inserted - messages to insert at the resolved position.
   * @returns messages removed by the splice.
   */
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[]
}

/**
 * An agent's lifecycle state, emitted on every transition as `agent/status`:
 * `idle` means no driver is active; `running` begins when waking input starts
 * cancellable pre-step processing and lasts while the driver drains,
 * closes, or checkpoints turns. `paused` is a parked `running` turn between
 * steps: the turn stays open and its prefix is settled, and `resume` continues
 * it from the pause point. Disposal removes the agent from its registry;
 * it is not a fourth observable status.
 */
export type AgentStatus = 'idle' | 'running' | 'paused'

/** Rejection raised when work is submitted after an Agent has begun disposal. */
export class AgentDisposedError extends Error {
  override readonly name = 'AgentDisposedError'

  /**
   * @param agentId - exact Agent lifecycle that rejected the work.
   */
  constructor(readonly agentId: SessionId) {
    super(`agent "${agentId}" is disposed`)
  }
}

/** Rejection raised when active work or inbox clearing prevents a synchronous Agent operation. */
export class AgentBusyError extends Error {
  override readonly name = 'AgentBusyError'

  /**
   * @param agentId - exact Agent lifecycle that owns active work or is clearing its inbox.
   */
  constructor(readonly agentId: SessionId) {
    super(`agent "${agentId}" already has active work or is clearing its inbox`)
  }
}

/** Whether and with which messages the loop enters a proposed step. */
export type PreStepDecision =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    /** Start a distinct model-message series before this step's admitted messages. */
    startsRequestSeries?: true
  }

/** Final step-admission facts presented after every `agent/pre-step` listener has returned. */
export interface StepDecisionFinalization {
  /** Agent whose proposed step is being finalized. */
  readonly agent: Agent
  /** Messages claimed from the inbox before the pre-step waterfall ran. */
  readonly messages: readonly UserMessage[]
  /** Decision returned by the outermost pre-step listener, or a rejection after failure. */
  readonly decision: PreStepDecision
  /** Turn that will own the proposed step. */
  readonly turn: number
  /** Step proposed by the loop. */
  readonly step: number
  /** Current turn cancellation signal. */
  readonly signal: AbortSignal
  /** Whether the winning cancellation preserved the inbox and no later cancellation cleared it. */
  readonly inboxPreserved: boolean
  /** Assembly or waterfall failure that caused finalization to run with a rejected decision. */
  readonly failure?: { readonly error: unknown }
}

/**
 * Validate the final pre-step decision after all waterfall listeners have run.
 * @param payload - final claimed input, decision, cancellation, and optional failure facts.
 * @returns `false` to reject the step, or `true`/`undefined` to preserve the current decision.
 */
export type StepDecisionFinalizer = (payload: StepDecisionFinalization) => boolean | void

/** Action returned by a listener that owns model-request recovery. */
export type RequestErrorAction = { kind: 'retry' } | undefined

/** Why a session lifecycle began; seeded creates are `startup`, while persisted loads are `resume`. */
export type SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact'

/** One process-local live assistant streaming publication. */
export type AssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    /** Monotone within one attached Agent lifecycle; replacement restarts at 1. */
    readonly revision: number
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Dense zero-based position within the attempt. */
    readonly index: number
    /** Safe-integer timestamp reused by the durable embedded stream. */
    readonly time: number
    readonly chunk: StreamChunk
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames emitted by this attempt. */
    readonly index: number
    /** Durable settlement committed before this notification, or live abandonment without one. */
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: SessionSeq
      }
      | { readonly kind: 'abandoned' }
  }

declare module './types.ts' {
  interface Agent {
    /** The provider route and model this agent's requests use. */
    readonly options: AgentOptions
    /** The live session this agent drives; its log is the durable source of truth. */
    readonly session: Session
    /** Agent-owned access to durable pending work. */
    readonly inbox: Inbox
    /** The current lifecycle state, mirrored on every `agent/status` transition. */
    readonly status: AgentStatus
    /** Agent-scoped context; its contributions are agent-local, unwind on disposal, and reject registration afterward. */
    readonly ctx: Context

    /**
     * Clear queued and steering work — unless `keepInbox` — and abort the active
     * turn or between-turn task. The first cause wins for that activity. With no
     * active activity, cancellation is a no-op and does not arm later work.
     * @param cause - the stable caller intent carried by the active operation signal.
     * @param options - cancellation options; `keepInbox` preserves pending work.
     */
    cancel(cause: AgentCancelCause, options?: CancelOptions): void

    /**
     * Cut the in-flight model step short without ending its turn. The delivered
     * prefix is settled as an interrupted assistant message and the loop admits
     * the next step, whose request assembles from whatever selection is
     * installed by then — one way a mid-turn model switch applies immediately.
     * @returns true when a model step was waiting on its provider; false when
     * none is in flight (idle, maintenance, or a step running tools).
     */
    interruptModelStep(): boolean

    /**
     * Park the running turn between steps. The in-flight model step is cut so
     * the park takes effect now (a step running tools parks at its next
     * boundary); the turn stays open and its delivered prefix settles as an
     * interrupted assistant message. {@link resume} continues the turn: the
     * next step reassembles its request from the log up to the pause point.
     * No-op outside a running turn or when already paused.
     */
    pause(): void

    /**
     * Continue a parked turn from the pause point. The loop resumes between
     * steps and reassembles its next request from the log; queued input sent
     * while parked is claimed by that step. The first follow-up submitted
     * while parked leads older queued turns; later follow-ups append. No-op
     * outside a paused turn.
     */
    resume(): void

    /**
     * Wake the driver to consume existing pending input without adding a
     * message. An idle agent starts only when its inbox is non-empty; a running
     * or maintenance agent latches the wake until its current activity settles.
     * Disposed agents ignore the wake.
     */
    wake(): void

    /**
     * Resolve after the current whole-agent activity reaches quiescence. This
     * follows replacement work started before the observed driver retires,
     * but does not identify the settlement of any particular message.
     * @returns fulfillment after no active driver or maintenance task remains.
     */
    whenIdle(): Promise<void>

    /**
     * Run one non-turn maintenance task from the true idle phase. The task starts
     * synchronously after claiming that phase; later waking input remains in the
     * inbox until the task settles, while public status stays `idle`.
     * `whenIdle()` follows both the task and any waking work released behind it.
     * @param task - operation whose fulfillment or rejection is preserved, with a signal aborted by {@link cancel}.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} when turn-driving or another maintenance task already owns the agent.
     * @returns the task promise.
     */
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>

    /**
     * Route identified input to an inbox boundary and optionally wake the driver.
     * This low-level operation preserves FIFO order within each target. Waking
     * input submitted while cancellation or failure is unwinding is routed to
     * the next turn and runs when the activity converges to idle; a `disposed`
     * cancel leaves it parked. A wake submitted while already idle always opens
     * its turn boundary, even when its message is cleared before the driver
     * claims ([cancel-convergence wake latch](../../../../.agents/notes/implemented/bug-fix/2026-08-07-cancel-convergence-wake-latch.md)).
     * @param message - identified content and the source that supplied it.
     * @param target - the preferred next-turn or next-step inbox boundary.
     * @param wakeup - whether delivery may wake the driver.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} while the inbox is being cleared.
     */
    send(message: UserMessage, target: InboxTarget, wakeup: boolean): void

    /**
     * Queue an ordinary follow-up turn and wake the driver. The first follow-up
     * after cancellation, failure, or pause is claimed before older queued step
     * or turn input, even before an aborted driver reaches idle. Later follow-ups
     * append; preserved messages keep their relative order.
     * @param message - identified prompt content and the source that supplied it.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} while the inbox is being cleared.
     */
    followup(message: UserMessage): void

    /**
     * Submit steering for the nearest step. An idle driver starts a turn;
     * a running driver consumes it at its next step boundary.
     * The first steering submitted after cancellation, failure, or pause has the
     * same priority over older queued input as the first follow-up.
     * A rejected step leaves steering parked in the inbox until the next
     * wake; cancellation or disposal may discard pending steering.
     * @param message - identified steering content and the source that supplied it.
     * @param options - force this message ahead of all older queued work for one submission.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} while the inbox is being cleared.
     */
    steer(message: UserMessage, options?: { readonly priority?: boolean }): void

    /**
     * Move one already queued turn into leading next-step steering without an
     * intermediate discarded state. Rejection leaves the original turn pending.
     * The first steering after cancellation, failure, or pause keeps its usual
     * priority over older queued input.
     * @param messageId - identity of a message pending in `next-turn`.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} while the inbox is being cleared.
     */
    steerPending(messageId: MessageId): void

    /**
     * Atomically move queued turns into leading steering in FIFO order, then
     * wake the driver once after the complete batch is durable. A paused
     * current turn resumes so its next step claims the moved input.
     * @param messageIds - queued turn identities in FIFO order.
     */
    steerPendingBatch(messageIds: readonly MessageId[]): void

    /**
     * Queue model-facing context for the next pre-step without waking the
     * driver. A running driver claims it at the nearest later step boundary;
     * idle drivers leave it pending until follow-up or steering
     * wakes them. It may miss a request whose pre-step already claimed its
     * batch. Cancellation or disposal may discard pending context.
     * @param message - identified injected context and the source that supplied it.
     * @throws synchronously with {@link AgentDisposedError} after disposal begins,
     *   or {@link AgentBusyError} while the inbox is being cleared.
     */
    inject(message: UserMessage): void
  }
}

declare module '@mutantcat/cordis' {
  interface Events {
    // ---- lifecycle ----
    /**
     * An entered agent is ready for per-agent initialization after factory setup.
     * Listeners run in order and are awaited before creation resolves. AgentLoop
     * holds queued input until all listeners finish. A throw or rejection fails
     * creation and skips later listeners. Disposal retains the scope and session
     * until dispatch settles; listeners must not await agent.whenIdle() or their
     * own owner's disposal.
     * @param payload.agent - the newly registered agent with its live session and completed setup.
     * @param payload.source - fresh creation, resume, clear, or compaction source.
     * @param payload.signal - factory initialization cancellation signal, when provided.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode serial
     */
    'agent/created'(this: Scoped<Agent>, payload: { agent: Agent; source: SessionStartSource; signal?: AbortSignal }): undefined | Promise<undefined>
    /**
     * An agent left the registry; AgentLoop emits this after driver quiescence
     * and scoped-registration unwind, but before session detachment. Custom
     * registry users own their driver-ordering contract.
     * @param payload.agent - the exact agent removed from the registry.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/disposed'(this: Scoped<Agent>, payload: { agent: Agent }): void
    /**
     * Agent status changed (`idle` ⇄ `running`). A waking delivery enters
     * `running` synchronously after reserving cancellation; `idle` means no
     * driver remains scheduled or active.
     * @param payload.agent - the agent whose status flipped.
     * @param payload.status - the status just entered (the transition's destination).
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/status'(this: Scoped<Agent>, payload: { agent: Agent; status: AgentStatus }): void
    /**
     * One message entered the live inbox.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the inserted message.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/inserted'(this: Scoped<Agent>, payload: { agent: Agent; message: UserMessage }): void
    /**
     * One message left the inbox inside its open turn. If the proposed step
     * is rejected, the claimed message ends here: it is neither discarded nor
     * re-emitted as a user/message, and the turn closes without a step.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the claimed message.
     * @param payload.turn - the owning turn.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/claimed'(this: Scoped<Agent>, payload: { agent: Agent; message: UserMessage; turn: number }): void
    /**
     * One message was discarded from the live inbox.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the discarded message.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/discarded'(this: Scoped<Agent>, payload: { agent: Agent; message: UserMessage }): void
    // ---- the machine's extension points ----
    /**
     * Reject a proposed step or replace the messages that enter it. Calling
     * `next()` preserves the current messages.
     * @param payload.agent - the agent proposing the step.
     * @param payload.messages - messages removed from the inbox for this step.
     * @param payload.turn - the turn that will own the step.
     * @param payload.step - the step proposed by the loop.
     * @param payload.signal - the current turn's cancellation signal.
     * @param payload.inboxPreserved - whether the winning cancellation preserved the inbox and no later cancellation cleared it.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode waterfall
     */
    'agent/pre-step'(this: Scoped<Agent>, payload: { agent: Agent; messages: UserMessage[]; turn: number; step: number; signal: AbortSignal; readonly inboxPreserved: boolean }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision>
    /**
     * Replace the frozen call configuration. `await next()` yields the config
     * the machine would use (agent options on the first request, the logged
     * header afterwards); return a replacement to switch. On step admission,
     * this runs after assembly and `step/start`, before the system prompt and
     * accepted user batch are committed. Cancellation here or during subsequent
     * `prepareCall()` resolution commits neither. The prepared call capability
     * governs prompt admission. Model-visible content must use logged channels;
     * this waterfall cannot mutate messages.
     * @param payload.agent - the agent making the model call.
     * @param payload.turn - the open turn number.
     * @param payload.step - the step whose request this is.
     * @param payload.signal - the current turn's explicit abort signal.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode waterfall
    */
    'agent/request'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; step: number; signal: AbortSignal }, next: () => Promise<LlmCallConfig>): Promise<LlmCallConfig>
    /**
     * Handle one failed model-request attempt before the loop retries or closes
     * its step. A listener returns `{ kind: 'retry' }` without calling `next()`
     * when it owns recovery, or calls `next()` to delegate. The default
     * `undefined` leaves the failure terminal.
     * @param payload.agent - the agent whose request failed.
     * @param payload.turn - the turn containing the failed request.
     * @param payload.step - the step containing the failed request attempt.
     * @param payload.provider - the provider selected for the failed request.
     * @param payload.failure - serializable facts normalized at the final adapter boundary.
     * @param payload.retryPolicy - the policy of the adapter registration that served the failed request.
     * @param payload.signal - the turn abort signal.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode waterfall
     */
    'agent/request-error'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; step: number; provider: string; failure: LlmFailure; retryPolicy: ResolvedRetryPolicy | undefined; signal: AbortSignal }, next: () => Promise<RequestErrorAction>): Promise<RequestErrorAction>
    /**
     * Process-local assistant-stream publication. Chunk frames are transient;
     * the loop appends one final v2 `assistant/message` or `assistant/attempt`
     * with the same stream before a committed end frame.
     * @param payload.agent - the agent whose attempt produced the frame.
     * @param payload.frame - one ordered start, chunk, or end publication.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/assistant-stream'(this: Scoped<Agent>, payload: { agent: Agent; frame: AssistantStreamFrame }): void
    /**
     * The turn is about to close: the model owes no response (no live tool
     * calls, no fresh steering). Awaited before the boundary commits — a
     * listener that objects steers (`agent.steer(...)`) and the machine
     * re-reads its inbox: fresh steering runs another step, none closes the
     * turn. Data decides, so listener order cannot change the outcome. The
     * inverse control (stop a tool loop early) is data too: a tool result
     * carrying `concludesTurn` ends the turn at its step. The conclusion
     * never short-circuits already-submitted next-step work: same-step
     * `additionalContexts` or racing steering still runs, and the turn
     * closes only when that inbox drains.
     * @param payload.agent - the agent whose turn is at its stop boundary.
     * @param payload.turn - the turn about to close.
     * @param payload.signal - the current turn's explicit abort signal.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode serial
     */
    'agent/turn-stopping'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; signal: AbortSignal }): Promise<void> | void
    // ---- error notifications (emit) ----
    /**
     * A step or turn errored. The machine reports a failure here even when
     * the error has no in-turn position for a durable record.
     * @param payload.agent - the agent whose turn errored.
     * @param payload.turn - the turn in which the failure surfaced.
     * @param payload.step - the step at which the failure surfaced.
     * @param payload.error - the failure, verbatim.
     * Scope-filtered dispatch (`@mutantcat/dsh-scope`): agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/error'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; step: number; error: unknown }): void
  }
}
