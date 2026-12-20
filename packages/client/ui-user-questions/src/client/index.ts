/**
 * Web question plugin, browser half: QuestionComposer registered as a
 * selector-routed entry of the conversation-declared composer chain, plus the
 * `question` dictionaries. The selector narrows the owner's currency to the
 * question carrier (matched prop), and the whole behavior surface rides the
 * carrier (domain encoding in contract/slots.ts PendingQuestion); copy rides
 * the standard locale seat. Export discipline: packages/client/AGENTS.md.
 *
 * One entry, two shapes: the composer renders a request that declares a
 * presentation intent as that intent's own surface (`plan-review` → the plan
 * decision card) and every other request as the generic question flow. A
 * separate chain entry per shape would race the same carrier, so the shape
 * choice lives inside this entry — see QuestionComposer.
 */
import type { Context as ClientContext } from '@mutantcat/cordis'
import type {} from '@mutantcat/dsh-api-remotes/client'
import type { ISessions } from '@mutantcat/dsh-api-session-controller/client'
import type { ComposerChainProps } from '@mutantcat/dsh-client-ui-conversation/client'
import type {} from '@mutantcat/dsh-client-ui-renderer/client'
import type { PendingInteractionPublisher } from '@mutantcat/dsh-client-ui-session/client'
import type { SessionId } from '@mutantcat/dsh-session/types'
import type { TypertClientEventListener } from '@mutantcat/dsh-typert-protocol'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@mutantcat/dsh-client-locale/client'
import type {} from '@mutantcat/dsh-api-session-controller/client'
import { PendingQuestion } from './contract/slots.ts'
import { createQuestionDraftStore } from './draft-store.ts'
import { QuestionComposer } from './QuestionComposer.tsx'
import { en, zh, type QuestionKey } from './locales.ts'

export type {
  PendingQuestion, PlanReview, QuestionAnswer, QuestionComposerProps, QuestionWait,
} from './contract/slots.ts'
export type { QuestionKey } from './locales.ts'

declare module '@mutantcat/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The question composer's copy. */
    question: QuestionKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'question'

type QuestionListener = TypertClientEventListener<'user-questions/request'>
type ClientQuestionRequest = Parameters<QuestionListener>[0]
type ClientQuestionNext = Parameters<QuestionListener>[1]
type ClientQuestionAnswer = Awaited<ReturnType<QuestionListener>>

interface WithdrawnAnswerMove {
  readonly text: string
  readonly pending: PendingQuestion
  readonly move: () => boolean
}

/** Required services: Agent scopes, Remote Events, Session UI, Slot registry, and copy. */
export const inject = ['sessions', 'remote', 'uiSession', 'slots', 'locale']

/** Present one request until the user answers, cancels, or its lifetime ends. */
async function answerQuestion(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientQuestionRequest,
  next: ClientQuestionNext,
  registerPendingInteraction: PendingInteractionPublisher<PendingQuestion>,
): Promise<ClientQuestionAnswer> {
  const sessionId = (ctx.sessions as ISessions).scopeOf(owner)
  if (sessionId === undefined) return next()
  const pending = new PendingQuestion(sessionId, request.questions, request.signal)
  const completed = Promise.withResolvers<void>()
  const remove = registerPendingInteraction(pending, async () => {
    pending.delegate()
    await completed.promise
  })
  try {
    try {
      return await pending.result
    } catch (error) {
      if (pending.isDelegation(error)) return await next()
      throw error
    }
  } finally {
    remove()
    completed.resolve()
  }
}

/**
 * Client plugin body: register the `question` dictionaries and the question
 * composer into the composer chain. Zero business face — data and verbs live
 * on the matched carrier; t rides the standard locale seat.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-user-questions: dictionaries')
  const questionDraftStore = createQuestionDraftStore()
  const withdrawnMoves = new Map<SessionId, Set<WithdrawnAnswerMove>>()
  const activeStops = new Set<() => void>()
  const releaseMoves = (sessionId: SessionId, entry: WithdrawnAnswerMove): void => {
    const moves = withdrawnMoves.get(sessionId)
    if (moves === undefined) return
    moves.delete(entry)
    if (moves.size === 0) withdrawnMoves.delete(sessionId)
  }
  const scheduleWithdrawn = (
    sessionId: SessionId,
    pending: PendingQuestion,
    text: string,
  ): boolean => {
    if (pending.answersMoved()) return true
    if (text === '') {
      pending.moveAnswers(() => true)
      return true
    }
    const binding = (ctx.sessions as ISessions).binding(sessionId)
    const input = binding?.ctx.get('conversation')?.input.for(binding.ctx)
    if (binding === undefined || input === undefined) return false
    const appendToBinding = (): boolean => input.appendDraft(text)
    const phase = input.state.getSnapshot().phase
    if (phase !== 'adjudicating' && phase !== 'submitting') {
      return pending.moveAnswers(appendToBinding)
    }
    const entry: WithdrawnAnswerMove = {
      text,
      pending,
      move: () => pending.moveAnswers(appendToBinding),
    }
    let moves = withdrawnMoves.get(sessionId)
    if (moves === undefined) {
      moves = new Set()
      withdrawnMoves.set(sessionId, moves)
    }
    moves.add(entry)
    let unsubscribe = (): void => {}
    let active = true
    let queued = false
    const stop = (releaseEffect: boolean): void => {
      if (!active) return
      active = false
      unsubscribe()
      activeStops.delete(cancel)
      releaseMoves(sessionId, entry)
      if (releaseEffect) void disposeEffect()
    }
    const cancel = (): void => {
      stop(false)
    }
    const settle = (): boolean => {
      if (pending.answersMoved()) {
        stop(true)
        return true
      }
      const next = input.state.getSnapshot().phase
      if (next === 'adjudicating' || next === 'submitting') return false
      if (!entry.move()) return false
      stop(true)
      return true
    }
    const disposeEffect = binding.ctx.effect(
      () => () => { cancel() },
      'ui-user-questions: withdrawn answer move',
    )
    activeStops.add(cancel)
    // A withdrawn card normally unmounts while the composer is still busy, so
    // its component cannot retry. Retain one observer per Session until the
    // input leaves adjudicating/submitting, then append exactly once.
    unsubscribe = input.state.subscribe(() => {
      if (queued || !active) return
      const next = input.state.getSnapshot().phase
      if (next === 'adjudicating' || next === 'submitting') return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (active) settle()
      })
    })
    settle()
    return true
  }
  const registerPendingInteraction = ctx.uiSession.registerPendingInteraction<PendingQuestion>(
    pending => pending.kind === 'plan-review' ? 2 : 1,
  )
  ctx.slots.inject('conversation.composer', () => ctx.slots.register(
    {
      name: 'conversation.composer',
      select: ({ pendingInteraction }: ComposerChainProps): PendingQuestion | null =>
        pendingInteraction instanceof PendingQuestion ? pendingInteraction : null,
      locale: NS,
      store: questionDraftStore,
      inject: (sessionId: SessionId) => ({
        scheduleWithdrawn: (text: string, pending: PendingQuestion): boolean =>
          scheduleWithdrawn(sessionId, pending, text),
      }),
      children: { 'conversation.plan-review.actions': { kind: 'list', scope: 'session' } },
    },
    QuestionComposer,
  ))
  ctx.remote.$on('user-questions/request', function (request, next) {
    return answerQuestion(ctx, this, request, next, registerPendingInteraction)
  })
  ctx.effect(
    () => () => {
      for (const stop of [...activeStops]) stop()
      activeStops.clear()
      withdrawnMoves.clear()
    },
    'ui-user-questions: withdrawn answer retry',
  )
}
