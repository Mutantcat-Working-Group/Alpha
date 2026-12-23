/**
 * Step-scoped recovery for assistant tool calls whose scheduler failed before
 * committing a result. Only the owning step's committed events are observed.
 * @module dsh-agent-loop/tool-recovery
 */

import { brandString } from '@mutantcat/dsh-brand'
import type { MessageId, ToolCallId, ToolResultMessage } from '@mutantcat/dsh-llm'
import { SessionSeq, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN, type SessionEvent } from '@mutantcat/dsh-session'
import { deepFreeze } from '@mutantcat/dsh-util-values'

interface PendingCall {
  turn: number
  step: number
  callSeq?: SessionSeq
}

/** Builds conservative tool results before a failed step closes. */
export class ToolCallRecovery {
  private readonly pendingCalls = new Map<ToolCallId, PendingCall>()
  private last: Pick<SessionEvent, 'seq' | 'time'> | undefined

  /**
   * Consume one committed event from the owning session.
   * @param event - the next session event, in sequence order.
   */
  observe(event: SessionEvent): void {
    this.last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start':
      case 'turn/end':
      case 'step/end':
        this.pendingCalls.clear()
        break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') {
            this.pendingCalls.set(block.id, { turn: event.data.turn, step: event.data.step })
          }
        }
        break
      case 'tool/call': {
        const entry = this.pendingCalls.get(event.data.callId)
        if (entry !== undefined) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data.message.source.callId
        const entry = this.pendingCalls.get(callId)
        if (event.surfaceOp === 'append' && entry?.turn === event.data.turn && entry.step === event.data.step) {
          this.pendingCalls.delete(callId)
        }
        break
      }
      // SessionEvent is merge-extensible; unrelated events retain pending calls.
      default:
        break
    }
  }

  /**
   * Build missing error results without changing tracked state. Sequences follow
   * the latest observed event and timestamps reuse its time.
   * @returns pending tool-result events in assistant order.
   */
  results(): SessionEvent<'tool/result'>[] {
    if (this.last === undefined) return []
    let seq = this.last.seq + 1
    const time = this.last.time
    const results: SessionEvent<'tool/result'>[] = []
    for (const [callId, { turn, step, callSeq }] of this.pendingCalls) {
      const started = callSeq !== undefined
      const message: ToolResultMessage = deepFreeze({
        id: brandString<MessageId>(`interrupted-tool-result-${callId}-${seq}`),
        role: 'tool',
        toolCallId: callId,
        isError: true,
        source: { kind: 'tool', callId },
        content: [{
          type: 'text',
          text: started
            ? 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
            : 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
        }],
      })
      results.push({
        type: 'tool/result',
        seq: SessionSeq(seq++),
        time,
        data: {
          turn,
          step,
          message,
          error: started
            ? { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
            : { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
        },
        surfaceOp: 'append',
        ...started ? { sourceEventSeqs: [callSeq] } : {},
      })
    }
    return results
  }
}
