import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import type { Agent } from '@mutantcat/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, LlmError, ToolCallId } from '@mutantcat/dsh-llm'
import { Session, SessionId } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import TokenMeter from '@mutantcat/dsh-token-meter'
import LlmRuntime, { LlmAdapter } from '@mutantcat/dsh-llm'
import type { LlmResolvedModelInfo, RequestMessage, StreamChunk } from '@mutantcat/dsh-llm'
import { BasicCompactionEngine } from '../src/index.ts'
import { compactSurfaceRegion } from '../src/region.ts'
import { estimateSummarizationInput, SummaryTokenCapError, type SummarizationInput, type SummaryResult } from '../src/summarizer.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

const historyText = 'A retained source fact with enough detail for a smaller checkpoint. '.repeat(80)

function overflow(): LlmError {
  return new LlmError('summary input exceeds the model context', CONTEXT_WINDOW_EXCEEDED_CODE)
}

function summary(text = 'The older task details are summarized.'): SummaryResult {
  return { summary: [{ type: 'text', text }], provider: 'test', model: 'summary' }
}

function summaryCap(): SummaryTokenCapError {
  return new SummaryTokenCapError()
}

/** Each tool unit contains two calls and both results; user units contain one message. */
function harness(units: readonly ('user' | 'tools')[]) {
  const ctx = new Context()
  contexts.push(ctx)
  new SessionProjectionRegistry(ctx)
  const meter = new TokenMeter(ctx)
  const session = Session.create(SessionId('summary-overflow'))
  session.append('turn/start', { turn: 1 })
  const head = session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage(historyText),
  }, { surfaceOp: 'append' })
  for (const [index, unit] of units.entries()) {
    if (unit === 'user') {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `${index}: ${historyText}` }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      continue
    }
    const step = index + 1
    const callIds = [ToolCallId(`call-${index}-a`), ToolCallId(`call-${index}-b`)]
    session.append('step/start', { turn: 1, step })
    session.append('assistant/message', {
      turn: 1, step, stream: [],
      message: createAssistantMessage({
        source: { provider: 'test', model: 'test' },
        content: callIds.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })),
      }),
    }, { surfaceOp: 'append' })
    for (const callId of callIds) {
      session.append('tool/call', { turn: 1, step, callId, name: 'read', arguments: '{}' })
      session.append('tool/result', {
        turn: 1, step,
        message: createToolResultMessage({ callId, content: [{ type: 'text', text: historyText }], isError: false }),
      }, { surfaceOp: 'append' })
    }
    session.append('step/end', { turn: 1, step })
  }
  const selected = session.surface.nodes.slice(1)
  const start = selected[0]
  const end = selected.at(-1)
  if (start === undefined || end === undefined) throw new Error('fixture needs a nonempty selection')
  const tail = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Keep the newest request verbatim.' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const agent = { session, options: { provider: 'test', model: 'test' } } as Agent
  const summarize = vi.fn<(input: SummarizationInput) => Promise<SummaryResult>>()
  const recover = vi.fn<Parameters<typeof compactSurfaceRegion>[0]['recover']>(() => false)
  const requests: SummarizationInput[] = []
  const run = (signal?: AbortSignal, owner: 'current-turn' | null = 'current-turn', inputBudget?: number) => compactSurfaceRegion({
    meter,
    summarize(input) { requests.push(input); return summarize(input) },
    recover,
    ...inputBudget === undefined ? {} : {
      summaryPlan: async () => ({
        target: { provider: 'test', model: 'test' },
        maxTokens: 1,
        inputBudget,
      }),
    },
  }, session, start, end, agent, {
    owner, stability: owner === null ? 'selected-span' : 'whole-surface',
  }, signal)
  return { session, head, tail, selected, requests, summarize, recover, run }
}

function sourceCount(input: SummarizationInput): number {
  return input.messages.filter(message => message.role !== 'system').length
}

function compactionTypes(session: Session): string[] {
  return session.snapshotEvents().filter(event => event.type.startsWith('compaction/')).map(event => event.type)
}

describe('summary context overflow', () => {
  it('uses the selected small-context model for the default summarizer after a model switch', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    const requests: RequestMessage[][] = []
    class SummaryAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: model,
          context: { contextWindow: model === 'small' ? 7_000 : 100_000 },
        })
      }
      override async * stream(options: { messages: readonly RequestMessage[] }): AsyncIterable<StreamChunk> {
        requests.push([...options.messages])
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checkpoint' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['test'], new SummaryAdapter())
    const session = Session.create(SessionId('summary-model-switch'))
    session.append('request/header', {
      header: { config: { provider: 'test', model: 'small' } },
      reason: 'initial',
    })
    session.append('turn/start', { turn: 1 })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('system') }, { surfaceOp: 'append' })
    for (let index = 0; index < 8; index += 1) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `${index}: ${historyText}` }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    const nodes = session.surface.nodes.slice(1)
    const agent = { session, options: { provider: 'test', model: 'large' } } as Agent
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 100 })
    const result = await engine.compactRegion(nodes[0]!, nodes.at(-1)!, agent)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.filter(message => message.role !== 'system')).toHaveLength(2)
    expect(result.shadowedSeqs).toEqual(nodes.slice(0, 1))
    expect(session.surface.nodes.slice(2)).toEqual([...nodes.slice(1)])
  })

  it.each([
    { contextWindow: 3_000, configuredMaxTokens: 8_192, expectedMaxTokens: null },
    { contextWindow: 4_096, configuredMaxTokens: 8_192, expectedMaxTokens: null },
    { contextWindow: 10_000, configuredMaxTokens: 8_192, expectedMaxTokens: 1_000 },
    { contextWindow: 32_768, configuredMaxTokens: 8_192, expectedMaxTokens: 3_276 },
    { contextWindow: 100_000, configuredMaxTokens: 8_192, expectedMaxTokens: 8_192 },
  ])('caps the summary completion budget to the resolved input window: $contextWindow', async ({
    contextWindow,
    configuredMaxTokens,
    expectedMaxTokens,
  }) => {
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    const calls: Array<{ messages: RequestMessage[]; maxTokens?: number }> = []
    class BudgetAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: model,
          context: { contextWindow },
        })
      }
      override async * stream(options: { messages: readonly RequestMessage[]; maxTokens?: number }): AsyncIterable<StreamChunk> {
        calls.push({ messages: [...options.messages], ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens } })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checkpoint' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['budget'], new BudgetAdapter())
    const session = Session.create(SessionId(`summary-budget-${contextWindow}`))
    session.append('request/header', {
      header: { config: { provider: 'budget', model: 'selected' } },
      reason: 'initial',
    })
    session.append('turn/start', { turn: 1 })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('system') }, { surfaceOp: 'append' })
    for (let index = 0; index < 8; index += 1) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `${index}: summary budget fact `.repeat(12) }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    const nodes = session.surface.nodes.slice(1)
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: configuredMaxTokens })
    const operation = engine.compactRegion(nodes[0]!, nodes.at(-1)!, { session, options: {} } as Agent)
    if (expectedMaxTokens === null) {
      await expect(operation).rejects.toThrow(/leaving no summarization input budget/)
      expect(calls).toHaveLength(0)
      return
    }
    await operation
    expect(calls).toHaveLength(1)
    expect(calls[0]?.maxTokens).toBe(expectedMaxTokens)
  })

  it('fails before sending when headroom and completion exhaust the summary window', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    const calls: number[] = []
    class TightAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 10 } })
      }
      override async * stream(): AsyncIterable<StreamChunk> {
        calls.push(1)
        throw new Error('must not send')
      }
    }
    ctx.llm.registerAdapter(['tight'], new TightAdapter())
    const session = Session.create(SessionId('summary-tight-window'))
    session.append('request/header', {
      header: { config: { provider: 'tight', model: 'small' } },
      reason: 'initial',
    })
    session.append('turn/start', { turn: 1 })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('system') }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'history' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const nodes = session.surface.nodes.slice(1)
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 8, headroomTokens: 10 })
    await expect(engine.compactRegion(nodes[0]!, nodes.at(-1)!, { session, options: {} } as Agent))
      .rejects.toThrow(/leaving no summarization input budget/)
    expect(calls).toHaveLength(0)
  })

  it.each([8, 9])('halves complete prefixes until one fits and preserves the excluded suffix: %s units', async (count) => {
    const h = harness(Array.from({ length: count }, () => 'user'))
    h.summarize.mockImplementation(async (input) => {
      if (sourceCount(input) > 2) throw overflow()
      return summary()
    })
    const result = await h.run(undefined, 'current-turn')
    expect(h.requests.map(sourceCount)).toEqual(count === 8 ? [8, 4, 2] : [9, 5, 3, 2])
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 2))
    expect(h.session.surface.nodes.slice(2)).toEqual([...h.selected.slice(2), h.tail.seq])
    expect(h.session.surface.nodes[0]).toBe(h.head.seq)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
  })

  it('counts a tool-call message and all its results as one indivisible unit', async () => {
    const h = harness(['tools', 'user', 'user', 'user'])
    h.summarize.mockRejectedValueOnce(overflow()).mockResolvedValue(summary())
    const result = await h.run(undefined, 'current-turn')
    expect(h.requests.map(sourceCount)).toEqual([6, 4])
    expect(h.requests[1]?.messages.map(message => message.role)).toEqual(['system', 'assistant', 'tool', 'tool', 'user'])
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 4))
    expect(h.session.surface.nodes.slice(2)).toEqual([...h.selected.slice(4), h.tail.seq])
  })

  it('retries a tiny max-tokens summary only by shortening the selected prefix', async () => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    const calls: number[] = []
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
      override async * stream(options: { messages: readonly RequestMessage[] }): AsyncIterable<StreamChunk> {
        calls.push(options.messages.length)
        if (calls.length === 1) {
          yield { type: 'usage', usage: { inputTokens: 180_000, outputTokens: 1, totalTokens: 180_001 } }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'smaller checkpoint' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 64_000 })
    const result = await engine.compactRegion(h.selected[0]!, h.selected.at(-1)!, {
      session: h.session, options: { provider: 'test', model: 'test' },
    } as Agent)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toBeLessThan(calls[0]!)
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 4))
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
  })

  it('halves complete prefixes when a default summary reaches its output cap', async () => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    h.summarize.mockImplementation(async (input) => {
      if (sourceCount(input) > 2) throw summaryCap()
      return summary()
    })
    const result = await h.run()
    expect(h.requests.map(sourceCount)).toEqual([8, 4, 2])
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 2))
    expect(h.session.surface.nodes.slice(2)).toEqual([...h.selected.slice(2), h.tail.seq])
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
  })

  it('retries a missing-usage max-tokens summary through the default summarizer', async () => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    const calls: number[] = []
    ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
      override async * stream(options: { messages: readonly RequestMessage[] }): AsyncIterable<StreamChunk> {
        calls.push(options.messages.length)
        if (calls.length === 1) {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'smaller checkpoint' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 64_000 })
    const result = await engine.compactRegion(h.selected[0]!, h.selected.at(-1)!, {
      session: h.session, options: { provider: 'test', model: 'test' },
    } as Agent)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toBeLessThan(calls[0]!)
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 4))
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
  })

  it('retains the output-cap error after exhausting complete prefixes', async () => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    const error = summaryCap()
    h.summarize.mockRejectedValue(error)
    const original = [...h.session.surface.nodes]
    await expect(h.run()).rejects.toBe(error)
    expect(h.requests.map(sourceCount)).toEqual([8, 4, 2, 1])
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('does not retry when a tiny max-tokens summary leaves one indivisible unit', async () => {
    const h = harness(['user'])
    const ctx = new Context()
    contexts.push(ctx)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(LlmRuntime)
    new TokenMeter(ctx)
    const calls: number[] = []
    ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
      override async * stream(options: { messages: readonly RequestMessage[] }): AsyncIterable<StreamChunk> {
        calls.push(options.messages.length)
        yield { type: 'usage', usage: { inputTokens: 180_000, outputTokens: 1, totalTokens: 180_001 } }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      }
    }())
    const engine = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 64_000 })
    await expect(engine.compactRegion(h.selected[0]!, h.selected.at(-1)!, {
      session: h.session, options: { provider: 'test', model: 'test' },
    } as Agent)).rejects.toMatchObject({ code: CONTEXT_WINDOW_EXCEEDED_CODE })
    expect(calls).toHaveLength(1)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it.each(['user', 'tools'] as const)('stops at one indivisible %s unit without committing a checkpoint', async (unit) => {
    const h = harness([unit])
    const error = overflow()
    h.summarize.mockRejectedValue(error)
    const original = [...h.session.surface.nodes]
    await expect(h.run()).rejects.toBe(error)
    expect(h.summarize).toHaveBeenCalledTimes(1)
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('exhausts progressively smaller prefixes when even the first unit overflows', async () => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    const error = overflow()
    h.summarize.mockRejectedValue(error)
    const original = [...h.session.surface.nodes]
    await expect(h.run()).rejects.toBe(error)
    expect(h.requests.map(sourceCount)).toEqual([8, 4, 2, 1])
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('bounds the summary request before sending and preserves the unselected suffix', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    let fullInput: SummarizationInput | undefined
    h.summarize.mockImplementation(async (input) => {
      fullInput = input
      return summary()
    })
    const result = await h.run()
    expect(fullInput?.messages.filter(message => message.role !== 'system')).toHaveLength(4)
    expect(result.shadowedSeqs).toEqual(h.selected)
  })

  it('selects a smaller complete prefix before sending an oversized summary', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    h.summarize.mockResolvedValue(summary())
    const fullInput: SummarizationInput = {
      messages: [
        createSystemMessage(historyText),
        ...Array.from({ length: 4 }, (_, index) => createUserMessage({
          content: [{ type: 'text', text: `${index}: ${historyText}` }],
          source: { kind: 'user' },
        })),
      ],
    }
    const result = await h.run(undefined, 'current-turn', estimateSummarizationInput(fullInput) - 1)
    expect(h.requests.map(sourceCount)).toEqual([2])
    expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 2))
    expect(h.session.surface.nodes.slice(2)).toEqual([...h.selected.slice(2), h.tail.seq])
  })

  it('fails before sending when one indivisible unit exceeds the input budget', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    const original = [...h.session.surface.nodes]
    await expect(h.run(undefined, 'current-turn', 1)).rejects.toThrow('one indivisible unit')
    expect(h.summarize).not.toHaveBeenCalled()
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it.each([
    new LlmError('credentials expired', 'AUTH'),
    new LlmError('provider unavailable', 'SERVER'),
    new LlmError('summary truncated', 'MAX_TOKENS'),
    Object.assign(new Error('unclassified failure'), { code: CONTEXT_WINDOW_EXCEEDED_CODE }),
  ])('does not shorten for other failures: %s', async (error) => {
    const h = harness(['user', 'user', 'user', 'user'])
    h.summarize.mockRejectedValue(error)
    await expect(h.run()).rejects.toBe(error)
    expect(h.summarize).toHaveBeenCalledTimes(1)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('does not retry or invoke recovery after cancellation', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    const controller = new AbortController()
    const error = overflow()
    h.summarize.mockImplementation(async () => { controller.abort('cancelled'); throw error })
    await expect(h.run(controller.signal)).rejects.toBe(error)
    expect(h.summarize).toHaveBeenCalledTimes(1)
    expect(h.recover).not.toHaveBeenCalled()
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('rejects a changed surface before considering a smaller selection', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    h.summarize.mockImplementation(async () => {
      h.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'concurrent input' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      throw overflow()
    })
    await expect(h.run()).rejects.toThrow('session surface changed during summarization')
    expect(h.summarize).toHaveBeenCalledTimes(1)
    expect(h.recover).not.toHaveBeenCalled()
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it.each(['manual', 'automatic'] as const)('retains %s stability rules when the excluded suffix changes after shortening', async (mode) => {
    const h = harness(Array.from({ length: 8 }, () => 'user'))
    if (mode === 'manual') h.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const replaced = h.selected[6]
    if (replaced === undefined) throw new Error('fixture needs a suffix node')
    let replacement = replaced
    h.summarize.mockRejectedValueOnce(overflow()).mockImplementation(async () => {
      replacement = h.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Updated excluded suffix' }], source: { kind: 'user' },
      }), {
        surfaceOp: { op: 'replace', startSeq: replaced, endSeq: replaced }, sourceEventSeqs: [replaced],
      }).seq
      return summary()
    })
    const operation = h.run(undefined, mode === 'manual' ? null : 'current-turn')
    if (mode === 'manual') {
      const result = await operation
      expect(result.shadowedSeqs).toEqual(h.selected.slice(0, 4))
      expect(h.session.surface.nodes.slice(2)).toEqual([
        ...h.selected.slice(4, 6), replacement, ...h.selected.slice(7), h.tail.seq,
      ])
      expect(h.session.snapshotEvents().find(event => event.type === 'compaction/start')?.data).toMatchObject({ turn: null })
      expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
    } else {
      await expect(operation).rejects.toThrow('session surface changed during summarization')
      expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
    }
    expect(h.requests.map(sourceCount)).toEqual([8, 4])
  })

  it('allows a registered durable repair to retain the entire selection', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    h.summarize.mockRejectedValueOnce(overflow()).mockResolvedValue(summary())
    h.recover.mockImplementationOnce(() => {
      h.session.append('system/message', {
        turn: 1, step: 1, message: createSystemMessage('Reduced system input'),
      }, { surfaceOp: { op: 'replace', startSeq: h.head.seq, endSeq: h.head.seq }, sourceEventSeqs: [h.head.seq] })
      return true
    })
    const result = await h.run()
    expect(h.requests.map(sourceCount)).toEqual([4, 4])
    expect(h.requests[1]?.messages[0]?.content).toEqual([{ type: 'text', text: 'Reduced system input' }])
    expect(result.shadowedSeqs).toEqual(h.selected)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
  })

  it('preserves the original surface if a smaller summary fails for another reason', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    const error = new LlmError('provider unavailable', 'SERVER')
    h.summarize.mockRejectedValueOnce(overflow()).mockRejectedValue(error)
    const original = [...h.session.surface.nodes]
    await expect(h.run()).rejects.toBe(error)
    expect(h.requests.map(sourceCount)).toEqual([4, 2])
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })

  it('compares the checkpoint with the smaller source span before committing', async () => {
    const h = harness(['user', 'user', 'user', 'user'])
    h.summarize.mockRejectedValueOnce(overflow()).mockResolvedValue(summary(historyText.repeat(3)))
    const original = [...h.session.surface.nodes]
    await expect(h.run()).rejects.toThrow('summary is not smaller than the shadowed content')
    expect(h.requests.map(sourceCount)).toEqual([4, 2])
    expect(h.session.surface.nodes).toEqual(original)
    expect(compactionTypes(h.session)).toEqual(['compaction/start', 'compaction/end'])
  })
})
