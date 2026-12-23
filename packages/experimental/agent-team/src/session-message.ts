/** Durable Session-message acceptance checks shared by provisioning and mailbox recovery. */

import type { UserMessage } from '@mutantcat/dsh-llm'
import type { SessionEvent } from '@mutantcat/dsh-session'

type InboxProjection = Record<'next-turn' | 'next-step', UserMessage[]>

/** Fold the durable inbox suffix into the messages still awaiting a claim. */
function pendingInboxMessages(events: readonly SessionEvent[]): UserMessage[] {
  const inbox: InboxProjection = { 'next-turn': [], 'next-step': [] }
  for (const event of events) {
    if (event.type === 'agent/inbox/moved') {
      const resolved = event.data.moves.flatMap((move, index) => {
        const message = event.data.messages[index]
        return message === undefined ? [] : [{ move, message }]
      })
      if (resolved.length !== event.data.moves.length) continue
      for (const target of ['next-turn', 'next-step'] as const) {
        for (const { move } of resolved
          .filter(item => item.move.target === target)
          .toSorted((left, right) => right.move.start - left.move.start)) {
          inbox[target].splice(move.start, 1)
        }
      }
      for (const target of ['next-turn', 'next-step'] as const) {
        for (const { move, message } of resolved
          .filter(item => item.move.destination.target === target)
          .toSorted((left, right) => left.move.destination.start - right.move.destination.start)) {
          inbox[target].splice(move.destination.start, 0, message)
        }
      }
      continue
    }
    if (event.type !== 'agent/inbox/spliced') continue
    const pending = inbox[event.data.target]
    pending.splice(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted)
  }
  return [...inbox['next-turn'], ...inbox['next-step']]
}

/**
 * Test whether one message is model-visible or still durably pending.
 * @param events - one Session's non-inherited event suffix.
 * @param predicate - identity check for the accepted message.
 * @returns whether history or the current inbox contains a match.
 */
export function messageAccepted(
  events: readonly SessionEvent[],
  predicate: (message: UserMessage) => boolean,
): boolean {
  return events.some(event => event.type === 'user/message' && predicate(event.data))
    || pendingInboxMessages(events).some(predicate)
}
