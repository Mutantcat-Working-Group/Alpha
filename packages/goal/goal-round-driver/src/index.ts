/**
 * Same-session goal-round driver over public agent, session, and goal services.
 * @module @mutantcat/dsh-goal-round-driver
 */

import { isDeepStrictEqual } from 'node:util'
import { FiberState } from '@mutantcat/cordis'
import type { Context } from '@mutantcat/cordis'
import {
  AgentBusyError,
  AgentDisposedError,
  type Agent,
  type PreStepDecision,
  type StepDecisionFinalization,
} from '@mutantcat/dsh-agent'
import type { GoalMessageSource, GoalRef, GoalView } from '@mutantcat/dsh-goal'
import { createUserMessage } from '@mutantcat/dsh-llm'
import type { ContentBlock, MessageId, MessageSource } from '@mutantcat/dsh-llm'
import type { Session, SessionEvent, UserMessage } from '@mutantcat/dsh-session'
import { renderGoalRoundPrompt } from './prompt.ts'

export { renderGoalRoundPrompt } from './prompt.ts'

export const name = 'goal-round-driver'
export const inject = ['agents', 'goals', 'sessions']

/** Identity reserved before a goal continuation enters the agent inbox. */
interface RoundIdentity {
  readonly goalId: GoalRef['id']
  readonly revision: number
  readonly round: number
}

/** One queued, claimed, or admitted goal message retained until whole-agent quiescence. */
interface RoundAttempt extends RoundIdentity {
  readonly messageId: MessageId
  readonly content: ContentBlock[]
  phase: 'queued' | 'claimed' | 'admitted'
  turn?: number
  cancelled: boolean
  stale: boolean
}

/** Serialized process-local scheduling state for one exact Agent lifecycle. */
interface DriverState {
  readonly agent: Agent
  readonly stopped: PromiseWithResolvers<void>
  attempt: RoundAttempt | undefined
  needsCheckpoint: boolean
  requested: boolean
  run: Promise<void> | undefined
  stopping: boolean
}

/** Whether a source identifies an automatic, positive-numbered goal round. */
function isGoalRoundSource(source: MessageSource): source is GoalMessageSource {
  return source.kind === 'goal' && source.round > 0
}

/** Compare a source to one reserved identity. */
function sameRound(source: GoalMessageSource, round: RoundIdentity): boolean {
  return source.goalId === round.goalId
    && source.revision === round.revision
    && source.round === round.round
}

/** Compare a goal round's content and source to the driver's reservation. */
function sameRoundContent(content: readonly ContentBlock[], source: MessageSource, attempt: RoundAttempt): boolean {
  return isGoalRoundSource(source) && sameRound(source, attempt) && isDeepStrictEqual(content, attempt.content)
}

/** Compare the exact queued identity to the driver's reservation. */
function sameQueued(
  messageId: MessageId,
  content: readonly ContentBlock[],
  source: MessageSource,
  attempt: RoundAttempt,
): boolean {
  return messageId === attempt.messageId && sameRoundContent(content, source, attempt)
}

/** Exact current ref for a view. */
function goalRef(goal: GoalView): GoalRef {
  return { id: goal.id, revision: goal.revision }
}

/** Human-readable unexpected values for logs. */
function renderThrown(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/** Install automatic same-session continuation and its race fences. */
export function apply(ctx: Context): void {
  const states = new Map<Agent, DriverState>()

  /** Create state for an exact currently live agent. */
  function stateFor(agent: Agent): DriverState {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    const state: DriverState = {
      agent,
      stopped: Promise.withResolvers<void>(),
      attempt: undefined,
      needsCheckpoint: false,
      requested: false,
      run: undefined,
      stopping: false,
    }
    states.set(agent, state)
    return state
  }

  /** Read state only for the exact live Agent lifecycle. */
  function liveStateFor(agent: Agent): DriverState | undefined {
    return ctx.agents.get(agent.id) === agent ? stateFor(agent) : undefined
  }

  /** Read only when the exact Agent remains live. */
  function currentGoal(state: DriverState): GoalView | undefined {
    if (ctx.agents.get(state.agent.id) !== state.agent) return undefined
    return ctx.goals.get(state.agent)
  }

  /** Whether a goal may receive automatic rounds. */
  function drivable(goal: GoalView | undefined): goal is GoalView {
    return goal !== undefined && goal.phase === 'active' && goal.activation === 'armed'
  }

  /** Whether this exact lifecycle can schedule without already running work. */
  function canDrive(state: DriverState): boolean {
    return ctx.fiber.state === FiberState.ACTIVE
      && !state.stopping
      && ctx.agents.get(state.agent.id) === state.agent
      && state.agent.status === 'idle'
  }

  /** Whether this exact lifecycle is idle and able to schedule. */
  function readyToDrive(state: DriverState): boolean {
    return canDrive(state) && !state.agent.inbox.hasPending
  }

  /** Recheck every condition that an awaited checkpoint may have changed. */
  function readyAfterCheckpoint(state: DriverState): boolean {
    return readyToDrive(state) && !state.needsCheckpoint
  }

  /** Remove automatic authority while preserving the durable phase. */
  function disarm(state: DriverState): void {
    try {
      const goal = currentGoal(state)
      if (goal?.activation === 'armed') ctx.goals.disarm(state.agent)
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not disarm agent "${state.agent.id}": ${renderThrown(error)}`)
    }
  }

  /** Disarm only the goal revision that reported the failure. */
  function disarmGoal(state: DriverState, ref: GoalRef): void {
    try {
      const goal = currentGoal(state)
      if (goal?.activation === 'armed' && goal.id === ref.id && goal.revision === ref.revision) {
        ctx.goals.disarm(state.agent)
      }
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not disarm agent "${state.agent.id}": ${renderThrown(error)}`)
    }
  }

  /** Whether one attempt still owns the reported turn and current goal revision. */
  function attemptOwnsTurn(state: DriverState, turn: number): boolean {
    const attempt = state.attempt
    const goal = currentGoal(state)
    return attempt !== undefined
      && (attempt.phase === 'claimed' || attempt.phase === 'admitted')
      && attempt.turn === turn
      && !attempt.stale
      && goal !== undefined
      && goal.id === attempt.goalId
      && goal.revision === attempt.revision
  }

  /** Disarm only when the failure belongs to the current goal attempt. */
  function failOwnedTurn(state: DriverState, turn: number): void {
    const attempt = state.attempt
    if (attempt !== undefined && attemptOwnsTurn(state, turn)) {
      disarmGoal(state, { id: attempt.goalId, revision: attempt.revision })
    }
  }

  /** Wake remaining input only while this exact driver lifecycle is live. */
  function wakePending(state: DriverState): void {
    if (state.stopping || ctx.fiber.state !== FiberState.ACTIVE
      || ctx.agents.get(state.agent.id) !== state.agent) return
    if (state.agent.inbox.hasPending) state.agent.wake()
  }

  /** Withdraw a queued automatic message without letting its discard event retain it. */
  function withdrawQueued(state: DriverState, attempt: RoundAttempt): boolean {
    if (state.attempt !== attempt) return false
    state.attempt = undefined
    try {
      const removed = state.agent.inbox.remove(attempt.messageId)
      if (removed) wakePending(state)
      return removed
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not withdraw round ${attempt.round} for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarmGoal(state, { id: attempt.goalId, revision: attempt.revision })
      return false
    }
  }

  /** Settle the retained attempt before an idle pass checkpoints or reserves work. */
  function settleIdleAttempt(state: DriverState): void {
    const attempt = state.attempt
    if (attempt === undefined) return
    const goal = currentGoal(state)
    const ownsCurrentGoal = goal !== undefined
      && goal.id === attempt.goalId
      && goal.revision === attempt.revision
      && drivable(goal)

    if (attempt.phase === 'queued') {
      const pause = attempt.cancelled && ownsCurrentGoal
      withdrawQueued(state, attempt)
      if (pause) {
        try {
          ctx.goals.pause(state.agent, goalRef(goal))
        } catch (error: unknown) { pauseFailed(state, goal, error) }
      }
      return
    }

    const pause = attempt.cancelled && ownsCurrentGoal
    const rejected = attempt.phase === 'claimed' && !attempt.cancelled && !attempt.stale && ownsCurrentGoal
    state.attempt = undefined
    if (attempt.phase === 'admitted') state.needsCheckpoint = true
    if (rejected) {
      try {
        ctx.goals.block(state.agent, goalRef(goal), {
          code: 'prompt-rejected',
          message: 'Goal round was rejected before entering its step.',
        })
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: could not block unadmitted goal for agent "${state.agent.id}": ${renderThrown(error)}`)
        disarmGoal(state, goalRef(goal))
      }
    }
    if (pause) {
      try {
        ctx.goals.pause(state.agent, goalRef(goal))
      } catch (error: unknown) { pauseFailed(state, goal, error) }
    }
  }

  /** Disarm a goal when its cancellation pause fails. */
  function pauseFailed(state: DriverState, goal: GoalView, error: unknown): void {
    ctx.logger.warn(`goal-round-driver: could not pause cancelled goal for agent "${state.agent.id}": ${renderThrown(error)}`)
    disarmGoal(state, goalRef(goal))
  }

  /** Preserve claimed step context when this driver drops only its own round. */
  function restoreOtherClaimed(
    agent: Agent,
    messages: UserMessage[],
    canRestore: () => boolean,
  ): boolean {
    if (!canRestore()) return false
    const retained = messages.filter(message => message.source.kind !== 'goal')
    for (const message of messages) {
      if (message.source.kind !== 'goal') continue
      if (!canRestore()) return false
      agent.inbox.remove(message.id)
      if (!canRestore()) return false
    }
    for (const message of retained.toReversed()) {
      if (!canRestore()) return false
      if (agent.inbox.nextTurn.some(candidate => candidate.id === message.id)) {
        agent.inbox.remove(message.id)
      }
      if (!canRestore()) return false
      if (agent.inbox.nextStep.some(candidate => candidate.id === message.id)) continue
      agent.inbox.prepend('next-step', message)
      if (!canRestore()) return false
    }
    return true
  }

  /** Preserve claimed messages by identity and add only newly entered messages. */
  function mergeClaimedMessages(...batches: readonly (readonly UserMessage[])[]): UserMessage[] {
    const messages = new Map<MessageId, UserMessage>()
    for (const batch of batches) {
      for (const message of batch) {
        if (!messages.has(message.id)) messages.set(message.id, message)
      }
    }
    return [...messages.values()]
  }

  /** Fail closed unless the queued prompt still owns the exact live revision. */
  function validReservation(
    state: DriverState,
    messageId: MessageId,
    content: readonly ContentBlock[],
    source: GoalMessageSource,
    turn: number,
  ): boolean {
    const attempt = state.attempt
    const goal = currentGoal(state)
    return ctx.fiber.state === FiberState.ACTIVE
      && !state.stopping
      && attempt !== undefined
      && attempt.phase === 'claimed'
      && attempt.turn === turn
      && !attempt.stale
      && sameQueued(messageId, content, source, attempt)
      && goal !== undefined
      && goal.id === source.goalId
      && goal.revision === source.revision
      && goal.phase === 'active'
      && goal.activation === 'armed'
      && source.round === goal.roundsStarted + 1
  }

  /** Block only the still-armed revision whose reserved prompt was rejected. */
  function blockRejectedGoal(state: DriverState, source: GoalMessageSource): void {
    const goal = currentGoal(state)
    if (goal === undefined || goal.id !== source.goalId || goal.revision !== source.revision
      || goal.phase !== 'active' || goal.activation !== 'armed') return
    try {
      ctx.goals.block(state.agent, goalRef(goal), {
        code: 'prompt-rejected',
        message: 'Goal round was rejected before entering its step.',
      })
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not block rejected goal for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarmGoal(state, goalRef(goal))
    }
  }

  /** Validate the outermost decision after every pre-step listener has returned. */
  function finalizeStepDecision(payload: StepDecisionFinalization): boolean | void {
    const { agent, messages, decision, turn, signal, failure } = payload
    const submitted = messages.filter((message): message is UserMessage & { source: GoalMessageSource } =>
      isGoalRoundSource(message.source))
    const entered = decision.kind === 'enter' ? decision.messages : []
    const finalGoals = entered.filter((message): message is UserMessage & { source: GoalMessageSource } =>
      isGoalRoundSource(message.source))
    if (submitted.length === 0 && finalGoals.length === 0) return

    const state = liveStateFor(agent)
    const restoreOrdinary = (): boolean => {
      const canRestore = (): boolean => !signal.aborted || payload.inboxPreserved
      if (!canRestore()) return false
      return restoreOtherClaimed(agent, mergeClaimedMessages(messages, entered), canRestore)
    }

    if (failure !== undefined) {
      const restored = restoreOrdinary()
      if (restored && state !== undefined) {
        wakePending(state)
        requestDrive(state)
      }
      return
    }
    if (signal.aborted) {
      const restored = restoreOrdinary()
      if (restored && state !== undefined) wakePending(state)
      return
    }

    const reserved = submitted.find((message) => {
      const attempt = state?.attempt
      return attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)
    })
    let reservationValid = false
    if (state !== undefined && reserved !== undefined) {
      try {
        reservationValid = validReservation(state, reserved.id, reserved.content, reserved.source, turn)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: final decision check failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarmGoal(state, { id: reserved.source.goalId, revision: reserved.source.revision })
      }
    }

    const preserved = submitted.length === 1 && reserved !== undefined && reservationValid
      && decision.kind === 'enter' && finalGoals.length === 1
      && isDeepStrictEqual(finalGoals[0], reserved)
      && !decision.messages.some(message =>
        message.id !== reserved.id && message.source.kind === 'user')
      && decision.startsRequestSeries === true
    if (preserved) return

    let restoredAttempt: RoundAttempt | undefined
    if (state !== undefined) {
      const attempt = state.attempt
      if (attempt !== undefined && submitted.some(message =>
        sameQueued(message.id, message.content, message.source, attempt))) {
        restoredAttempt = attempt
      }
    }
    const restored = restoreOrdinary()
    if (!restored) {
      if (restoredAttempt !== undefined) restoredAttempt.cancelled = true
      return false
    }
    if (restoredAttempt !== undefined && state?.attempt === restoredAttempt) {
      restoredAttempt.stale = true
      state.attempt = undefined
    }
    if (state !== undefined) {
      if (reservationValid && reserved !== undefined) blockRejectedGoal(state, reserved.source)
      wakePending(state)
      requestDrive(state)
    } else if (agent.inbox.hasPending) {
      agent.wake()
    }
    return false
  }

  /** Process admitted work at quiescence, then reserve at most one next round. */
  async function drive(state: DriverState): Promise<void> {
    const { agent } = state
    if (!canDrive(state)) return
    // Maintenance deliberately keeps public status idle. Wait for the whole
    // agent, including work released behind maintenance, before mutating goal
    // state or reserving a round.
    await Promise.race([agent.whenIdle(), state.stopped.promise])
    if (!canDrive(state)) return
    settleIdleAttempt(state)
    if (!readyToDrive(state)) return
    await reserveRound(state)
  }

  /** Hold one maintenance claim across checkpointing and atomic round reservation. */
  async function reserveRound(state: DriverState): Promise<void> {
    const { agent } = state
    while (canDrive(state)) {
      if (!readyToDrive(state)) return
      try {
        await agent.runMaintenance(async (signal) => {
          if (!readyToDrive(state)) return
          if (state.needsCheckpoint) {
            const checkpointGoal = currentGoal(state)
            const checkpoint = ctx.sessions.flush(agent.session).then(
              () => ({ kind: 'flushed' as const }),
              (error: unknown) => ({ kind: 'failed' as const, error }),
            )
            const outcome = await Promise.race([
              checkpoint,
              state.stopped.promise.then(() => ({ kind: 'stopped' as const })),
            ])
            if (outcome.kind === 'stopped') return
            if (outcome.kind === 'failed') {
              ctx.logger.warn(`goal-round-driver: durability checkpoint failed for agent "${agent.id}": ${renderThrown(outcome.error)}`)
              if (checkpointGoal !== undefined) disarmGoal(state, goalRef(checkpointGoal))
              return
            }
            state.needsCheckpoint = false
            if (signal.aborted) {
              if (checkpointGoal !== undefined) disarmGoal(state, goalRef(checkpointGoal))
              return
            }
            // A mutation or ordinary prompt may have arrived while the checkpoint
            // was settling. Give it its own checkpoint / turn before reserving.
            if (!readyAfterCheckpoint(state)) return
          }

          if (signal.aborted) return
          const goal = currentGoal(state)
          if (!drivable(goal)) return
          if (goal.roundsStarted >= goal.maxGoalRounds) {
            try {
              ctx.goals.block(agent, goalRef(goal), {
                code: 'round-limit',
                message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
              })
            } catch (error: unknown) {
              ctx.logger.warn(`goal-round-driver: could not block exhausted goal for agent "${agent.id}": ${renderThrown(error)}`)
              disarmGoal(state, goalRef(goal))
            }
            return
          }

          const round = goal.roundsStarted + 1
          const content = renderGoalRoundPrompt(goal, round)
          const message = createUserMessage({
            content,
            source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round },
          })
          const reservation: RoundAttempt = {
            goalId: goal.id,
            revision: goal.revision,
            round,
            messageId: message.id,
            content,
            phase: 'queued',
            cancelled: false,
            stale: false,
          }
          state.attempt = reservation
          try {
            agent.send(message, 'next-turn', true)
          } catch (error: unknown) {
            state.attempt = undefined
            if (error instanceof AgentDisposedError) return
            ctx.logger.warn(`goal-round-driver: could not queue round ${round} for agent "${agent.id}": ${renderThrown(error)}`)
            const latest = currentGoal(state)
            if (latest !== undefined && latest.id === goal.id && latest.revision === goal.revision
              && latest.phase === 'active' && latest.activation === 'armed') {
              try {
                ctx.goals.block(agent, goalRef(latest), {
                  code: 'queue-failed',
                  message: `Could not queue goal round ${round}: ${renderThrown(error)}`,
                })
              } catch (blockError: unknown) {
                ctx.logger.warn(`goal-round-driver: could not block unqueueable goal for agent "${agent.id}": ${renderThrown(blockError)}`)
                disarmGoal(state, goalRef(latest))
              }
            }
          }
        })
        return
      } catch (error: unknown) {
        if (error instanceof AgentDisposedError) return
        if (!(error instanceof AgentBusyError)) throw error
        // Another task claimed the idle phase after whenIdle() observed
        // quiescence. Wait for that replacement before retrying the claim.
        await Promise.race([agent.whenIdle(), state.stopped.promise])
      }
    }
  }

  /** Coalesce triggers onto one agent-local serialized driver. */
  function requestDrive(state: DriverState): void {
    /* v8 ignore next -- teardown may race a final trigger after synchronously closing the step fence */
    if (state.stopping) return
    state.requested = true
    if (state.run !== undefined) return
    const initialGoal = currentGoal(state)
    let run: Promise<void>
    try {
      run = ctx.agents.withoutInitiator(async () => {
        while (state.requested && !state.stopping) {
          state.requested = false
          const driveGoal = currentGoal(state)
          try {
            await drive(state)
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: driver failed for agent "${state.agent.id}": ${renderThrown(error)}`)
            const attempt = state.attempt
            if (attempt !== undefined) disarmGoal(state, { id: attempt.goalId, revision: attempt.revision })
            else if (driveGoal !== undefined) disarmGoal(state, goalRef(driveGoal))
          }
        }
      })
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not start driver for agent "${state.agent.id}": ${renderThrown(error)}`)
      if (initialGoal !== undefined) disarmGoal(state, goalRef(initialGoal))
      return
    }
    state.run = run
    const retire = (): void => {
      state.run = undefined
      if (state.requested && !state.stopping) requestDrive(state)
    }
    void run.then(retire, (error: unknown) => {
      ctx.logger.warn(`goal-round-driver: driver task rejected for agent "${state.agent.id}": ${renderThrown(error)}`)
      const attempt = state.attempt
      if (attempt !== undefined) disarmGoal(state, { id: attempt.goalId, revision: attempt.revision })
      else if (initialGoal !== undefined) disarmGoal(state, goalRef(initialGoal))
      retire()
    })
  }

  // One composite effect keeps the step fence installed until this
  // plugin's own scheduling tasks settle.
  ctx.effect(function* () {
    const disposeFinalizer = ctx.agents.registerStepDecisionFinalizer(finalizeStepDecision)

    ctx.on('agent/error', ({ agent, turn }) => {
      const state = liveStateFor(agent)
      if (state !== undefined) failOwnedTurn(state, turn)
    })

    ctx.on('agent/disposed', ({ agent }) => {
      const state = states.get(agent)
      state?.stopped.resolve()
      states.delete(agent)
    })
    ctx.on('agent/created', ({ agent }) => {
      const state = liveStateFor(agent)
      if (state === undefined) return
      if (state.attempt?.phase === 'queued') withdrawQueued(state, state.attempt)
      state.attempt = undefined
      state.needsCheckpoint = false
    })
    ctx.on('agent/status', ({ agent, status }) => {
      const state = liveStateFor(agent)
      if (state === undefined) return
      if (status === 'idle') {
        requestDrive(state)
      }
    })
    ctx.on('goal/changed', ({ agent, change }) => {
      const state = liveStateFor(agent)
      if (state === undefined) return
      state.needsCheckpoint = true
      const attempt = state.attempt
      const goal = currentGoal(state)
      if (attempt !== undefined
        && (!drivable(goal) || goal.id !== attempt.goalId || goal.revision !== attempt.revision)) {
        attempt.stale = true
        if (attempt.phase === 'queued') withdrawQueued(state, attempt)
      }
      // A host-initiated pause stops goal execution: abort the live turn so the
      // model cannot keep acting or resume in the same turn. A model-initiated
      // pause (update_goal inside its own turn) finishes normally.
      if (change.operation === 'pause' && agent.status === 'running'
        && ctx.agents.currentInitiator() !== agent) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
      requestDrive(state)
    })

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      const nextTurn = agent.inbox.nextTurn.some(candidate => candidate.id === message.id)
      const nextStep = agent.inbox.nextStep.some(candidate => candidate.id === message.id)
      if (!nextTurn && !nextStep) return
      const state = liveStateFor(agent)
      if (state === undefined) return
      const attempt = state.attempt
      if (attempt !== undefined && message.id === attempt.messageId) return
      if (attempt?.phase === 'queued') {
        if (sameRoundContent(message.content, message.source, attempt)) {
          try {
            if (agent.inbox.remove(message.id)) return
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: could not remove cloned round for agent "${agent.id}": ${renderThrown(error)}`)
          }
        }
        if (nextTurn || message.source.kind === 'user') attempt.stale = true
      }
    })
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const state = liveStateFor(agent)
      if (state === undefined) return
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)) {
        attempt.phase = 'claimed'
        attempt.turn = turn
      }
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const state = liveStateFor(agent)
      if (state === undefined) return
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)) {
        attempt.cancelled = true
        requestDrive(state)
      }
    })

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.session !== session) return
      const state = liveStateFor(agent)
      if (state === undefined) return
      switch (event.type) {
        case 'user/message':
          if (state.attempt !== undefined && event.data.id === state.attempt.messageId) {
            state.attempt.phase = 'admitted'
          }
          return
        case 'turn/end':
          if (event.data.reason.kind === 'max-tokens') {
            failOwnedTurn(state, event.data.turn)
            return
          }
          if (event.data.reason.kind !== 'aborted') return
          if (!attemptOwnsTurn(state, event.data.turn)) {
            if (state.attempt?.phase === 'queued') state.attempt.cancelled = true
            return
          }
          if (event.data.reason.reason.kind === 'disposed') {
            disarm(state)
            return
          }
          if (state.attempt !== undefined) state.attempt.cancelled = true
          return
        default:
          return
      }
    })

    ctx.on('agent/pre-step', async (payload, next): Promise<PreStepDecision> => {
      const { agent, messages, turn, signal } = payload
      const state = liveStateFor(agent)
      const submitted = messages.find((message): message is UserMessage & { source: GoalMessageSource } =>
        isGoalRoundSource(message.source))
      if (submitted === undefined) return next()
      const { content, source } = submitted
      if (state === undefined || messages.some(message =>
        isGoalRoundSource(message.source) && message.id !== state.attempt?.messageId)) {
        return { kind: 'reject' }
      }
      let valid = false
      try {
        valid = validReservation(state, submitted.id, content, source, turn)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: pre-step check failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarmGoal(state, { id: source.goalId, revision: source.revision })
      }
      if (!valid) {
        const attempt = state.attempt
        if (attempt !== undefined && sameRound(source, attempt)) {
          attempt.stale = true
          state.attempt = undefined
        }
        return { kind: 'reject' }
      }
      let decision: PreStepDecision
      try {
        decision = await next()
      } catch (error: unknown) {
        if (signal.aborted) throw error
        // Keep the attempt until its turn settles so the resulting agent/error
        // can attribute the failure to this exact round.
        requestDrive(state)
        throw error
      }
      return decision.kind === 'enter' ? { ...decision, startsRequestSeries: true } : decision
    })

    // Loading a lifecycle driver over existing agents never inherits hidden
    // automatic authority from an earlier producer instance.
    for (const agent of ctx.agents.list()) {
      const state = stateFor(agent)
      disarm(state)
    }

    // Yielded after listener registration, so this close runs first and the
    // composite effect removes listeners only after its promise settles.
    yield async () => {
      const waits: Promise<void>[] = []
      const failures: unknown[] = []
      for (const state of states.values()) {
        state.stopping = true
        state.stopped.resolve()
        disarm(state)
        const attempt = state.attempt
        if (attempt !== undefined) {
          attempt.stale = true
          if (attempt.phase === 'queued') {
            withdrawQueued(state, attempt)
          }
          else if (state.agent.status !== 'idle') {
            try {
              state.agent.cancel({ kind: 'parent' })
            } catch (error: unknown) {
              failures.push(error)
            }
            try {
              waits.push(state.agent.whenIdle())
            } catch (error: unknown) {
              failures.push(error)
            }
          }
        }
        if (state.run !== undefined) waits.push(state.run)
      }
      await Promise.allSettled(waits)
      try {
        disposeFinalizer()
      } catch (error: unknown) {
        failures.push(error)
      } finally {
        states.clear()
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'goal-round-driver teardown failed')
    }
  }, 'goal-round-driver lifecycle')
}
