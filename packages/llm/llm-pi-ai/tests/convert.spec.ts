import { describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId } from '@mutantcat/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment } from '@mutantcat/dsh-attachment'
import { createToolResultMessage, createUserMessage, ToolCallId, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, createMessage } from '@mutantcat/dsh-llm'
import type { ContentBlock, StreamChunk } from '@mutantcat/dsh-llm'
import type { AssistantMessage, AssistantMessageEvent, ProviderResponse, Usage } from '@earendil-works/pi-ai'
import { transformMessages } from '@earendil-works/pi-ai/api/transform-messages'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { toPiContext } from '../src/context.ts'
import { toPiReplayState } from '../src/replay.ts'
import { mapStopReason, mapUsage, toStreamChunks } from '../src/stream.ts'

function usage(input = 0, output = 0, cacheRead = 0, cacheWrite = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    usage: usage(),
    stopReason: 'stop',
    timestamp: 0,
    ...overrides,
  }
}

async function* feed(...events: AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const event of events) yield event
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function requestVersion(ref: ImageAttachmentRef): RequestImageAttachment {
  return {
    variantId: ImageVariantId(`sha256:${'e'.repeat(64)}`),
    attachment: ref,
    data: Uint8Array.of(1, 2, 3),
    mediaType: ref.mediaType,
    bytes: 3,
    width: ref.width,
    height: ref.height,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: true,
  }
}

function attachmentStore(readImageRequest: (
  ref: ImageAttachmentRef,
  policy: ImageRequestTarget,
  signal?: AbortSignal,
) => Promise<RequestImageAttachment>): AttachmentStore {
  return { readImageRequest, imageHostPath: () => undefined } as unknown as AttachmentStore
}

function imageContext(attachments: AttachmentStore) {
  return { attachments, resolveImageAccess: () => undefined }
}

describe('toPiContext', () => {
  it('maps system prompt, user text, and tools', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      system: 'be helpful',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'test' },
      })],
      tools: [{ name: 'f', description: 'F', parameters: { type: 'object', properties: {} } }],
    })
    expect(context.systemPrompt).toBe('be helpful')
    expect(context.messages).toEqual([{ role: 'user', content: 'hi', timestamp: 0 }])
    expect(context.tools).toEqual([
      { name: 'f', description: 'F', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('omits empty tools and absent system prompt', () => {
    const context = toPiContext({ provider: 'deepseek', model: 'm', messages: [], tools: [] })
    expect(context.systemPrompt).toBeUndefined()
    expect(context.tools).toBeUndefined()
  })

  it('resolves durable image references into native pi-ai image content', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImageRequest = vi.fn((value: ImageAttachmentRef, _target: ImageRequestTarget) => (
      Promise.resolve(requestVersion(value))
    ))
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'describe' }, { type: 'image', attachment }],
        source: { kind: 'test' },
      })],
    }, imageContext(attachmentStore(readImageRequest)))

    expect(readImageRequest).toHaveBeenCalledWith(
      attachment,
      { width: 1, height: 1, maxBytes: 1024 * 1024 },
      undefined,
    )
    expect(context.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'text', text: expect.stringContaining(`Image ${attachment.attachmentId}`) as string },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ],
      timestamp: 0,
    })
  })

  it('converts a tool message with text and images on the image path', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImageRequest = vi.fn((value: ImageAttachmentRef, _target: ImageRequestTarget) => (
      Promise.resolve(requestVersion(value))
    ))
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createToolResultMessage({
        callId: ToolCallId('outer'),
        content: [
          { type: 'text', text: 'before' },
          { type: 'text', text: 'middle' },
          { type: 'image', attachment },
          { type: 'text', text: 'after' },
        ],
        isError: false,
      })],
    }, imageContext(attachmentStore(readImageRequest)))

    expect(context.messages).toEqual([{
      role: 'toolResult',
      toolCallId: 'outer',
      toolName: 'unknown',
      content: [
        { type: 'text', text: 'before' },
        { type: 'text', text: 'middle' },
        { type: 'text', text: expect.stringContaining(`Image ${attachment.attachmentId}`) as string },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
        { type: 'text', text: 'after' },
      ],
      isError: false,
      timestamp: 0,
    }])
  })

  it('rejects structured image history when no durable resolver is supplied', () => {
    expect(() => toPiContext({
      provider: 'openai', model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
            mediaType: 'image/png', bytes: 1, width: 1, height: 1,
          },
        }],
        source: { kind: 'test' },
      })],
    })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CONTENT' }))
  })

  it('maps assistant text/reasoning/tool-call blocks', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hmm' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.role).toBe('assistant')
    expect(message.stopReason).toBe('toolUse')
    expect(message.content).toEqual([
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'calling' },
      { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
    ])
  })

  it('marks tool-call-free assistant messages with stopReason stop', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant', content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).stopReason).toBe('stop')
  })

  it('preserves provider and model for foreign assistant messages without replay state', () => {
    const context = toPiContext({
      provider: 'openai',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'deepseek', model: 'old-model' },
      })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'old-model',
    })
  })

  it('parses malformed tool-call arguments to {}', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{broken' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.content[0]).toEqual({ type: 'toolCall', id: 'c1', name: 'f', arguments: {} })
  })

  it('parses non-object argument JSON (arrays, scalars) to {}', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '[1,2]' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content[0]).toMatchObject({ arguments: {} })
  })

  it('recovers toolName for tool results from the preceding assistant call', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'get_weather', arguments: '{}' }],
          source: { kind: 'model', provider: 'deepseek', model: 'm' },
        }),
        createToolResultMessage({
          callId: ToolCallId('c1'),
          content: [
            { type: 'text', text: 'Sunny' },
            { type: 'text', text: '!' },
            { type: 'chart', data: 'ignored' } as unknown as ContentBlock,
          ],
          isError: false,
        }),
      ],
    })
    expect(context.messages[1]).toEqual({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'get_weather',
      content: [{ type: 'text', text: 'Sunny!' }],
      isError: false,
      timestamp: 0,
    })
  })

  it('labels unmatched tool results with toolName unknown and keeps isError', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createToolResultMessage({ callId: ToolCallId('zz'), content: [], isError: true })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'toolResult',
      toolName: 'unknown',
      isError: true,
      content: [{ type: 'text', text: '(no output)' }],
    })
  })

  it('splits mixed user text + tool results and lifts a leading system message into systemPrompt', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [
        createMessage({
          role: 'system', content: [{ type: 'text', text: 'rule' }],
          source: { kind: 'system-prompt' },
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'note' }],
          source: { kind: 'model', provider: 'deepseek', model: 'm' },
        }),
        createToolResultMessage({
          callId: ToolCallId('c1'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      ],
    })
    expect(context.systemPrompt).toBe('rule')
    expect(context.messages.map(message => message.role)).toEqual(['user', 'toolResult'])
  })

  it('skips plugin-added (unknown) blocks in assistant content', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'chart', data: 'x' } as unknown as ContentBlock,
          { type: 'text', text: 'visible' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content).toEqual([{ type: 'text', text: 'visible' }])
  })

  it('recombines durable content with pi-ai replay metadata across target providers and models', () => {
    const state = toPiReplayState(assistant({
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      responseModel: 'gpt-5-2026-01-01',
      responseId: 'resp_123',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'think-sig', redacted: true },
        { type: 'text', text: 'calling', textSignature: 'text-sig' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 }, thoughtSignature: 'tool-sig' },
      ],
    }))
    const context = toPiContext({
      provider: 'anthropic',
      model: 'claude-next',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'openai', model: 'gpt-5', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      responseModel: 'gpt-5-2026-01-01',
      responseId: 'resp_123',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'think-sig', redacted: true },
        { type: 'text', text: 'calling', textSignature: 'text-sig' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 }, thoughtSignature: 'tool-sig' },
      ],
    })
  })

  it.each(['high', ''])('preserves provider thinking level %j through durable projection and replay', (providerThinkingLevel) => {
    const state = toPiReplayState(assistant({
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-5',
      providerThinkingLevel,
      content: [{ type: 'text', text: 'done' }],
    }))
    expect(state).toEqual({
      response: {
        kind: 'pi-ai',
        version: 2,
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-opus-5',
        providerThinkingLevel,
        stopReason: 'stop',
      },
      blocks: [{ type: 'text' }],
    })
    const replayState: unknown = JSON.parse(JSON.stringify(state))
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'anthropic',
      model: 'claude-opus-5',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'anthropic', model: 'claude-opus-5', replayState },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      api: 'anthropic-messages',
      providerThinkingLevel,
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).not.toHaveBeenCalled()
  })

  it('replays all native block kinds when optional metadata is absent', () => {
    const state = toPiReplayState(assistant({
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    }))
    const context = toPiContext({
      provider: 'deepseek',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    })
    expect(context.messages[0]).not.toHaveProperty('responseModel')
    expect(context.messages[0]).not.toHaveProperty('responseId')
    expect(state.response).not.toHaveProperty('providerThinkingLevel')
    expect(context.messages[0]).not.toHaveProperty('providerThinkingLevel')
  })

  it('degrades unsupported replay-state versions to provider-neutral history', () => {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{
            provider: 'deepseek',
            model: 'old',
            replayState: { response: { kind: 'pi-ai', version: 3 }, blocks: [] },
          },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'old',
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('unsupported version 3'))
  })

  it('degrades the flat pre-envelope replay state a legacy session log carries', () => {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            replayState: {
              kind: 'pi-ai',
              version: 1,
              api: 'openai-completions',
              provider: 'deepseek',
              model: 'deepseek-v4-flash',
              stopReason: 'stop',
              blocks: [{ type: 'text' }],
            },
          },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({ role: 'assistant', api: 'dsh-foreign' })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('expected a response object'))
  })

  it('degrades replay metadata whose blocks do not match the durable content', () => {
    const onDegrade = vi.fn()
    const state = toPiReplayState(assistant({ content: [{ type: 'text', text: 'done' }] }))
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      content: [{ type: 'thinking', thinking: 'done' }],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('block 0 does not match assistant content'))
  })

  it('degrades replay metadata whose block count differs from durable content', () => {
    const onDegrade = vi.fn()
    const state = toPiReplayState(assistant())
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      content: [{ type: 'text', text: 'done' }],
      stopReason: 'stop',
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('block count does not match assistant content'))
  })

  const validResponse = {
    kind: 'pi-ai',
    version: 2,
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    stopReason: 'stop',
  }
  const validReplay = { response: validResponse, blocks: [{ type: 'text' }] }

  /** Convert with the given state and assert the message degraded to foreign with the given reason. */
  function expectDegraded(replayState: unknown, message: string): void {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'next-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining(message))
  }

  it.each([
    ['provider', { ...validReplay, response: { ...validResponse, provider: 'openai' } }],
    ['model', { ...validReplay, response: { ...validResponse, model: 'deepseek-v4-pro' } }],
  ])('degrades replay metadata whose %s differs from assistant source', (field, replayState) => {
    expectDegraded(replayState, `${field} does not match assistant source`)
  })

  it.each([
    ['number state', 1, 'expected a replay envelope'],
    ['null state', null, 'expected a replay envelope'],
    ['array state', [], 'expected a replay envelope'],
    ['missing response', { blocks: [] }, 'expected a response object'],
    ['array response', { ...validReplay, response: [] }, 'expected a response object'],
    ['unknown kind', { ...validReplay, response: { ...validResponse, kind: 'other' } }, 'unknown state kind'],
    ['non-string api', { ...validReplay, response: { ...validResponse, api: 1 } }, 'api must be a non-empty string'],
    ['empty provider', { ...validReplay, response: { ...validResponse, provider: '' } }, 'provider must be a non-empty string'],
    ['missing model', { ...validReplay, response: { ...validResponse, model: undefined } }, 'model must be a non-empty string'],
    ['unknown stop reason', { ...validReplay, response: { ...validResponse, stopReason: 'pause' } }, 'unknown stopReason'],
    ['non-string response model', { ...validReplay, response: { ...validResponse, responseModel: 1 } }, 'responseModel must be a string'],
    ['non-string response id', { ...validReplay, response: { ...validResponse, responseId: 1 } }, 'responseId must be a string'],
    ['non-string provider thinking level', { ...validReplay, response: { ...validResponse, providerThinkingLevel: 1 } }, 'providerThinkingLevel must be a string'],
    ['null provider thinking level', { ...validReplay, response: { ...validResponse, providerThinkingLevel: null } }, 'providerThinkingLevel must be a string'],
    ['missing blocks', { response: validResponse }, 'blocks must be an array'],
    ['non-array blocks', { ...validReplay, blocks: 'text' }, 'blocks must be an array'],
    ['number block', { ...validReplay, blocks: [1] }, 'block 0 must be an object'],
    ['null block', { ...validReplay, blocks: [null] }, 'block 0 must be an object'],
    ['array block', { ...validReplay, blocks: [[]] }, 'block 0 must be an object'],
    ['unknown block type', { ...validReplay, blocks: [{ type: 'audio' }] }, 'block 0 has an unknown type'],
    ['non-string signature', { ...validReplay, blocks: [{ type: 'text', textSignature: 1 }] }, 'textSignature must be a string'],
    ['non-boolean redaction', { ...validReplay, blocks: [{ type: 'reasoning', redacted: 'yes' }] }, 'redacted must be boolean'],
  ])('degrades malformed replay state: %s', (_name, replayState, message) => {
    expectDegraded(replayState, message)
  })
})

describe('toStreamChunks', () => {
  it.each([
    ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    ['claude-fable-5', 'claude-opus-5'],
    ['claude-opus-5', 'claude-opus-5'],
  ])('replays Anthropic request %s with native response model %s', async (requestedModel, returnedModel) => {
    const native = assistant({
      api: 'anthropic-messages', provider: 'anthropic', model: returnedModel,
      providerThinkingLevel: 'high',
      content: [{ type: 'thinking', thinking: 'reason', thinkingSignature: 'signed' }],
    })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'done', reason: 'stop', message: native },
    ), undefined, undefined, requestedModel))
    const finish = chunks.find(chunk => chunk.type === 'finish')
    const replayState: unknown = JSON.parse(JSON.stringify(finish?.replayState))
    expect(replayState).toMatchObject({ response: { model: requestedModel } })
    if (requestedModel !== returnedModel) {
      expect(replayState).toMatchObject({ response: { responseModel: returnedModel } })
    }
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'anthropic', model: requestedModel,
      messages: [createMessage({
        role: 'assistant', content: [{ type: 'reasoning', text: 'reason' }],
        source: { kind: 'model', provider: 'anthropic', model: requestedModel, replayState },
      })],
    }, undefined, onDegrade)
    expect(onDegrade).not.toHaveBeenCalled()
    expect(context.messages[0]).toMatchObject({
      api: 'anthropic-messages', model: returnedModel, providerThinkingLevel: 'high',
      content: native.content,
    })
    const catalog = getBuiltinModels('anthropic')
    const requested = catalog.find(model => model.id === requestedModel)
    const returned = catalog.find(model => model.id === returnedModel)
    if (requested === undefined || returned === undefined) throw new Error('missing Anthropic catalog model')
    expect(transformMessages(context.messages, returned)[0]).toMatchObject({ content: native.content })
    expect(transformMessages(context.messages, requested)[0]).toMatchObject({
      content: requestedModel === returnedModel ? native.content : [],
    })
  })

  const partialWithToolCall = assistant({
    content: [{ type: 'toolCall', id: 'call-1', name: 'f', arguments: {} }],
  })

  it('maps text events to text blocks', async () => {
    const done = assistant({ content: [{ type: 'text', text: 'hi' }], usage: usage(3, 2) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'start', partial: assistant() },
      { type: 'text_start', contentIndex: 0, partial: assistant() },
      { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: assistant() },
      { type: 'text_end', contentIndex: 0, content: 'hi', partial: assistant() },
      { type: 'done', reason: 'stop', message: done },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            stopReason: 'stop',
          },
          blocks: [{ type: 'text' }],
        },
      },
    ])
  })

  it('maps thinking events to reasoning blocks', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'thinking_start', contentIndex: 0, partial: assistant() },
      { type: 'thinking_delta', contentIndex: 0, delta: 'mull', partial: assistant() },
      { type: 'thinking_end', contentIndex: 0, content: 'mull', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks.slice(0, 3)).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'mull' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'mull' } },
    ])
  })

  it('maps tool-call events, re-stringifying parsed arguments', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{"a"', partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: ':1}', partial: partialWithToolCall },
      {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call-1', name: 'f', arguments: { a: 1 } },
        partial: partialWithToolCall,
      },
      { type: 'done', reason: 'toolUse', message: assistant({ content: partialWithToolCall.content, stopReason: 'toolUse' }) },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: ':1}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'f', arguments: '{"a":1}' } },
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      {
        type: 'finish',
        reason: { kind: 'tool-calls' },
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            stopReason: 'toolUse',
          },
          blocks: [{ type: 'tool-call' }],
        },
      },
    ])
  })

  it('tolerates toolcall_start with a missing partial entry', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: assistant() },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })

  it('maps error events to error finish chunks (in-stream error style)', async () => {
    const error = assistant({ stopReason: 'error', errorMessage: 'boom', usage: usage(1, 0) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'error', reason: 'error', error },
    )))
    expect(chunks).toEqual([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'PI_AI_ERROR' } } },
    ])
  })

  it('maps aborted error events to aborted finish', async () => {
    const error = assistant({ stopReason: 'aborted' })
    const chunks = await collect(toStreamChunks(feed({ type: 'error', reason: 'aborted', error })))
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } },
    })
  })

  it('rejects a stream that ends without done or error', async () => {
    await expect(collect(toStreamChunks(feed({ type: 'start', partial: assistant() }))))
      .rejects.toThrow(/without done\/error/)
  })

  it('preserves an unknown SDK iterator Error exactly', async () => {
    const original = Object.assign(new Error('SDK transport exploded'), { code: 'ECONNRESET' })
    async function* failedSdkStream(): AsyncGenerator<AssistantMessageEvent> {
      throw original
    }

    await expect(collect(toStreamChunks(failedSdkStream()))).rejects.toBe(original)
  })
})

describe('mapStopReason / mapUsage', () => {
  it.each([
    ['stop', { kind: 'stop' }],
    ['length', { kind: 'max-tokens' }],
    ['toolUse', { kind: 'tool-calls' }],
    ['pending', {
      kind: 'error',
      failure: { message: 'pi-ai stream for model "deepseek-v4-flash" ended pending', code: 'PI_AI_ERROR' },
    }],
    ['deferred', {
      kind: 'error',
      failure: { message: 'pi-ai deferred response for model "deepseek-v4-flash" is not supported', code: 'PI_AI_ERROR' },
    }],
    ['aborted', { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } }],
  ] as const)('maps %s', (stopReason, expected) => {
    expect(mapStopReason(assistant({ stopReason, content: [{ type: 'text', text: 'ok' }] }))).toEqual(expected)
  })

  it('classifies a completed stop with no content as an EMPTY_RESPONSE error', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop' }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "deepseek-v4-flash" returned a completed response with no content',
        code: EMPTY_RESPONSE_CODE,
      },
    })
  })

  it('keeps a thinking-only stop successful (any block counts as content)', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop', content: [{ type: 'thinking', thinking: 'mull' }] })))
      .toEqual({ kind: 'stop' })
  })

  it('defaults the error message when pi-ai omits it', () => {
    expect(mapStopReason(assistant({ stopReason: 'error' })))
      .toEqual({ kind: 'error', failure: { message: 'pi-ai stream error', code: 'PI_AI_ERROR' } })
  })

  it('maps routable HTTP-ish error messages to stable codes', () => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 401: bad key' })))
      .toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: rate limit' })))
      .toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: insufficient_quota' })))
      .toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'OpenAI API error (429): You exceeded your current quota, please check your plan and billing details.',
    }))).toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 500: backend down' })))
      .toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'provider timed out' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'ECONNRESET socket closed' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: input exceeds the model context window limit',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: request too large for model context',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: invalid input: temperature exceeds maximum allowed value',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 413: Payload Too Large' })))
      .toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'Failed to buffer the request body: length limit exceeded',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'vector length limit exceeded',
    }))).toMatchObject({ kind: 'error', failure: { code: 'PI_AI_ERROR' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'upstream_error: upstream SSE stream failed',
    }))).toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'OpenRouter returned an empty response (native_finish_reason: error)',
    }))).toMatchObject({ kind: 'error', failure: { code: EMPTY_RESPONSE_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'Throttling error: Rate exceeded',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
  })

  it.each([
    // The gateway body as the Anthropic SDK renders it: the gateway's own 500 leads.
    ['a gateway 500 relaying an upstream 401', '500 {"error":{"origin":"upstream","message":"upstream returned an error response: User not found.","type":"upstream_error","code":"upstream_response_error","upstream":{"provider":"custom","status":401,"body":{"error":{"type":"<nil>","message":"User not found."},"type":"error"}}}}', 'SERVER'],
    ['a 502 quoting a non-retryable 400', '502 {"error":{"message":"upstream status 400"}}', 'SERVER'],
    ['a 400 quoting a retryable 429', '400 {"error":{"message":"upstream returned 429 Too Many Requests"}}', 'INVALID_REQUEST'],
    ['a 404 quoting a 403', '404 {"error":{"message":"upstream status 403"}}', 'PI_AI_ERROR'],
    ['a leading 401', '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', 'AUTH'],
    ['a leading 429', '429 Too Many Requests: slow down', 'RATE_LIMIT'],
  ] as const)('classifies %s by its leading response status', (_label, errorMessage, code) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
      .toMatchObject({ kind: 'error', failure: { message: errorMessage, code } })
  })

  it.each([
    'other side closed',
    'HTTP2 request did not get a response',
    'WebSocket closed unexpectedly',
    // undici flattens a mid-stream socket drop to this bare word (its SocketError
    // cause is discarded upstream before it reaches us).
    'terminated',
    'Premature close',
    // pi-ai's per-provider throws when the wire closes before the terminal event.
    'Anthropic stream ended before message_stop',
    'OpenAI Responses stream ended before a terminal response event',
    'openrouter stream ended without a terminal event',
    'Stream ended without finish_reason',
  ])('maps pi-ai transport wording %j', (errorMessage) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
  })

  it('uses pi-ai provider-specific overflow classification without losing rate-limit exclusions', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'ThrottlingException: Too many tokens, rate limit reached',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
  })

  it('uses the resolved context window for silent and length-stop overflows', () => {
    // Non-empty content keeps the no-window branch on the successful stop path
    // (an empty stop is EMPTY_RESPONSE, covered above); overflow wins over both.
    const silent = assistant({ stopReason: 'stop', usage: usage(101, 0), content: [{ type: 'text', text: 'x' }] })
    expect(mapStopReason(silent)).toEqual({ kind: 'stop' })
    expect(mapStopReason(silent, 100)).toEqual({
      kind: 'error',
      failure: {
        message: 'pi-ai detected context overflow for model "deepseek-v4-flash"',
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    })

    const truncated = assistant({ stopReason: 'length', usage: usage(80, 0, 19) })
    expect(mapStopReason(truncated)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(truncated, 100)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
  })

  it('treats a short length stop as overflow only when prompt plus desired output exceeds the window', () => {
    const short = assistant({
      stopReason: 'length',
      content: [{ type: 'text', text: 'The' }],
      usage: usage(86, 1),
    })
    expect(mapStopReason(short, 100, 4096)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })

    // Non-overflow, a reached cap, a tool call, and a missing desired cap all
    // stay ordinary output-cap truncations.
    expect(mapStopReason(assistant({
      stopReason: 'length', content: [{ type: 'text', text: 'The' }], usage: usage(40, 1),
    }), 100, 50)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(assistant({
      stopReason: 'length', content: [{ type: 'text', text: 'The' }], usage: usage(86, 17),
    }), 100, 4096)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
    expect(mapStopReason(assistant({
      stopReason: 'length', content: [{ type: 'text', text: 'The' }], usage: usage(86, 4096),
    }), 100, 4096)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(assistant({
      stopReason: 'length',
      content: [{ type: 'toolCall', id: 'call-1', name: 'f', arguments: {} }],
      usage: usage(86, 1),
    }), 100, 4096)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(short, 100)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(short, undefined, 4096)).toEqual({ kind: 'max-tokens' })
  })

  it('classifies the Mac short reasoning stop at high context occupancy as recoverable overflow', () => {
    const tinyThinking = (input: number, output: number, cacheRead = 0) => assistant({
      stopReason: 'length',
      content: [{ type: 'thinking', thinking: 'We' }],
      usage: usage(input, output, cacheRead),
    })
    expect(mapStopReason(tinyThinking(4671, 1, 169152), 250_000, 64_000)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
    expect(mapStopReason(tinyThinking(150_000, 1), 250_000, 64_000)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
    expect(mapStopReason(tinyThinking(150_000, 16), 250_000, 64_000)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
    for (const [message, contextWindow, desiredMaxOutput] of [
      [tinyThinking(149_999, 1), 250_000, 64_000],
      [tinyThinking(150_000, 17), 250_000, 64_000],
      [tinyThinking(150_000, 1), 250_000, 1023],
      [tinyThinking(150_000, 1), undefined, 64_000],
      [tinyThinking(150_000, 1), 250_000, undefined],
    ] as const) {
      expect(mapStopReason(message, contextWindow, desiredMaxOutput)).toEqual({ kind: 'max-tokens' })
    }
  })

  it.each([
    ['MALFORMED_RESPONSE', 'SERVER'],
    ['MALFORMED_FUNCTION_CALL', 'PI_AI_ERROR'],
  ] as const)('classifies Gemini %s without an HTTP response', (rawStopReason, code) => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'Gemini reported a malformed response',
      rawStopReason,
    }))).toMatchObject({ kind: 'error', failure: { code } })
  })

  it('maps cache fields only when nonzero', () => {
    expect(mapUsage(usage(10, 5, 8, 2))).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 25,
      cacheReadTokens: 8,
      cacheWriteTokens: 2,
    })
    expect(mapUsage(usage(10, 5))).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  })

  it.each(['The', 'We'])('treats a tiny %s length stop near a full context as recoverable overflow', (text) => {
    const short = assistant({
      stopReason: 'length',
      content: [{ type: 'text', text }],
      usage: usage(86, 1),
    })
    expect(mapStopReason(short, 100, 4096)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
  })

  describe('with the last HTTP response pi-ai reported', () => {
    const failure = (errorMessage: string, response: ProviderResponse) =>
      mapStopReason(assistant({ stopReason: 'error', errorMessage }), undefined, undefined, response)

    it.each([
      // `openai-responses` puts the status in the middle of the text, so the text alone reads the quoted 401.
      ['an openai-responses 500 relaying an upstream 401', 'gateway API error (500): {"message":"upstream returned an error response: status 401"}', 500, 'SERVER'],
      // Gemini renders the JSON body alone.
      ['a Gemini 500 relaying an upstream 401', '{"error":{"message":"upstream status 401","code":500}}', 500, 'SERVER'],
      ['a 429 the body does not name', '{"error":{"message":"slow down"}}', 429, 'RATE_LIMIT'],
      ['a 403 quoting a 500', 'gateway API error (403): {"message":"upstream status 500"}', 403, 'AUTH'],
      ['a 400 quoting a 429', '{"error":{"message":"upstream returned 429 Too Many Requests"}}', 400, 'INVALID_REQUEST'],
      // pi-ai reads a text that names 413 as a context overflow; this body does not name it.
      ['a 413 the body does not name', '{"error":{"message":"body rejected"}}', 413, 'INVALID_REQUEST'],
      ['a 404 quoting a 403', 'gateway API error (404): {"message":"upstream status 403"}', 404, 'PI_AI_ERROR'],
      ['a 429 whose body reports an exhausted quota', 'gateway API error (429): insufficient_quota', 429, 'QUOTA'],
    ] as const)('classifies %s by the reported status', (_label, errorMessage, status, code) => {
      expect(failure(errorMessage, { status, headers: {} })).toEqual({
        kind: 'error', failure: { message: errorMessage, code, status },
      })
    })

    it.each([
      ['retry-after-ms in milliseconds', { 'retry-after-ms': '1500', 'retry-after': '9' }, 1500],
      ['retry-after in seconds', { 'retry-after': '7' }, 7000],
      ['retry-after as an HTTP date', { 'retry-after': 'Thu, 01 Jan 2099 00:00:10 GMT' }, 10_000],
      ['a non-positive retry-after-ms', { 'retry-after-ms': '0', 'retry-after': '7' }, undefined],
      ['a retry-after in the past', { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' }, undefined],
      ['an unreadable retry-after', { 'retry-after': 'soon' }, undefined],
      ['no retry header', {}, undefined],
    ] as const)('reads %s as the provider retry delay', (_label, headers, providerRetryAfterMs) => {
      vi.useFakeTimers({ now: Date.parse('Thu, 01 Jan 2099 00:00:00 GMT') })
      try {
        expect(failure('429 slow down', { status: 429, headers })).toEqual({
          kind: 'error',
          failure: {
            message: '429 slow down',
            code: 'RATE_LIMIT',
            status: 429,
            ...providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
          },
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      ['request-id', { 'request-id': 'req_anthropic', 'x-request-id': 'req_other' }, 'req_anthropic'],
      ['x-request-id', { 'x-request-id': 'req_openai' }, 'req_openai'],
      ['x-amzn-requestid under its documented capitalization', { 'x-amzn-RequestId': 'req_bedrock' }, 'req_bedrock'],
      ['an empty request-id', { 'request-id': '' }, undefined],
    ] as const)('reads %s as the request identifier', (_label, headers, requestId) => {
      expect(failure('500 down', { status: 500, headers })).toEqual({
        kind: 'error', failure: { message: '500 down', code: 'SERVER', status: 500, ...requestId === undefined ? {} : { requestId } },
      })
    })

    it('keeps only the request identifier of a successful response whose stream then failed', () => {
      expect(failure('terminated: other side closed (UND_ERR_SOCKET)', {
        status: 200,
        headers: { 'x-request-id': 'req_ok', 'retry-after': '7' },
      })).toEqual({
        kind: 'error',
        failure: { message: 'terminated: other side closed (UND_ERR_SOCKET)', code: 'TRANSPORT', requestId: 'req_ok' },
      })
    })

    it.each([
      ['a refused connection', 'Connection error.: connect ECONNREFUSED 127.0.0.1:9', 'TRANSPORT'],
      ['an expired deadline', 'Request timed out.', 'TIMEOUT'],
    ] as const)('reads %s after an earlier error response as the later failure', (_label, errorMessage, code) => {
      // The Anthropic thread fallback resends after a 400; the resend then fails without a response.
      expect(failure(errorMessage, { status: 400, headers: { 'request-id': 'req_first', 'retry-after': '7' } }))
        .toEqual({ kind: 'error', failure: { message: errorMessage, code } })
    })

    it('classifies transport wording that names the reported status by that status', () => {
      const errorMessage = '503 upstream connect error or disconnect/reset before headers. reset reason: connection termination'
      expect(failure(errorMessage, { status: 503, headers: {} }))
        .toEqual({ kind: 'error', failure: { message: errorMessage, code: 'SERVER', status: 503 } })
    })

    it('adds the response facts to an overflow the provider rejected', () => {
      const errorMessage = '413 {"error":{"message":"Request Entity Too Large"}}'
      expect(failure(errorMessage, { status: 413, headers: { 'request-id': 'req_big' } })).toEqual({
        kind: 'error', failure: { message: errorMessage, code: CONTEXT_WINDOW_EXCEEDED_CODE, status: 413, requestId: 'req_big' },
      })
    })

    it('adds nothing to an overflow detected from usage', () => {
      const silent = assistant({ stopReason: 'stop', usage: usage(101, 0), content: [{ type: 'text', text: 'x' }] })
      expect(mapStopReason(silent, 100, undefined, { status: 200, headers: { 'request-id': 'req_ok' } })).toEqual({
        kind: 'error',
        failure: {
          message: 'pi-ai detected context overflow for model "deepseek-v4-flash"',
          code: CONTEXT_WINDOW_EXCEEDED_CODE,
        },
      })
    })

    it('reads the response when the stream ends in an error event', async () => {
      const error = assistant({ stopReason: 'error', errorMessage: 'gateway API error (500): quoted 401', usage: usage(1, 0) })
      const chunks = await collect(toStreamChunks(
        feed({ type: 'error', reason: 'error', error }),
        undefined, undefined, undefined, undefined,
        () => ({ status: 500, headers: { 'x-request-id': 'req_stream' } }),
      ))
      expect(chunks.at(-1)).toEqual({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'gateway API error (500): quoted 401', code: 'SERVER', status: 500, requestId: 'req_stream' },
        },
      })
    })
  })
})

describe('toStreamChunks edge branches', () => {
  it('fails completed tool calls with invalid arguments before any tool can run', async () => {
    const invalid = assistant({ content: [{ type: 'toolCall', id: 'x', name: 'f', arguments: {}, argumentsError: 'invalid JSON object' }] })
    const chunks = collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: invalid },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{', partial: invalid },
      { type: 'toolcall_end', contentIndex: 0, toolCall: invalid.content[0] as Extract<AssistantMessage['content'][number], { type: 'toolCall' }>, partial: invalid },
      { type: 'done', reason: 'toolUse', message: invalid },
    )))
    await expect(chunks).rejects.toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS' })
  })

  it('keeps length-limited tool calls on the assembler discard path', async () => {
    const truncated = assistant({
      stopReason: 'length',
      content: [{ type: 'toolCall', id: 'x', name: 'f', arguments: {}, argumentsError: 'incomplete JSON object' }],
    })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: truncated },
      { type: 'toolcall_end', contentIndex: 0, toolCall: truncated.content[0] as Extract<AssistantMessage['content'][number], { type: 'toolCall' }>, partial: truncated },
      { type: 'done', reason: 'length', message: truncated },
    )))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('omits the name field for tool calls whose partial carried an empty name', async () => {
    const blank = assistant({ content: [{ type: 'toolCall', id: 'x', name: '', arguments: {} }] })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: blank },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: blank },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: 'x', argumentsDelta: '{}' })
  })
})

describe('toStreamChunks defensive branches', () => {
  it('tolerates a toolcall_delta with no preceding toolcall_start', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[0]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })
})
