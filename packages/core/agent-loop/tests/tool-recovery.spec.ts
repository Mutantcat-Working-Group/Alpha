/** Unit coverage for step-scoped pending tool-call recovery. */

import { describe, expect, it } from 'vitest'
import { createMessage, createToolResultMessage, ToolCallId } from '@mutantcat/dsh-llm'
import { Session, SessionId } from '@mutantcat/dsh-session'
import { ToolCallRecovery } from '../src/tool-recovery.ts'

function sessionWithCall(): Session {
  const session = Session.create(SessionId('recovery'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'probe', arguments: '{}' }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  return session
}

describe('ToolCallRecovery', () => {
  it('has no results before observing an event', () => {
    expect(new ToolCallRecovery().results()).toEqual([])
  })

  it.each(['turn/start', 'turn/end', 'step/end'] as const)('clears pending calls on %s', (type) => {
    const session = sessionWithCall()
    const recovery = new ToolCallRecovery()
    for (const event of session.snapshotEvents()) recovery.observe(event)
    session.append(type, type === 'turn/end'
      ? { turn: 1, reason: { kind: 'completed' } }
      : { turn: 1, step: 1 })
    recovery.observe(session.snapshotEvents().at(-1)!)
    expect(recovery.results()).toEqual([])
  })

  it('ignores calls and results that do not settle the pending step', () => {
    const session = sessionWithCall()
    const recovery = new ToolCallRecovery()
    for (const event of session.snapshotEvents()) recovery.observe(event)
    session.append('tool/call', { turn: 1, step: 1, callId: ToolCallId('unknown'), name: 'probe', arguments: '{}' })
    recovery.observe(session.snapshotEvents().at(-1)!)
    const callId = ToolCallId('c1')
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'other step' }], isError: false }),
    }, { surfaceOp: 'append' })
    recovery.observe(session.snapshotEvents().at(-1)!)
    expect(recovery.results()).toMatchObject([{ data: { error: { code: 'TOOL_NOT_STARTED' } } }])
  })
})
