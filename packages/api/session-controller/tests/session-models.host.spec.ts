/**
 * Session Controller model-directory and selection behavior: dynamic provider grouping,
 * provider-local catalog failures, logged-selection restoration without stale
 * catalog injection, advisory pass-through models, and the prompt-assembly
 * boundary for a running selection change.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import AgentRegistry, { agentEvents } from '@mutantcat/dsh-agent'
import type { Agent, AgentStatus } from '@mutantcat/dsh-agent'
import AttachmentStore from '@mutantcat/dsh-attachment'
import LlmRuntime, { LlmAdapter, ReasoningEffortId } from '@mutantcat/dsh-llm'
import type {
  GenerateOptions, LlmCallConfig, LlmCallConfigAdapterDefaults, LlmModelInfo,
  LlmModelReasoningInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk,
  UserMessage,
} from '@mutantcat/dsh-llm'
import SessionStore, { Session } from '@mutantcat/dsh-session'
import type { SessionId } from '@mutantcat/dsh-session'
import { advisorSettings } from '@mutantcat/dsh-advisor-mode/write'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { ApiSessionAgentController } from '../src/agent.ts'
import { buildModelCatalog } from '../src/catalog.ts'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import { RemoteError } from '@mutantcat/dsh-typert-protocol'
import { createSessionTestRemote } from './test-remote.ts'

function request<P>(payload: P): P {
  return payload
}

let nextRequestId = 1
function promptRequest(
  payload: Omit<SessionPromptRequest, 'requestId'>,
): SessionPromptRequest {
  return {
    ...payload,
    requestId: `models-${String(nextRequestId++)}` as SessionRequestId,
  }
}

class CatalogAdapter extends LlmAdapter {
  constructor(
    private readonly name: string,
    private readonly models: readonly LlmModelInfo[] | Error,
    private readonly reasoning?: LlmModelReasoningInfo,
    private readonly exactError?: Error,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.name }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return this.models instanceof Error
      ? Promise.reject(this.models)
      : Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (this.exactError !== undefined) return Promise.reject(this.exactError)
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...this.reasoning === undefined ? {} : { reasoning: this.reasoning },
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Catalog tests never enter provider streaming.
  }
}

const REASONING: LlmModelReasoningInfo = {
  efforts: [
    { id: ReasoningEffortId('off'), name: 'Off' },
    { id: ReasoningEffortId('high'), name: 'High' },
    { id: ReasoningEffortId('max'), name: 'Max' },
  ],
  defaultEffort: ReasoningEffortId('high'),
}

async function harness(logged?: {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  adapterDefaults?: LlmCallConfigAdapterDefaults
}, durable: boolean | 'no-writer' = true): Promise<{
  ctx: Context
  agent: Agent
  sessionId: SessionId
  detach: Awaited<ReturnType<Context['agents']['register']>>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(AgentRegistry)
  ctx.provide('advisorModeCapability', true)
  if (durable === 'no-writer') {
    ctx.provide('sessionPersistence', { flushSession: async () => false } as never)
  } else if (durable) {
    ctx.provide('sessionPersistence', { flushSession: async () => true } as never)
  }
  ctx.llm.registerAdapter(['deepseek-official'], new CatalogAdapter('DeepSeek', [
    { provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { provider: 'deepseek-official', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: 'Reasoning model' },
  ], REASONING))
  ctx.llm.registerAdapter(['broken'], new CatalogAdapter('Broken Provider', new Error('catalog offline')))
  ctx.llm.registerAdapter(['metadata-broken'], new CatalogAdapter('Metadata Broken', [
    {
      provider: 'metadata-broken',
      id: 'listed',
      name: 'Listed',
      inputModalities: ['text', 'image'],
    },
  ], undefined, new Error('reasoning metadata offline')))
  ctx.llm.registerAdapter(['remote-rejected'], new CatalogAdapter(
    'Remote Rejected',
    [],
    undefined,
    new RemoteError('gateway/internal', 'fixture rejected the selection', {}),
  ))
  ctx.llm.registerAdapter(['empty'], new CatalogAdapter('Empty Provider', []))
  ctx.llm.registerAdapter(['duplicate'], new CatalogAdapter('Duplicate Provider', [
    { provider: 'duplicate', id: 'same', name: 'Same' },
    { provider: 'duplicate', id: 'same', name: 'Same Again' },
  ]))
  const session = ctx.sessions.create()
  if (logged !== undefined) {
    const { adapterDefaults, ...config } = logged
    session.append('request/header', {
      header: { config, ...adapterDefaults === undefined ? {} : { adapterDefaults } },
      reason: 'initial',
    })
  }
  const agent = {
    id: session.id,
    session,
    status: 'running',
    ctx,
    inbox: { nextTurn: [], nextStep: [] },
    // This Agent never runs a turn, so it has no provider wait to cut.
    interruptModelStep: () => false,
  } as unknown as Agent
  const detach = await ctx.agents.register(agent)
  return { ctx, agent, sessionId: session.id, detach }
}

function expectValue<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error('expected successful response')
  return result.value
}

function registerTextOnly(ctx: Context): void {
  ctx.llm.registerAdapter(['text-only'], new class extends CatalogAdapter {
    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'] })
    }
  }('Text Only', []))
}

/** Resolve the Client-visible next selection from durable state and the Host default. */
function currentSelection(ctx: Context, sessionId: SessionId) {
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) throw new Error('expected a live test Session')
  const selection = ctx.sessionProjections.snapshot(session).values.modelSelection?.next
    ?? ctx.agentDefaultModel.currentSelection()
  if (selection === null) throw new Error('expected a model selection')
  return selection
}

describe('Web session model selection', () => {
  it.each(['queue', 'steer'] as const)('admits a %s prompt before resuming a paused turn', async (mode) => {
    const { ctx, agent, sessionId } = await harness()
    try {
      const remote = createSessionTestRemote(ctx, {
        defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
        cwd: '/tmp',
      })
      const calls: string[] = []
      const followup = vi.fn()
      Object.assign(agent, {
        status: 'paused',
        steer: (message: UserMessage) => {
          expect(message.content).toEqual([{ type: 'text', text: 'continue' }])
          calls.push('steer')
        },
        resume: () => { calls.push('resume') },
        followup,
      })
      expectValue(await remote.prompt(promptRequest({
        sessionId, mode, content: [{ type: 'text', text: 'continue' }],
      })))
      expect(calls).toEqual(['steer', 'resume'])
      expect(followup).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('validates an ordered image batch before persisting any member', async () => {
    const { ctx, agent, sessionId } = await harness()
    const validateImage = vi.fn((_input: { data: Uint8Array }) => Promise.resolve())
    const saveImage = vi.fn((input: { data: Uint8Array; mediaType: 'image/png'; name?: string }) => Promise.resolve({
      attachmentId: `att-${String(input.data[0])}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...input.name === undefined ? {} : { name: input.name },
    }))
    const attachments = {
      imageLimits: {
        maxImageBytes: 4,
        maxImagesPerMessage: 2,
        maxMessageImageBytes: 4,
        maxImagePixels: 4,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      },
      validateImage,
      saveImage,
    }
    ctx.provide('attachments', Object.setPrototypeOf(attachments, AttachmentStore.prototype) as never)
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const result = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: [
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==', name: 'first.png' },
        { type: 'text' as const, text: 'compare' },
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'Ag==' },
      ],
    }))
    expect(result.ok).toBe(true)
    expect(validateImage.mock.calls.map(([input]) => [...input.data])).toEqual([[1], [2]])
    expect(saveImage.mock.calls.map(([input]) => [...input.data])).toEqual([[1], [2]])
    expect((followup.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'first.png',
        },
      },
      { type: 'text', text: 'compare' },
      { type: 'image', attachment: { attachmentId: 'att-2', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
    ])

    const denied = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: Array.from({ length: 3 }, () => ({
        type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==',
      })),
    }))
    expect(denied).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'TOO_MANY_IMAGES' } },
    })
    expect(saveImage).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('delivers an admitted image batch through steer with the same ordered content as queue', async () => {
    const { ctx, agent, sessionId } = await harness()
    const attachments = {
      imageLimits: {
        maxImageBytes: 4,
        maxImagesPerMessage: 2,
        maxMessageImageBytes: 4,
        maxImagePixels: 4,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      },
      validateImage: vi.fn(() => Promise.resolve()),
      saveImage: vi.fn((input: { data: Uint8Array; mediaType: 'image/png'; name?: string }) => Promise.resolve({
        attachmentId: `att-${String(input.data[0])}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...input.name === undefined ? {} : { name: input.name },
      })),
    }
    ctx.provide('attachments', Object.setPrototypeOf(attachments, AttachmentStore.prototype) as never)
    const steer = vi.fn()
    const followup = vi.fn()
    Object.assign(agent, { steer, followup })
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const result = await remote.prompt(promptRequest({
      sessionId,
      mode: 'steer' as const,
      content: [
        { type: 'text' as const, text: 'look at this' },
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==', name: 'mid-turn.png' },
      ],
    }))
    expect(result.ok).toBe(true)
    expect(followup).not.toHaveBeenCalled()
    expect((steer.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      { type: 'text', text: 'look at this' },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'mid-turn.png',
        },
      },
    ])
    await ctx.fiber.dispose()
  })

  it('allows a text-only selection while durable or pending images remain available for later models', async () => {
    const { ctx, agent, sessionId } = await harness()
    registerTextOnly(ctx)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const image = {
      type: 'image' as const,
      attachment: { attachmentId: 'att-history', mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 },
    }
    const imageEvent = agent.session.append('user/message', {
      id: 'image-message', role: 'user', source: { kind: 'user' }, content: [image],
    } as never, { surfaceOp: 'append' })
    expect(expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    }))).selected).toEqual({ provider: 'text-only', model: 'plain' })

    agent.session.append('user/message', {
      id: 'summary', role: 'user', source: { kind: 'plugin', plugin: 'compact' },
      content: [{ type: 'text', text: 'image summarized' }],
    } as never, {
      surfaceOp: { op: 'replace', startSeq: imageEvent.seq, endSeq: imageEvent.seq },
      sourceEventSeqs: [imageEvent.seq],
    })
    ;(agent.inbox.nextTurn as UserMessage[]).push({
      id: 'pending-image', role: 'user', source: { kind: 'user' }, content: [image],
    } as never)
    expect(expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    }))).selected).toEqual({ provider: 'text-only', model: 'plain' })
    await ctx.fiber.dispose()
  })

  it('authorizes attachment bytes only when the session event stream references the id', async () => {
    const { ctx, agent, sessionId } = await harness()
    const ref = {
      attachmentId: 'att-authorized', mediaType: 'image/png' as const, bytes: 2, width: 1, height: 1,
    }
    const readImage = vi.fn(() => Promise.resolve({ ref, data: Uint8Array.of(1, 2) }))
    ctx.provide('attachments', { readImage } as never)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    agent.session.append('agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{
        id: 'queued-image', role: 'user', source: { kind: 'user' },
        content: [{ type: 'image', attachment: ref }],
      }],
    } as never)

    const allowed = await remote.attachment(request({
      sessionId, attachmentId: 'att-authorized' as never,
    }))
    expect(allowed).toMatchObject({ ok: true, value: { attachment: ref, data: 'AQI=' } })
    const denied = await remote.attachment(request({
      sessionId, attachmentId: 'att-other' as never,
    }))
    expect(denied).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'ATTACHMENT_NOT_REFERENCED' } },
    })
    expect(readImage).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })
  it('groups successful providers and leaves an unlisted current selection out of the catalog', async () => {
    const { ctx, sessionId } = await harness({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: ReasoningEffortId('max'),
    })
    const remote = createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp' })

    const catalog = expectValue(await remote.modelCatalog())
    expect(currentSelection(ctx, sessionId)).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'max',
    })
    expect(catalog.groups).toEqual([
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: REASONING },
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            description: 'Reasoning model',
            reasoning: REASONING,
          },
        ],
      },
    ])
    expect(catalog.failures).toEqual([
      { id: 'broken', name: 'Broken Provider', message: 'catalog offline' },
      {
        id: 'metadata-broken/listed',
        name: 'Metadata Broken / Listed',
        message: 'reasoning metadata offline',
      },
      {
        id: 'duplicate',
        name: 'Duplicate Provider',
        message: 'adapter returned invalid or duplicate model metadata for provider "duplicate"',
      },
    ])
    await ctx.fiber.dispose()
  })

  it('preserves optional catalog metadata and string provider failures', async () => {
    const { ctx } = await harness()
    ctx.llm.registerAdapter(['plain'], new CatalogAdapter('Plain', [
      { provider: 'plain', id: 'plain-model', name: 'Plain Model' },
    ]))
    ctx.llm.registerAdapter(['described-reasoning'], new CatalogAdapter('Described Reasoning', [
      { provider: 'described-reasoning', id: 'reasoning-model', name: 'Reasoning Model' },
    ], {
      efforts: [{ id: ReasoningEffortId('high'), name: 'High', description: 'More thinking' }],
    }))
    ctx.llm.registerAdapter(['vision'], new class extends CatalogAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: 'Vision Model', inputModalities: ['text', 'image'],
        })
      }
    }('Vision', [{ provider: 'vision', id: 'vision-model', name: 'Vision Model' }]))
    ctx.llm.registerAdapter(['string-failure'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error provider normalization is the scenario.
        return Promise.reject('string catalog failure')
      }
    }('String Failure', []))
    createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const catalog = await buildModelCatalog(ctx)
    expect(catalog.groups).toEqual(expect.arrayContaining([
      { id: 'plain', name: 'Plain', models: [{ id: 'plain-model', name: 'Plain Model' }] },
      {
        id: 'described-reasoning',
        name: 'Described Reasoning',
        models: [{
          id: 'reasoning-model',
          name: 'Reasoning Model',
          reasoning: {
            efforts: [{ id: 'high', name: 'High', description: 'More thinking' }],
          },
        }],
      },
      {
        id: 'vision',
        name: 'Vision',
        models: [{
          id: 'vision-model',
          name: 'Vision Model',
          inputModalities: ['text', 'image'],
        }],
      },
    ]))
    expect(catalog.failures).toContainEqual({
      id: 'string-failure', name: 'String Failure', message: 'string catalog failure',
    })
    await ctx.fiber.dispose()
  })

  it('resolves model metadata concurrently while preserving model order and isolating failures', async () => {
    const { ctx } = await harness()
    const gates = new Map<string, () => void>()
    let active = 0
    let maxActive = 0
    ctx.llm.registerAdapter(['parallel'], new class extends CatalogAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise<void>((resolve) => {
          gates.set(model, resolve)
        })
        active -= 1
        if (model === 'middle') throw new Error('middle metadata offline')
        return { provider, id: model, name: `${model} display` }
      }
    }('Parallel', [
      { provider: 'parallel', id: 'first', name: 'First' },
      { provider: 'parallel', id: 'middle', name: 'Middle' },
      { provider: 'parallel', id: 'last', name: 'Last' },
    ]))
    const release = (model: string): void => {
      const resolve = gates.get(model)
      if (resolve === undefined) throw new Error(`model "${model}" did not start`)
      resolve()
    }

    const pending = buildModelCatalog(ctx, null)
    await vi.waitFor(() => { expect(active).toBe(3) })
    release('last')
    await Promise.resolve()
    release('first')
    await Promise.resolve()
    release('middle')
    const catalog = await pending

    expect(maxActive).toBe(3)
    expect(catalog.groups.find(group => group.id === 'parallel')).toEqual({
      id: 'parallel',
      name: 'Parallel',
      models: [
        { id: 'first', name: 'First' },
        { id: 'last', name: 'Last' },
      ],
    })
    expect(catalog.failures).toContainEqual({
      id: 'parallel/middle',
      name: 'Parallel / Middle',
      message: 'middle metadata offline',
    })
    await ctx.fiber.dispose()
  })

  it('accepts an advisory-unlisted model, rejects an unavailable provider, and switches only after the next assembly', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp' })
    const seed: LlmCallConfig = { provider: 'seed', model: 'seed', temperature: 0.2 }
    const signal = new AbortController().signal

    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

    const selected = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'max',
    })))
    expect(selected.selected).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'max',
    })
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 0, signal }, () => Promise.resolve(seed),
    )).resolves.toEqual(seed)

    expect((await ctx.systemPrompt.assemble()).variables)
      .toMatchObject({ provider: 'deepseek-official', model: 'private-preview' })
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 1, signal }, () => Promise.resolve(seed),
    )).resolves.toMatchObject({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'max',
    })

    const unsupported = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'medium',
    })))
    expect(unsupported.selected).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'high',
    })

    const rejected = await remote.selectModel(request({
      sessionId,
      provider: 'missing',
      model: 'model',
    }))
    expect(rejected).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'no adapter registered for provider "missing"',
        details: { provider: 'missing', model: 'model' },
      },
    })
    expect(await remote.selectModel(request({
      sessionId,
      provider: 'remote-rejected',
      model: 'model',
    }))).toMatchObject({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: 'fixture rejected the selection',
        details: {},
      },
    })
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'private-preview', reasoningEffort: 'high' })
    await ctx.fiber.dispose()
  })

  it.each(['model', 'advisor'] as const)('rejects a %s selection whose Agent is replaced during route resolution', async (operation) => {
    const { ctx, agent, sessionId, detach } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const resolving = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const original = ctx.llm.resolveCallConfig.bind(ctx.llm)
    const resolve = vi.spyOn(ctx.llm, 'resolveCallConfig').mockImplementationOnce(async (config) => {
      resolving.resolve(undefined)
      await release.promise
      return original(config)
    })
    try {
      const pending = operation === 'model'
        ? remote.selectModel({ sessionId, provider: 'deepseek-official', model: 'deepseek-reasoner' })
        : remote.setAdvisorMode({
          sessionId,
          settings: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-reasoner' } },
        })
      await resolving.promise
      await detach()
      release.resolve(undefined)
      expect(await pending).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
      expect(agent.session.snapshotEvents()
        .filter(event => event.type === 'advisor/mode')).toEqual([])
    } finally {
      release.resolve(undefined)
      resolve.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('does not write a late model selection into a replacement Agent with the same id', async () => {
    const { ctx, agent, sessionId, detach } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const resolving = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const original = ctx.llm.resolveCallConfig.bind(ctx.llm)
    const resolve = vi.spyOn(ctx.llm, 'resolveCallConfig').mockImplementationOnce(async (config) => {
      resolving.resolve(undefined)
      await release.promise
      return original(config)
    })
    try {
      const pending = remote.selectModel({
        sessionId, provider: 'deepseek-official', model: 'deepseek-reasoner',
      })
      await resolving.promise
      await detach()
      const replacement = {
        ...agent,
        session: Session.create(sessionId),
      } as unknown as Agent
      const detachReplacement = await ctx.agents.register(replacement)
      try {
        release.resolve(undefined)
        expect(await pending).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
        expect(replacement.session.snapshotEvents()
          .filter(event => event.type === 'model/selection')).toEqual([])
      } finally {
        await detachReplacement()
      }
    } finally {
      release.resolve(undefined)
      resolve.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('ignores deprecated immediate and does not cut the in-flight provider wait', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const interrupt = vi.spyOn(agent, 'interruptModelStep')

    const selected = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
      immediate: true,
    })))

    expect(selected.selected).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'high',
    })
    expect(interrupt).not.toHaveBeenCalled()
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'private-preview', reasoningEffort: 'high' })
    await ctx.fiber.dispose()
  })

  it('does not resume a parked turn when a model selection changes', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    ;(agent as { status: AgentStatus }).status = 'paused'
    const resume = vi.fn()
    ;(agent as { resume: () => void }).resume = resume

    const selected = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
      immediate: true,
    })))

    expect(selected.selected).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'high',
    })
    expect(resume).not.toHaveBeenCalled()
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'private-preview', reasoningEffort: 'high' })
    await ctx.fiber.dispose()
  })

  it('rejects a model selection when the mounted persistence writer reports no active session', async () => {
    const { ctx, agent, sessionId } = await harness(undefined, 'no-writer')
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    expect(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
    }))).toMatchObject({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: expect.stringContaining('no active session durability writer') as string,
      },
    })
    expect(currentSelection(ctx, sessionId)).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'high',
    })
    expect(agent.status).toBe('running')
    await ctx.fiber.dispose()
  })

  it('reports a persistence flush failure without interrupting the active Agent', async () => {
    const { ctx, agent, sessionId } = await harness(undefined, false)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    ctx.provide('sessionPersistence', {
      flushSession: async () => { throw new Error('disk unavailable') },
    } as never)

    expect(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
    }))).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal', message: /disk unavailable/ },
    })
    expect(agent.status).toBe('running')
    await ctx.fiber.dispose()
  })

  it('keeps listener-only durability compatible when no persistence service is mounted', async () => {
    const { ctx, sessionId } = await harness(undefined, false)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    let flushed = 0
    ctx.on('session/flush', () => { flushed += 1 })

    expect(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'private-preview',
    }))).toMatchObject({ ok: true })
    expect(flushed).toBe(1)
    await ctx.fiber.dispose()
  })

  it('persists isolated advisor routes and validates unavailable models', async () => {
    const { ctx, agent, sessionId } = await harness()
    const other = ctx.sessions.create()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const first = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
    }))
    expect(first.settings).toEqual({
      enabled: true,
      model: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(first.settings)
    expect(advisorSettings(ctx.sessionProjections.stateOf(other, 'advisorMode'))).toEqual({ enabled: false })
    expect(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true, model: { provider: 'missing', model: 'advisor' } },
    })).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(first.settings)
    await ctx.fiber.dispose()
  })

  it('requires a durability writer for advisor mode changes', async () => {
    const { ctx, agent, sessionId } = await harness(undefined, false)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    expect(await remote.setAdvisorMode({
      sessionId,
      settings: {
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      },
    })).toMatchObject({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: expect.stringContaining('no session durability listener') as string,
      },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode')))
      .toMatchObject({ enabled: true })
    await ctx.fiber.dispose()
  })

  it('disables a stale advisor route without validating it, and keeps validation while enabling', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const stale = { provider: 'retired', model: 'advisor', reasoningEffort: 'high' }
    const disabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: false, model: stale },
    }))
    expect(disabled.settings).toEqual({ enabled: false, model: stale })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(disabled.settings)

    expect(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true, model: stale },
    })).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(disabled.settings)
    await ctx.fiber.dispose()
  })

  it('drops a stale advisor reasoning effort when re-enabling a model without reasoning', async () => {
    const { ctx, agent, sessionId } = await harness()
    ctx.llm.registerAdapter(['mutantcat'], new CatalogAdapter(
      'Mutantcat',
      [{ provider: 'mutantcat', id: 'super', name: 'Super' }],
    ))
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const stale = { provider: 'mutantcat', model: 'super', reasoningEffort: 'high' }
    const disabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: false, model: stale },
    }))
    expect(disabled.settings).toEqual({ enabled: false, model: stale })

    const enabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true, model: stale },
    }))
    expect(enabled.settings).toEqual({
      enabled: true,
      model: { provider: 'mutantcat', model: 'super' },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(enabled.settings)

    expect(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true, model: { provider: 'missing', model: 'super' } },
    })).toMatchObject({
      ok: false,
      error: { code: 'session/model-unavailable' },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(enabled.settings)
    await ctx.fiber.dispose()
  })

  it('rejects empty advisor route fields even while disabling and keeps the projection unchanged', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const enabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: {
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    }))

    for (const model of [
      { provider: '', model: 'advisor' },
      { provider: 'retired', model: '' },
      { provider: 'retired', model: 'advisor', reasoningEffort: '' },
    ]) {
      expect(await remote.setAdvisorMode({
        sessionId,
        settings: { enabled: false, model },
      })).toMatchObject({
        ok: false,
        error: { code: 'session/model-unavailable', message: 'advisor model route fields must be non-empty' },
      })
      expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(enabled.settings)
    }
    await ctx.fiber.dispose()
  })

  it('preserves a stored advisor route when disabling without a model', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const enabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: {
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    }))
    expect(enabled.settings.model).toBeDefined()
    const disabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: false },
    }))
    expect(disabled.settings).toEqual({ enabled: false, model: enabled.settings.model })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(disabled.settings)
    await ctx.fiber.dispose()
  })

  it('rejects enabling advisor mode without a model and keeps the current projection', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const enabled = expectValue(await remote.setAdvisorMode({
      sessionId,
      settings: {
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    }))

    expect(await remote.setAdvisorMode({
      sessionId,
      settings: { enabled: true },
    })).toMatchObject({
      ok: false,
      error: { code: 'session/model-unavailable', message: 'advisor mode requires a model' },
    })
    expect(advisorSettings(ctx.sessionProjections.stateOf(agent.session, 'advisorMode'))).toEqual(enabled.settings)
    await ctx.fiber.dispose()
  })

  it('reads the latest saved default live for an installed empty session', async () => {
    const { ctx, agent, sessionId } = await harness()
    const otherSession = ctx.sessions.create()
    const otherAgent = {
      id: otherSession.id,
      session: otherSession,
      status: 'idle',
      ctx,
      inbox: { nextTurn: [], nextStep: [] },
      interruptModelStep: () => false,
    } as unknown as Agent
    await ctx.agents.register(otherAgent)
    let stored = { provider: 'deepseek-official', model: 'deepseek-chat' }
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => stored,
      saveDefaultModelSelection: (selection) => { stored = { ...selection } },
      cwd: '/tmp',
    })
    const controller = new ApiSessionAgentController(ctx)

    expect(controller.selectionFor(agent).current)
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(controller.selectionFor(otherAgent).current)
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

    expectValue(await remote.selectModel({
      sessionId, provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
    }))

    expect(stored).toEqual({
      provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
    })
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(expectValue(await remote.selectModel({
      sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
    }))).toEqual({ selected: stored })
    expect(controller.selectionFor(agent).current).toEqual({
      provider: stored.provider, model: stored.model,
      reasoningEffort: 'high',
    })
    expect(controller.selectionFor(otherAgent).current).toEqual(stored)
    await ctx.fiber.dispose()
  })

  it('keeps a session on its logged selection when the Agent default differs', async () => {
    const { ctx, agent, sessionId } = await harness({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    let stored = { provider: 'deepseek-official', model: 'deepseek-chat' }
    createSessionTestRemote(ctx, {
      defaultModelSelection: () => stored,
      cwd: '/tmp',
    })

    stored = { provider: 'duplicate', model: 'same' }
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(new ApiSessionAgentController(ctx).selectionFor(agent).current)
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await ctx.fiber.dispose()
  })

  it('does not reinterpret an adapter-owned reasoning default as an explicit Web selection', async () => {
    const { ctx, agent } = await harness({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: ReasoningEffortId('high'),
      adapterDefaults: { reasoningEffort: true },
    })
    createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'duplicate', model: 'same' }),
      cwd: '/tmp',
    })

    expect(new ApiSessionAgentController(ctx).selectionFor(agent).current)
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await ctx.fiber.dispose()
  })

  it('drops a logged reasoning effort when the model no longer advertises reasoning', async () => {
    const { ctx, agent } = await harness({
      provider: 'mutantcat',
      model: 'super',
      reasoningEffort: ReasoningEffortId('high'),
    })
    ctx.llm.registerAdapter(['mutantcat'], new CatalogAdapter(
      'Mutantcat',
      [{ provider: 'mutantcat', id: 'super', name: 'Super' }],
    ))
    createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'mutantcat', model: 'super' }),
      cwd: '/tmp',
    })
    const controller = new ApiSessionAgentController(ctx)
    controller.selectionFor(agent)
    expect((await ctx.llm.resolveModelInfo('mutantcat', 'super')).reasoning).toBeUndefined()
    await ctx.systemPrompt.assemble()
    const config = await agentEvents(ctx, agent).waterfall(
      'agent/request',
      { turn: 1, step: 0, signal: new AbortController().signal },
      () => Promise.resolve({ provider: 'seed', model: 'seed' }),
    )

    expect(config).toEqual({ provider: 'mutantcat', model: 'super' })
    await expect(ctx.llm.prepareCall(config)).resolves.toMatchObject({
      config: { provider: 'mutantcat', model: 'super' },
    })
    expect(controller.selectionFor(agent).current)
      .toEqual({ provider: 'mutantcat', model: 'super' })
    await ctx.fiber.dispose()
  })

  it('drops a stale selection effort when changing to a model without reasoning', async () => {
    const { ctx, agent, sessionId } = await harness()
    ctx.llm.registerAdapter(['mutantcat'], new CatalogAdapter(
      'Mutantcat',
      [{ provider: 'mutantcat', id: 'super', name: 'Super' }],
    ))
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const selected = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'mutantcat',
      model: 'super',
      reasoningEffort: 'high',
    })))

    expect(selected.selected).toEqual({ provider: 'mutantcat', model: 'super' })
    expect(currentSelection(ctx, sessionId)).toEqual({ provider: 'mutantcat', model: 'super' })
    await ctx.systemPrompt.assemble()
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request',
      { turn: 1, step: 0, signal: new AbortController().signal },
      () => Promise.resolve({ provider: 'seed', model: 'seed' }),
    )).resolves.toEqual({ provider: 'mutantcat', model: 'super' })
    await ctx.fiber.dispose()
  })

  it('drops an unsupported effort without rewriting a selection for another route', async () => {
    const { ctx, agent } = await harness()
    ctx.llm.registerAdapter(['mutantcat'], new CatalogAdapter(
      'Mutantcat',
      [{ provider: 'mutantcat', id: 'super', name: 'Super' }],
    ))
    createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const controller = new ApiSessionAgentController(ctx)
    controller.selectionFor(agent)
    ctx.on('agent/request', async (): Promise<LlmCallConfig> => ({
      provider: 'mutantcat',
      model: 'super',
      reasoningEffort: ReasoningEffortId('high'),
    }))

    const config = await agentEvents(ctx, agent).waterfall(
      'agent/request',
      { turn: 1, step: 0, signal: new AbortController().signal },
      () => Promise.resolve({ provider: 'seed', model: 'seed' }),
    )

    expect(config).toEqual({ provider: 'mutantcat', model: 'super' })
    expect(controller.selectionFor(agent).current)
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await ctx.fiber.dispose()
  })

  it('saves an accepted selection as the default and survives a storage failure', async () => {
    const { ctx, sessionId } = await harness()
    const saved: unknown[] = []
    let reject = false
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      saveDefaultModelSelection: (selection) => {
        saved.push(selection)
        return reject ? Promise.reject(new Error('read-only document')) : Promise.resolve()
      },
      cwd: '/tmp',
    })

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
    })))
    expect(saved).toEqual([
      { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max' },
    ])

    // A refused selection never becomes anyone's default.
    await remote.selectModel(request({ sessionId, provider: 'missing', model: 'model' }))
    expect(saved).toHaveLength(1)

    // Storage failing is not the selection failing: the switch already applies
    // to this session, so the call still succeeds.
    reject = true
    const stillAccepted = expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
    })))
    expect(stillAccepted.selected).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' })
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' })
    await ctx.fiber.dispose()
  })

  it('refuses a prompt no adapter can route, and reports it on the directory', async () => {
    const { ctx, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deleted-gateway', model: 'deleted-model' }),
      cwd: '/tmp',
    })

    // The client disabling its input is an affordance; this method stays
    // callable, so the refusal has to live here.
    const refused = await remote.prompt(promptRequest({
      sessionId, mode: 'queue' as const, content: [{ type: 'text' as const, text: 'hi' }],
    }))
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'session/model-unavailable', details: { provider: 'deleted-gateway', model: 'deleted-model' } },
    })
    const unavailableCatalog = await buildModelCatalog(ctx)
    expect(unavailableCatalog.routableProviders.includes(currentSelection(ctx, sessionId).provider)).toBe(false)

    // An advisory-unlisted model on a live route is NOT this: the route
    // serves it, so the prompt goes through and nothing blocks.
    expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'unlisted-but-served',
    })))
    const catalog = await buildModelCatalog(ctx)
    expect(catalog.routableProviders.includes(currentSelection(ctx, sessionId).provider)).toBe(true)
    expect(catalog.groups.flatMap(group => group.models.map(model => model.id)))
      .not.toContain('unlisted-but-served')
    await ctx.fiber.dispose()
  })

  it('serves a session and its catalog when the stored default names a route that is gone', async () => {
    const { ctx, sessionId } = await harness()
    createSessionTestRemote(ctx, {
      // What a Models-page removal leaves behind: the settings document still
      // names the route the user last picked, and nothing serves it.
      defaultModelSelection: () => ({ provider: 'deleted-gateway', model: 'deleted-model' }),
      cwd: '/tmp',
    })

    const catalog = await buildModelCatalog(ctx)
    // Passed through rather than repaired: matching no group is precisely what
    // makes the composer seat prompt for a selection instead of naming a model
    // the deployment cannot reach.
    expect(currentSelection(ctx, sessionId)).toEqual({ provider: 'deleted-gateway', model: 'deleted-model' })
    expect(catalog.groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`)))
      .not.toContain('deleted-gateway/deleted-model')
    await ctx.fiber.dispose()
  })

  it('answers with no usable model when the deployment configures no default', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => null,
      cwd: '/tmp',
    })

    const refused = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: [{ type: 'text' as const, text: 'hi' }],
    }))
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'no model is configured; choose a provider and model in Settings before sending a message',
        details: { provider: '', model: '' },
      },
    })
    const controller = new ApiSessionAgentController(ctx)
    expect(controller.selectionFor(agent).current).toBeUndefined()
    expect(controller.agentOptions()).toEqual({})
    expect((await buildModelCatalog(ctx)).default).toBeNull()
    await ctx.fiber.dispose()
  })

  it('drops a stale default reasoning effort from the browser catalog while retaining exact metadata failures', async () => {
    const { ctx } = await harness()
    const reasoningWithoutHigh: LlmModelReasoningInfo = {
      efforts: [{ id: ReasoningEffortId('medium'), name: 'Medium' }],
    }
    ctx.llm.registerAdapter(['stale-catalog'], new CatalogAdapter(
      'Stale Catalog',
      [{ provider: 'stale-catalog', id: 'model', name: 'Model' }],
      reasoningWithoutHigh,
    ))
    ctx.llm.registerAdapter(['metadata-offline'], new CatalogAdapter(
      'Metadata Offline',
      [{ provider: 'metadata-offline', id: 'model', name: 'Model' }],
      undefined,
      new Error('metadata offline'),
    ))
    const sanitized = await buildModelCatalog(ctx, {
      provider: 'stale-catalog', model: 'model', reasoningEffort: 'high',
    })
    expect(sanitized.default).toEqual({ provider: 'stale-catalog', model: 'model' })

    const retained = await buildModelCatalog(ctx, {
      provider: 'metadata-offline', model: 'model', reasoningEffort: 'high',
    })
    expect(retained.default).toEqual({
      provider: 'metadata-offline', model: 'model', reasoningEffort: 'high',
    })
    await ctx.fiber.dispose()
  })

  it('rejects an image prompt whose model disappears between admission scheduling and admission', async () => {
    const { ctx, agent, sessionId } = await harness()
    let defaultSelection: { provider: string; model: string } | null = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }
    let enterAdmission: () => void = () => {}
    const admissionEntered = new Promise<void>((resolve) => { enterAdmission = resolve })
    let releaseAdmission: () => void = () => {}
    const admissionReleased = new Promise<void>((resolve) => { releaseAdmission = resolve })
    // The first prompt parks inside admission, so this stub has to exist
    // before the remote installs its default attachments service.
    ctx.provide('attachments', {
      admitPromptContent: async (content: readonly { type: string }[]) => {
        enterAdmission()
        await admissionReleased
        return content
      },
    } as never)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => defaultSelection,
      cwd: '/tmp',
    })
    const followup = vi.fn()
    Object.assign(agent, { followup })
    // Every prompt that clears the route check asks the registry once, so the
    // call count observes where each prompt reached.
    const listProviders = vi.spyOn(ctx.llm, 'listProviders')

    const parked = remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: [{ type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==' }],
    }))
    await admissionEntered
    const queued = remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: [{ type: 'image' as const, mediaType: 'image/png' as const, data: 'Ag==' }],
    }))
    // The second prompt cleared the route check and now waits behind the
    // first inside the admission chain.
    await vi.waitFor(() => { expect(listProviders).toHaveBeenCalledTimes(2) })
    defaultSelection = null
    releaseAdmission()

    expect(await parked).toEqual({ ok: true, value: { accepted: true } })
    expect(await queued).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'no model is configured; choose a provider and model in Settings before sending a message',
        details: { provider: '', model: '' },
      },
    })
    expect(listProviders).toHaveBeenCalledTimes(2)
    expect(followup).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('maps image admission failures and accepts image-capable selections', async () => {
    const { ctx, agent, sessionId } = await harness()
    registerTextOnly(ctx)
    ctx.llm.registerAdapter(['image-capable'], new class extends CatalogAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: model, inputModalities: ['text', 'image'],
        })
      }
    }('Image Capable', []))
    ctx.llm.registerAdapter(['string-error'], new class extends CatalogAdapter {
      override resolveModel(): Promise<LlmResolvedModelInfo> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error provider normalization is the scenario.
        return Promise.reject('string selection failure')
      }
    }('String Error', []))
    let saveMode: 'success' | 'error' | 'remote' = 'success'
    const savedRef = {
      attachmentId: 'saved-image', mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1,
    }
    ctx.provide('attachments', Object.setPrototypeOf({
      saveImages: () => {
        if (saveMode === 'error') return Promise.reject(new Error('image store offline'))
        if (saveMode === 'remote') {
          return Promise.reject(new RemoteError('gateway/internal', 'fixture rejected', {}))
        }
        return Promise.resolve([savedRef])
      },
    }, AttachmentStore.prototype) as never)
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==' }

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    })))
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } },
    })

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'image-capable', model: 'vision',
    })))
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [{ ...image, data: '' }],
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'INVALID_IMAGE_BASE64' } },
    })

    saveMode = 'error'
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    saveMode = 'remote'
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({ ok: false, error: { code: 'gateway/internal', message: 'fixture rejected' } })
    saveMode = 'success'
    expectValue(await remote.prompt(promptRequest({ sessionId, mode: 'queue', content: [image] })))
    expect(followup).toHaveBeenCalledOnce()

    ;(agent.inbox.nextTurn as UserMessage[]).push({
      id: 'pending-image', role: 'user', source: { kind: 'user' },
      content: [{ type: 'image', attachment: savedRef }],
    } as never)
    expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
    })))
    expectValue(await remote.selectModel(request({
      sessionId, provider: 'image-capable', model: 'vision',
    })))
    expect(await remote.selectModel(request({
      sessionId, provider: 'metadata-broken', model: 'broken',
    }))).toMatchObject({
      ok: false, error: { code: 'session/model-unavailable', message: 'reasoning metadata offline' },
    })
    expect(await remote.selectModel(request({
      sessionId, provider: 'string-error', model: 'broken',
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/model-unavailable', message: 'string selection failure' },
    })
    await ctx.fiber.dispose()
  })
})
