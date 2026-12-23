import type { Inbox, InboxTarget } from '@mutantcat/dsh-agent'
import type { MessageId } from '@mutantcat/dsh-llm'
import type { UserMessage } from '@mutantcat/dsh-session'

/**
 * Create a mutable in-memory Inbox stub for tests that exercise only the public
 * queue operations. Durable events, projection validation, and live Inbox
 * notifications require a real Agent created by the AgentLoop test harness.
 * @returns an Inbox backed by two process-local arrays.
 */
export function createInboxStub(): Inbox {
  const pending: Record<InboxTarget, UserMessage[]> = {
    'next-turn': [],
    'next-step': [],
  }

  const locate = (messageId: MessageId): { target: InboxTarget; index: number } | undefined => {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = pending[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  return {
    get nextTurn() { return pending['next-turn'] },
    get nextStep() { return pending['next-step'] },
    get hasPending() { return pending['next-turn'].length > 0 || pending['next-step'].length > 0 },
    clear() {
      pending['next-step'].splice(0)
      pending['next-turn'].splice(0)
    },
    append(target, message) {
      pending[target].push(message)
    },
    prepend(target, message) {
      pending[target].unshift(message)
    },
    replace(messageId, message) {
      const location = locate(messageId)
      if (location === undefined) return false
      pending[location.target].splice(location.index, 1, message)
      return true
    },
    remove(messageId) {
      const location = locate(messageId)
      if (location === undefined) return false
      pending[location.target].splice(location.index, 1)
      return true
    },
    moveTo(messageId, target, start) {
      const location = locate(messageId)
      if (location === undefined || location.target === target
        || !Number.isSafeInteger(start) || start < 0 || start > pending[target].length) return false
      const [message] = pending[location.target].splice(location.index, 1)
      if (message === undefined) return false
      pending[target].splice(start, 0, message)
      return true
    },
    moveBatch(messageIds, target) {
      if (new Set(messageIds).size !== messageIds.length) throw new Error('invalid inbox move batch')
      if (messageIds.every(messageId => locate(messageId)?.target === target)) return true
      const messages = messageIds.map((messageId) => {
        const location = locate(messageId)
        const message = location === undefined ? undefined : pending[location.target][location.index]
        if (location === undefined || message === undefined || location.target === target) {
          throw new Error('invalid inbox move batch')
        }
        return { location, message }
      })
      for (const source of ['next-turn', 'next-step'] as const) {
        for (const { location } of messages
          .filter(({ location: entry }) => entry.target === source)
          .toSorted((left, right) => right.location.index - left.location.index)) {
          pending[source].splice(location.index, 1)
        }
      }
      pending[target].splice(0, 0, ...messages.map(({ message }) => message))
      return true
    },
    raise(messageId) {
      const location = locate(messageId)
      if (location === undefined || location.index === 0) return false
      const list = pending[location.target]
      const raised = list.slice(location.index, location.index + 1)
      const predecessor = list.slice(location.index - 1, location.index)
      list.splice(location.index - 1, 2, ...raised, ...predecessor)
      return true
    },
    splice(target, start, deleteCount, inserted) {
      return pending[target].splice(start, deleteCount, ...inserted)
    },
  }
}

/**
 * Create an unsupported Inbox placeholder for Agent stubs whose tests do not exercise Inbox behavior.
 * @returns an Inbox whose pending lists are empty and whose mutation methods throw.
 */
export function unsupportedInbox(): Inbox {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [],
    nextStep: [],
    hasPending: false,
    clear: rejectMutation,
    append: rejectMutation,
    prepend: rejectMutation,
    replace: rejectMutation,
    remove: rejectMutation,
    moveTo: rejectMutation,
    moveBatch: rejectMutation,
    raise: rejectMutation,
    splice: rejectMutation,
  }
}
