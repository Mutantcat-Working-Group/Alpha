/**
 * Driver-owned durable agent inbox projection and command facade.
 *
 * @module @mutantcat/dsh-agent-loop/inbox
 */

import type { MessageId } from '@mutantcat/dsh-llm'
import type { ProjectionDefinition } from '@mutantcat/dsh-session-projection'
import type SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import type { Session, SessionEventMap, UserMessage } from '@mutantcat/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
} from '@mutantcat/dsh-agent'
import { z } from 'zod'

/** Wire validation for pending agent input reconstructed from durable inbox splices. */
export const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
}).readonly()

/** Standard fold that reconstructs pending input and rejects invalid durable splice history. */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxProjectionSchema,
  init: (): InboxState => ({ 'next-turn': [], 'next-step': [] }),
  apply(state: InboxState, event) {
    if (event.type !== 'agent/inbox/spliced' && event.type !== 'agent/inbox/moved') return state
    try {
      if (event.type === 'agent/inbox/moved') return applyMoves(state, event.data)
      const splice = event.data
      const inbox = state[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > inbox.length
        || !Number.isSafeInteger(removedCount) || removedCount < 0
        || splice.start + removedCount > inbox.length) {
        throw new Error('invalid inbox splice')
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      return splice.target === 'next-turn'
        ? { 'next-turn': next, 'next-step': state['next-step'] }
        : { 'next-turn': state['next-turn'], 'next-step': next }
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    // The wire value is the fold state itself: every pending message already
    // round-trips the session log as lossless JSON. Only the static type
    // narrows to the JSON-safe projection table entry.
    viewSchema: inboxProjectionSchema as unknown as z.ZodType<InboxWireState>,
    view: (state: InboxState) => state as unknown as InboxWireState,
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'inbox', InboxState>

/**
 * Validate every move against the same prior state, then apply removals before
 * insertions. Destination indices are interpreted after source removals and
 * must fit within the destination's post-removal length.
 */
function applyMoves(
  state: InboxState,
  data: SessionEventMap['agent/inbox/moved'],
): InboxState {
  if (data.messages.length !== data.moves.length) throw new Error('invalid inbox move')
  const next: Record<InboxTarget, UserMessage[]> = {
    'next-turn': [...state['next-turn']],
    'next-step': [...state['next-step']],
  }
  const resolved = data.moves.map((move, index) => {
    const source = state[move.target]
    if (!Number.isSafeInteger(move.start) || move.start < 0 || move.start >= source.length
      || move.target === move.destination.target
      || !Number.isSafeInteger(move.destination.start) || move.destination.start < 0) {
      throw new Error('invalid inbox move')
    }
    const message = source[move.start]
    if (message === undefined || data.messages[index]?.id !== message.id) {
      throw new Error('invalid inbox move')
    }
    return { move, message }
  })
  const moved = new Set(resolved.map(({ message }) => message.id))
  if (moved.size !== resolved.length) throw new Error('invalid inbox move')
  const destinations = new Map<InboxTarget, Set<number>>()
  const sourceCounts: Record<InboxTarget, number> = { 'next-turn': 0, 'next-step': 0 }
  const destinationCounts: Record<InboxTarget, number> = { 'next-turn': 0, 'next-step': 0 }
  for (const { move } of resolved) sourceCounts[move.target] += 1
  for (const { move } of resolved) destinationCounts[move.destination.target] += 1
  for (const { move, message } of resolved) {
    const destination = state[move.destination.target]
    const starts = destinations.get(move.destination.target) ?? new Set<number>()
    if (move.destination.target === move.target) throw new Error('invalid inbox move')
    const destinationLength = destination.length
      - sourceCounts[move.destination.target]
      + destinationCounts[move.destination.target]
    if (starts.has(move.destination.start)
      || move.destination.start >= destinationLength
      || destination.some(pending => pending.id === message.id)) {
      throw new Error('invalid inbox move')
    }
    starts.add(move.destination.start)
    destinations.set(move.destination.target, starts)
  }
  for (const target of ['next-turn', 'next-step'] as const) {
    for (const { move } of resolved
      .filter(item => item.move.target === target)
      .toSorted((left, right) => right.move.start - left.move.start)) {
      next[target].splice(move.start, 1)
    }
  }
  for (const target of ['next-turn', 'next-step'] as const) {
    for (const { move, message } of resolved
      .filter(item => item.move.destination.target === target)
      .toSorted((left, right) => left.move.destination.start - right.move.destination.start)) {
      next[target].splice(move.destination.start, 0, message)
    }
  }
  return next
}

/**
 * Driver-owned durable Inbox implementation used by ReactLoopAgent and focused
 * provider tests.
 * @param projections - registry with the standard Inbox projection registered by AgentLoop.
 * @param session - session whose durable events store pending input.
 * @param dispatch - agent-scoped notifications for Inbox lifecycle events.
 * @param isDisposed - whether the owning Agent has permanently closed its inbox.
 * @param onReplace - observes a committed replacement so the owner can migrate identity-based state.
 */
export class ReactLoopInbox implements InboxContract {
  private closed = false
  private clearing = false
  private clearCompleted = false

  constructor(
    private readonly projections: SessionProjectionRegistry,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
    private readonly isDisposed: () => boolean = () => false,
    private readonly onReplace?: (replacedId: MessageId, replacement: UserMessage) => void,
  ) {}

  /** Prompts awaiting individual turns. */
  get nextTurn(): readonly UserMessage[] {
    return this.current()['next-turn']
  }

  /** Input awaiting the next step boundary. */
  get nextStep(): readonly UserMessage[] {
    return this.current()['next-step']
  }

  /** Whether either pending-message list contains work. */
  get hasPending(): boolean {
    if (this.closed || this.isDisposed()) return false
    const state = this.current()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  /** Whether public submissions can mutate the inbox without being silently discarded. */
  get acceptsMutations(): boolean {
    return !this.closed && !this.clearing && !this.isDisposed()
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void {
    if (this.closed || this.clearing || this.isDisposed()) return
    this.clearing = true
    try {
      this.clearPending()
    } finally {
      this.clearing = false
    }
  }

  /** Permanently close the inbox; a failed durable discard can be retried by another dispose call. */
  dispose(): void {
    if (this.clearing || this.clearCompleted) return
    this.closed = true
    this.clearing = true
    try {
      this.clearPending()
      this.clearCompleted = true
    } finally {
      this.clearing = false
    }
  }

  /** Clear both lists without consulting the public mutation guards. */
  private clearPending(): void {
    const failures: unknown[] = []
    try {
      this.mutate('next-step', 0, this.nextStep.length, [], true)
    } catch (error: unknown) {
      failures.push(error)
    }
    try {
      this.mutate('next-turn', 0, this.nextTurn.length, [], true)
    } catch (error: unknown) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'failed to clear agent inbox')
  }

  /**
   * Remove and return the complete batch proposed for one step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @param messageId - one pending identity to claim instead of the complete batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number, messageId?: MessageId): UserMessage[] {
    if (this.closed || this.clearing || this.isDisposed()) return []
    let claimed: UserMessage[]
    if (messageId === undefined) {
      claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
      if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    } else {
      const location = this.locate(messageId)
      if (location === undefined) return []
      claimed = this.mutate(location.target, location.index, 1, [], false)
    }
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void {
    if (this.closed || this.clearing || this.isDisposed()) return
    this.splice(target, this.current()[target].length, 0, [message])
  }

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   * @returns whether the inbox accepted the message.
   */
  prepend(target: InboxTarget, message: UserMessage): boolean {
    if (this.closed || this.clearing || this.isDisposed()) return false
    this.splice(target, 0, 0, [message])
    return true
  }

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    if (this.closed || this.clearing || this.isDisposed()) return false
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    this.onReplace?.(messageId, newMessage)
    return true
  }

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: MessageId): boolean {
    if (this.closed || this.clearing || this.isDisposed()) return false
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  /**
   * Atomically move one pending message between lists.
   * @param messageId - identity of the pending message to move.
   * @param target - destination pending list, different from the current list.
   * @param start - insertion index in the destination list.
   * @returns whether the message moved.
   */
  moveTo(messageId: MessageId, target: InboxTarget, start: number): boolean {
    if (this.closed || this.clearing || this.isDisposed()) return false
    const location = this.locate(messageId)
    if (location === undefined || location.target === target) return false
    const message = this.current()[location.target][location.index]
    if (message === undefined) return false
    const destination = this.current()[target].length
    if (!Number.isSafeInteger(start) || start < 0 || start > destination) return false
    this.mutateMove(location.target, location.index, target, start, message)
    return true
  }

  /** Atomically relocate a FIFO batch into the front of another list. */
  moveBatch(messageIds: readonly MessageId[], target: InboxTarget): boolean {
    if (this.closed || this.clearing || this.isDisposed() || messageIds.length === 0) return false
    if (new Set(messageIds).size !== messageIds.length) throw new Error('invalid inbox move batch')
    const state = this.current()
    if (messageIds.every(messageId => this.locate(messageId)?.target === target)) return true
    const moves = messageIds.map((messageId) => {
      const location = this.locate(messageId)
      if (location === undefined || location.target === target) throw new Error('invalid inbox move batch')
      return { target: location.target, start: location.index }
    })
    const resolved = moves.map((move, index) => ({
      ...move,
      destination: { target, start: index },
    }))
    const messages = moves.flatMap((move) => {
      const message = state[move.target][move.start]
      return message === undefined ? [] : [message]
    })
    if (messages.length !== moves.length) throw new Error('invalid inbox move batch')
    this.session.append('agent/inbox/moved', { messages, moves: resolved })
    for (const message of messages) this.dispatch.emit('agent/inbox/inserted', { message })
    return true
  }

  /**
   * Move one pending message one position earlier in its own list.
   * @param messageId - identity of the pending message to raise.
   * @returns whether the message moved.
   */
  raise(messageId: MessageId): boolean {
    if (this.closed || this.clearing || this.isDisposed()) return false
    const location = this.locate(messageId)
    if (location === undefined || location.index === 0) return false
    // One splice swaps the pair, so the log records the new order without an
    // intermediate state where the message is pending twice or not at all.
    // Slicing rather than indexing keeps the pair's element type exact.
    const inbox = this.current()[location.target]
    const raised = inbox.slice(location.index, location.index + 1)
    const predecessor = inbox.slice(location.index - 1, location.index)
    this.splice(location.target, location.index - 1, 2, [...raised, ...predecessor])
    return true
  }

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
  ): UserMessage[] {
    if (this.closed || this.clearing || this.isDisposed()) return []
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  /**
   * Park tool-result context after its owning Agent has completed disposal.
   * Public mutations remain closed; this loop-only path preserves late accepted
   * facts for a future resumed Agent without making the disposed inbox pending.
   */
  acceptResultContext(context: UserMessage): void {
    if (this.clearing || (this.isDisposed() && !this.clearCompleted)) return
    this.mutate('next-step', this.nextStep.length, 0, [context], true)
  }

  /** Locate one pending identity across both owned lists. */
  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.current()
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Read the current durable projection state. */
  private current(): InboxState {
    const state = this.projections.stateOf(this.session, 'inbox')
    if (state === undefined) {
      throw new Error(
        `agent "${this.session.id}" cannot read inbox state: its projection registration is not active`,
      )
    }
    return state
  }

  /** Commit one atomic cross-list move and publish its live insertion. */
  private mutateMove(
    sourceTarget: InboxTarget,
    sourceStart: number,
    target: InboxTarget,
    start: number,
    message: UserMessage,
  ): void {
    this.session.append('agent/inbox/moved', {
      messages: [message],
      moves: [{ target: sourceTarget, start: sourceStart, destination: { target, start } }],
    })
    this.dispatch.emit('agent/inbox/inserted', { message })
  }

  /** Commit one normalized mutation and publish its live events. */
  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const state = this.current()
    const inbox = state[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0
      ? Math.max(inbox.length + offset, 0)
      : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted)
    const ids = new Set<string>()
    for (const message of target === 'next-turn'
      ? [...candidate, ...state['next-step']]
      : [...state['next-turn'], ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }
    const outcome = discardRemoved && actualDeleteCount > 0 ? 'canceled' as const : undefined
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    const event = this.session.append('agent/inbox/spliced', splice)
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
