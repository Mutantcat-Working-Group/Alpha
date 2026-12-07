/** Build canonical Alpha Session events for imported foreign Sessions. */

import { MessageId } from '@mutantcat/dsh-llm'
import { SessionSeq } from '@mutantcat/dsh-session'
import type { SessionEvent } from '@mutantcat/dsh-session'

/** One imported message in foreign Session order. */
export interface ImportedMessage {
  /** The imported message role. */
  readonly role: 'user' | 'assistant'
  /** The flattened message text. */
  readonly text: string
}

/**
 * Wrap imported messages as one complete Alpha Session execution.
 *
 * Foreign logs do not carry Alpha's execution lifecycle, so a non-empty
 * import receives one completed turn and step around its messages. Empty
 * foreign Sessions remain empty.
 * @param createdAt - the source Session's start time.
 * @param messages - the imported messages in source order.
 * @returns contiguous canonical events ready to persist or restore.
 */
export function importedSessionEvents(
  createdAt: number,
  messages: readonly ImportedMessage[],
): SessionEvent[] {
  if (messages.length === 0) return []

  const envelope = (seq: number) => ({
    seq: SessionSeq(seq),
    time: createdAt + seq,
  })
  const events: SessionEvent[] = [
    { ...envelope(0), type: 'turn/start', data: { turn: 1 } },
    { ...envelope(1), type: 'step/start', data: { turn: 1, step: 1 } },
  ]

  for (const message of messages) {
    const seq = events.length
    const id = MessageId(`imported-${seq}`)
    const content = [{ type: 'text' as const, text: message.text }]
    if (message.role === 'user') {
      events.push({
        ...envelope(seq),
        type: 'user/message',
        surfaceOp: 'append',
        data: { id, role: 'user', content, source: { kind: 'user' } },
      })
    } else {
      events.push({
        ...envelope(seq),
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: {
            id,
            role: 'assistant',
            content,
            source: { kind: 'model', provider: 'import', model: 'foreign' },
          },
        },
      })
    }
  }

  const stepEndSeq = events.length
  events.push({ ...envelope(stepEndSeq), type: 'step/end', data: { turn: 1, step: 1 } })
  events.push({
    ...envelope(stepEndSeq + 1),
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  return events
}
