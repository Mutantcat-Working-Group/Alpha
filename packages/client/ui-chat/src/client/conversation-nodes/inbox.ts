import type { Context } from '@mutantcat/cordis'
import type {
  ConversationNodeDefinition, ConversationPreviousContext,
} from '@mutantcat/dsh-client-ui-conversation/client'

interface InboxIdentity {
  readonly id: string
}

interface InboxSplice {
  readonly start: number
  readonly removedCount?: number
  readonly inserted: readonly InboxIdentity[]
  readonly outcome?: 'canceled'
}

interface PendingSnapshot {
  readonly kind: 'snapshot'
  readonly ids: readonly string[]
}

interface PendingSplice {
  readonly kind: 'splice'
  readonly previous: PendingState
  readonly start: number
  readonly removedCount: number
  readonly inserted: readonly string[]
}

type PendingState = PendingSnapshot | PendingSplice

/** Persistent next-step state after one durable Inbox splice. */
export interface InboxState {
  /** Persistent splice chain materialized only when a next-step batch is claimed. */
  readonly pending: PendingState
  /** Message ids in the current claim, shared until the next claim. */
  readonly currentClaimed: ReadonlySet<string>
}

const EMPTY_PENDING: PendingState = { kind: 'snapshot', ids: [] }
const EMPTY_CURRENT_CLAIMED: ReadonlySet<string> = new Set()
const EMPTY_STATE: InboxState = { pending: EMPTY_PENDING, currentClaimed: EMPTY_CURRENT_CLAIMED }

interface InboxMove {
  readonly target: 'next-turn' | 'next-step'
  readonly start: number
  readonly destination: {
    readonly target: 'next-turn' | 'next-step'
    readonly start: number
  }
}

function withoutIds(
  claimed: ReadonlySet<string>,
  removed: readonly string[],
): ReadonlySet<string> {
  let next: Set<string> | undefined
  for (const id of removed) {
    if (!claimed.has(id)) continue
    next ??= new Set(claimed)
    next.delete(id)
  }
  return next ?? claimed
}

function materializePending(state: PendingState): string[] {
  const splices: PendingSplice[] = []
  let current = state
  while (current.kind === 'splice') {
    splices.push(current)
    current = current.previous
  }
  const pending = [...current.ids]
  for (const splice of splices.reverse()) {
    pending.splice(splice.start, splice.removedCount, ...splice.inserted)
  }
  return pending
}

function withoutInserted(
  claimed: ReadonlySet<string>,
  inserted: readonly string[],
): ReadonlySet<string> {
  let next: Set<string> | undefined
  for (const id of inserted) {
    if (!claimed.has(id)) continue
    next ??= new Set(claimed)
    next.delete(id)
  }
  return next ?? claimed
}

/**
 * Apply one next-step splice under the AgentLoop's durable event ordering.
 * An entered claim logs its complete message batch before another claim; a
 * rejected claim logs no messages, so only the current claim can classify a
 * later `user/message`.
 */
function applySplice(
  previous: ConversationPreviousContext<InboxState> | undefined,
  splice: InboxSplice,
): InboxState {
  return applySpliceState(previous?.state ?? EMPTY_STATE, splice)
}

function applySpliceState(state: InboxState, splice: InboxSplice): InboxState {
  const priorPending = state.pending
  const inserted = splice.inserted.map(identity => identity.id)
  const removedCount = splice.removedCount ?? 0
  if (removedCount > 0 && splice.outcome !== 'canceled') {
    const pending = materializePending(priorPending)
    const removed = pending.splice(splice.start, removedCount, ...inserted)
    return {
      pending: { kind: 'snapshot', ids: pending },
      currentClaimed: new Set(removed),
    }
  }
  const currentClaimed = withoutInserted(
    state.currentClaimed,
    inserted,
  )
  return {
    pending: {
      kind: 'splice',
      previous: priorPending,
      start: splice.start,
      removedCount,
      inserted,
    },
    currentClaimed,
  }
}

function applyMoveState(
  state: InboxState,
  moves: readonly InboxMove[],
  messages: readonly InboxIdentity[],
): InboxState {
  const resolved = moves.flatMap((move, index) => {
    const message = messages[index]
    return message === undefined ? [] : [{ move, message }]
  })
  if (resolved.length !== moves.length) return state
  const pending = materializePending(state.pending)
  const removed: string[] = []
  for (const target of ['next-turn', 'next-step'] as const) {
    for (const { move } of resolved
      .filter(item => item.move.target === target)
      .toSorted((left, right) => right.move.start - left.move.start)) {
      if (target === 'next-step') {
        removed.push(...pending.slice(move.start, move.start + 1))
        pending.splice(move.start, 1)
      }
    }
  }
  for (const { move, message } of resolved
    .filter(item => item.move.destination.target === 'next-step')
    .toSorted((left, right) => left.move.destination.start - right.move.destination.start)) {
    pending.splice(move.destination.start, 0, message.id)
  }
  const currentClaimed = withoutIds(state.currentClaimed, [
    ...resolved.map(({ message }) => message.id),
    ...removed,
  ])
  return {
    pending: { kind: 'snapshot', ids: pending },
    currentClaimed,
  }
}

const NEXT_STEP_INBOX_KIND = 'inbox-next-step'

/** Persistent next-step Inbox state used to classify the current claimed batch as steering. */
export const nextStepInboxDefinition: ConversationNodeDefinition<InboxState> = {
  kind: NEXT_STEP_INBOX_KIND,
  match: (event) => {
    if ((event.type === 'agent/inbox/spliced' && event.data.target === 'next-step')
      || (event.type === 'agent/inbox/moved' && event.data.moves.some(
        move => move.target === 'next-step' || move.destination.target === 'next-step',
      ))) {
      return { id: String(event.seq), role: 'start' }
    }
    return null
  },
  start: (_context, match, reader) => {
    if (match.event.type !== 'agent/inbox/spliced' && match.event.type !== 'agent/inbox/moved') {
      throw new Error('inbox-next-step start requires agent/inbox/spliced')
    }
    const previous = reader.previous<InboxState>(NEXT_STEP_INBOX_KIND)
    if (match.event.type === 'agent/inbox/spliced') return applySplice(previous, match.event.data)
    return applyMoveState(
      previous?.state ?? EMPTY_STATE,
      match.event.data.moves,
      match.event.data.messages,
    )
  },
  update: context => context.state,
  publication: () => 'none',
}

/**
 * Register the next-step Inbox state used by Chat message classification.
 * @param ctx - owning UI Conversation context.
 */
export function registerInboxConversationNodes(ctx: Context): void {
  ctx.uiConversation.events.register(nextStepInboxDefinition)
}
