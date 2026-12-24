import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import AgentRegistry, { type Agent } from '@mutantcat/dsh-agent'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime, { type ToolRunContext } from '@mutantcat/dsh-tools'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import { createScope, scopeOf } from '@mutantcat/dsh-scope'
import {
  createUserMessage, LlmError, ToolCallId,
  type LlmCallConfig, type ModelModality,
} from '@mutantcat/dsh-llm'
import SubagentRuntime, {
  type SubagentProvider, type SubagentResult, type SubagentRun, type ResolvedSubagentStartRequest,
} from '@mutantcat/dsh-subagent'
import * as Advisor from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const enabledModel: { provider: string; model: string; reasoningEffort?: string } = {
  provider: 'advisor-provider', model: 'advisor-model', reasoningEffort: 'high',
}

function spawnProvider(
  start: SubagentProvider['start'] = async request => ({
    id: request.parent.id,
    localAgent: undefined,
    result: Promise.resolve({ stopReason: 'completed', output: [] }),
    dispose: async () => {},
  }),
): SubagentProvider {
  return {
    name: 'spawn',
    inheritsParentContext: false,
    capabilities: { agentOptions: true, outputSchema: false, depthLimit: false, toolFilter: true, persona: false },
    start,
  }
}

async function mountAdvisor(
  beforeAdvisor?: (ctx: Context) => void,
  scoped = false,
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(AgentRegistry)
  beforeAdvisor?.(ctx)
  let composition: ReturnType<typeof createScope> | undefined
  if (scoped) {
    const key = {}
    await ctx.plugin(Object.assign((pluginCtx: Context) => {
      composition = createScope(pluginCtx, key)
    }, { inject: ['sessions'] }))
  }
  const pluginCtx = composition?.ctx ?? ctx
  const fiber = await pluginCtx.plugin(Advisor)
  return { ctx, fiber, composition, pluginCtx }
}

let nextAgent = 0
async function createAgent(
  ctx: Context,
  options: {
    parent?: Context
    meta?: { origin: 'subagent' }
    seed?: readonly import('@mutantcat/dsh-session').SessionEvent[]
    inheritedEventCount?: number
  } = {},
): Promise<Agent & { detach: () => void }> {
  const session = ctx.sessions.prepare(SessionId(`advisor-parent-${++nextAgent}`), {
    meta: {
      ...options.meta,
      ...(options.inheritedEventCount === undefined ? {} : { isSeeded: true }),
    },
    ...options.seed === undefined ? {} : { seed: options.seed },
    ...options.inheritedEventCount === undefined
      ? {}
      : { inheritedEventCount: SessionLogOffset(options.inheritedEventCount) },
  })
  const agent = { id: session.id, session, options: {} } as unknown as Agent
  const parentScope = options.parent === undefined ? undefined : scopeOf(options.parent)
  const scope = parentScope === undefined
    ? createScope(ctx, agent)
    : createScope(ctx, agent, { parent: parentScope })
  ;(agent as { ctx?: Context }).ctx = scope.ctx
  const sessions = scope.ctx.get('sessions')
  if (sessions === undefined) throw new Error('sessions service unavailable')
  const detachSession = sessions.enter(session)
  const detach = ctx.agents.enter(agent, undefined)
  sessions.announce(session)
  await ctx.agents.announce(agent, 'startup')
  return Object.assign(agent, {
    detach: () => {
      detach()
      detachSession()
    },
  })
}

function executionContext(ctx: Context, withAgent = true) {
  const id = SessionId('advisor-parent')
  const agent = { id, session: Session.create(id), ctx } as unknown as Agent
  const controller = new AbortController()
  const exec = {
    agent: withAgent ? agent : undefined,
    signal: controller.signal,
    callId: ToolCallId('advisor-call'),
    name: 'ask_advisor',
    arguments: { question: 'Which design?' },
    deferContext() {},
    concludeTurn() {},
  } as unknown as ToolRunContext
  return { agent, controller, exec }
}

function image(id: string) {
  return {
    type: 'image' as const,
    attachment: {
      attachmentId: `sha256:${id}` as Extract<
        import('@mutantcat/dsh-llm').ContentBlock,
        { type: 'image' }
      >['attachment']['attachmentId'],
      mediaType: 'image/png' as const,
      bytes: 1,
      width: 1,
      height: 1,
    },
  }
}

async function enabledContext(ctx: Context, model = enabledModel) {
  const agent = await createAgent(ctx)
  await setAdvisor(ctx, agent, model)
  await vi.waitFor(() => { expect(ctx.tools.get('ask_advisor', scopeOf(agent.ctx))).toBeDefined() })
  const exec = {
    agent, signal: new AbortController().signal,
    callId: ToolCallId('advisor-call'), name: 'ask_advisor',
    arguments: { question: 'Which design?' },
    deferContext() {}, concludeTurn() {},
  } as unknown as ToolRunContext
  const tool = ctx.tools.get('ask_advisor', scopeOf(agent.ctx))!
  return { agent, controller: new AbortController(), exec, tool }
}

async function setAdvisor(
  ctx: Context,
  agent: Agent,
  model: { provider: string; model: string; reasoningEffort?: string } | undefined = enabledModel,
  enabled = true,
): Promise<void> {
  void ctx
  agent.session.appendIgnorable('advisor/mode', { enabled, ...(model === undefined ? {} : { model }) })
}

describe('advisor', () => {
  it('follows session state, calls the advisor, and unloads', async () => {
    const { ctx, fiber } = await mountAdvisor()
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const starts: ResolvedSubagentStartRequest[] = []
    const dispose = vi.fn(async () => {})
    let terminal: SubagentResult = { stopReason: 'completed', output: [{ type: 'text', text: 'advisor reply' }] }
    const provider = spawnProvider()
    const start = vi.fn(async (request: ResolvedSubagentStartRequest) => {
      starts.push(request)
      return { id: request.parent.id, localAgent: undefined, result: Promise.resolve(terminal), dispose }
    })
    provider.start = start
    ctx.subagents.registerProvider(provider)

    expect(toolFor()).toBeUndefined()
    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    await setAdvisor(ctx, agent, undefined, false)
    await vi.waitFor(() => { expect(toolFor()).toBeUndefined() })
    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    const signal = new AbortController().signal
    const exec = {
      agent, signal, callId: ToolCallId('advisor-call'), name: 'ask_advisor',
      arguments: { question: 'Which design?', context: 'Two options' },
      deferContext() {},
    } as unknown as ToolRunContext
    const tool = toolFor()!
    expect(tool.name).toBe('ask_advisor')
    expect(tool.description).toContain('does not change the executor model or session route')
    expect(tool.isConcurrencySafe?.(exec.arguments)).toBe(true)
    expect(tool.output.render(exec.arguments, { text: 'rendered advice' })).toEqual([
      { type: 'text', text: 'rendered advice' },
    ])
    await expect(tool.execute(exec.arguments, exec)).resolves.toEqual({ text: 'advisor reply' })
    expect(starts).toHaveLength(1)
    expect(starts[0]?.label).toBe('Advisor')
    expect(starts[0]?.parent).toBe(agent)
    expect(starts[0]?.signal).toBe(signal)
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model', reasoningEffort: 'high' })
    expect(starts[0]?.toolFilter).toBeUndefined()
    expect(starts[0]!.prompt).toHaveLength(1)
    expect(starts[0]!.prompt[0]).toMatchObject({ type: 'text' })
    expect(starts[0]!.prompt[0]?.type === 'text' ? starts[0]!.prompt[0].text : '').toContain(
      'Question:\nWhich design?\n\nContext:\nTwo options',
    )
    expect(dispose).toHaveBeenCalledTimes(1)

    terminal = { stopReason: 'error', output: [{ type: 'text', text: 'partial advice' }], diagnostic: 'provider failed' }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('partial advice')
    expect(dispose).toHaveBeenCalledTimes(2)
    await fiber.dispose()
    expect(toolFor()).toBeUndefined()
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('inactive context')
    expect(starts).toHaveLength(2)
  })

  it('reconciles spawn provider additions and removals without duplicate registration', async () => {
    const { ctx } = await mountAdvisor()
    const agent = await createAgent(ctx)
    await setAdvisor(ctx, agent)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    expect(toolFor()).toBeUndefined()
    const removeSpawn = ctx.subagents.registerProvider(spawnProvider())
    expect(toolFor()).toBeUndefined()

    ctx.subagents.registerProvider({ ...spawnProvider(), name: 'other' })
    removeSpawn()
    expect(toolFor()).toBeUndefined()

    ctx.subagents.registerProvider(spawnProvider())
    const removeReplacement = ctx.subagents.registerProvider({ ...spawnProvider(), name: 'other-replacement' })
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    const registered = toolFor()
    ctx.subagents.registerProvider({ ...spawnProvider(), name: 'another' })
    ctx.emit('subagent/provider-added', { ...spawnProvider(), name: 'unrelated' })
    ctx.emit('subagent/provider-removed', 'unrelated')
    expect(toolFor()).toBe(registered)

    await setAdvisor(ctx, agent, undefined, false)
    await vi.waitFor(() => { expect(toolFor()).toBeUndefined() })
    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    await setAdvisor(ctx, agent, undefined, false)
    removeReplacement()
    await vi.waitFor(() => { expect(toolFor()).toBeUndefined() })
  })

  it('registers after the enabled session exists', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    expect(ctx.tools.get('ask_advisor', scopeOf(agent.ctx))).toBeUndefined()
    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(ctx.tools.get('ask_advisor', scopeOf(agent.ctx))).toBeDefined() })
  })

  it('registers and restores the advisor projection without a Session Controller', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const first = await createAgent(ctx)
    await setAdvisor(ctx, first, { provider: 'restored', model: 'advisor' })
    await vi.waitFor(() => {
      expect(ctx.sessionProjections.stateOf(first.session, 'advisorMode')).toMatchObject({
        enabled: true,
        model: { provider: 'restored', model: 'advisor' },
      })
    })

    const replayed = ctx.sessions.create(SessionId(`advisor-replay-${String(++nextAgent)}`), {
      seed: first.session.snapshotEvents(),
    })
    expect(ctx.sessionProjections.snapshot(replayed, ['advisorMode']).values.advisorMode).toEqual({
      enabled: true,
      model: { provider: 'restored', model: 'advisor' },
    })
  })

  it('waits for an in-flight removal before installing a replacement tool', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const disposeStarted = Promise.withResolvers<undefined>()
    const releaseDispose = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        disposeStarted.resolve(undefined)
        await releaseDispose.promise
        await dispose()
      })
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    const originalTool = toolFor()
    await setAdvisor(ctx, agent, undefined, false)
    await disposeStarted.promise
    await setAdvisor(ctx, agent)
    await Promise.resolve()

    expect(inject).toHaveBeenCalledOnce()
    expect(toolFor()).toBe(originalTool)

    releaseDispose.resolve(undefined)
    await vi.waitFor(() => {
      expect(inject).toHaveBeenCalledTimes(2)
      expect(toolFor()).toBeDefined()
    })
    expect(toolFor()).not.toBe(originalTool)
    inject.mockRestore()
  })

  it('keeps the replacement tool active after the old fiber finishes disposal', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const disposeStarted = Promise.withResolvers<undefined>()
    const releaseDispose = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        disposeStarted.resolve(undefined)
        await releaseDispose.promise
        await dispose()
      })
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    await setAdvisor(ctx, agent, undefined, false)
    await disposeStarted.promise
    await setAdvisor(ctx, agent)
    releaseDispose.resolve(undefined)
    await vi.waitFor(() => {
      expect(inject).toHaveBeenCalledTimes(2)
      expect(toolFor()).toBeDefined()
    })
    const replacement = toolFor()
    await Promise.resolve()
    await Promise.resolve()
    expect(toolFor()).toBe(replacement)
    inject.mockRestore()
  })

  it('disposes a partially installed fiber after an initial mount failure and allows retry', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const dispose = vi.fn(async () => {})
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, (runtimeCtx) => {
        callback(runtimeCtx)
        throw new Error('first mount failed')
      })
      const originalDispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await originalDispose()
        await dispose()
      })
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(inject).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    inject.mockRestore()
  })

  it('does not share pending uninstalls between distinct tool fibers for one Agent', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const firstDisposeStarted = Promise.withResolvers<undefined>()
    const releaseFirstDispose = Promise.withResolvers<undefined>()
    const secondDispose = vi.fn(async () => {})
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        firstDisposeStarted.resolve(undefined)
        await releaseFirstDispose.promise
        await dispose()
      })
      return installed
    })
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        await secondDispose()
      })
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })
    await setAdvisor(ctx, agent, undefined, false)
    await firstDisposeStarted.promise
    await setAdvisor(ctx, agent)
    await Promise.resolve()
    expect(inject).toHaveBeenCalledOnce()

    releaseFirstDispose.resolve(undefined)
    await vi.waitFor(() => { expect(inject).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(toolFor()).toBeDefined() })

    await setAdvisor(ctx, agent, undefined, false)
    await vi.waitFor(() => { expect(secondDispose).toHaveBeenCalledOnce() })
    inject.mockRestore()
  })

  it('waits for in-flight reconciliation before unloading dynamic tools', async () => {
    const { ctx, fiber } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const disposeStarted = Promise.withResolvers<undefined>()
    const releaseDispose = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        disposeStarted.resolve(undefined)
        await releaseDispose.promise
        await dispose()
      })
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(ctx.tools.get('ask_advisor', scopeOf(agent.ctx))).toBeDefined() })
    await setAdvisor(ctx, agent, undefined, false)
    await disposeStarted.promise

    let unloaded = false
    const unloading = fiber.dispose().then(() => { unloaded = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(unloaded).toBe(false)

    releaseDispose.resolve(undefined)
    await unloading
    expect(unloaded).toBe(true)
    inject.mockRestore()
  })

  it('cleans up a pending fiber after an asynchronous install failure', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const agent = await createAgent(ctx)
    const toolFor = () => ctx.tools.get('ask_advisor', scopeOf(agent.ctx))
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const dispose = vi.fn(async () => {})
    inject.mockImplementation((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const originalDispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await originalDispose()
        await dispose()
      })
      vi.spyOn(installed, 'await').mockRejectedValue(new Error('async install failure'))
      return installed
    })

    await setAdvisor(ctx, agent)
    await vi.waitFor(() => { expect(inject).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
    expect(toolFor()).toBeUndefined()
    inject.mockRestore()
  })

  it('rejects disabled, unconfigured, parentless, and cancelled executions', async () => {
    const { ctx } = await mountAdvisor()
    const start = vi.fn<SubagentProvider['start']>(async request => ({
      id: request.parent.id,
      localAgent: undefined,
      result: Promise.resolve({ stopReason: 'completed', output: [] }),
      dispose: async () => {},
    }))
    ctx.subagents.registerProvider(spawnProvider(start))
    const { exec, tool } = await enabledContext(ctx)

    exec.agent!.session.appendIgnorable('advisor/mode', { enabled: false })
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('advisor mode is disabled or has no advisor model')
    exec.agent!.session.appendIgnorable('advisor/mode', { enabled: true })
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('advisor mode is disabled or has no advisor model')
    await setAdvisor(ctx, exec.agent!)
    const parentless = executionContext(ctx, false)
    await expect(tool.execute(parentless.exec.arguments, parentless.exec)).rejects.toThrow('ask_advisor requires a calling agent')
    parentless.controller.abort()
    const cancelled = await enabledContext(ctx)
    Object.assign(cancelled.exec, { signal: AbortSignal.abort() })
    cancelled.controller.abort()
    await expect(tool.execute(cancelled.exec.arguments, cancelled.exec)).rejects.toMatchObject({ name: 'AbortError' })
    expect(start).not.toHaveBeenCalled()
  })

  it('omits absent context and reasoning effort and joins only text blocks', async () => {
    const { ctx } = await mountAdvisor()
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [
            { type: 'text', text: 'first ' },
            {
              type: 'image',
              attachment: {
                attachmentId: 'sha256:advisor-image' as Extract<
                  import('@mutantcat/dsh-llm').ContentBlock,
                  { type: 'image' }
                >['attachment']['attachmentId'],
                mediaType: 'image/png',
                bytes: 1,
                width: 1,
                height: 1,
              },
            },
            { type: 'text', text: 'second' },
          ],
        }),
        dispose: async () => {},
      }
    }))
    const { exec, tool } = await enabledContext(ctx, { provider: 'advisor-provider', model: 'advisor-model' })

    await expect(tool.execute(exec.arguments, exec)).resolves.toEqual({ text: 'first second' })
    expect(starts[0]?.prompt).toEqual([{
      type: 'text',
      text: 'Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\nWhich design?',
    }])
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model' })
    expect(starts[0]?.agentOptions).not.toHaveProperty('reasoningEffort')
  })

  it('drops an unsupported saved reasoning effort from the prepared route', async () => {
    const prepareCall = vi.fn(async (config: LlmCallConfig) => {
      if (config.reasoningEffort !== undefined) {
        throw new LlmError('unsupported effort', 'UNSUPPORTED_REASONING_EFFORT')
      }
      return {
        config,
        inputModalities: ['text'] as readonly ModelModality[],
      }
    })
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall,
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const { exec, tool } = await enabledContext(ctx)

    await tool.execute(exec.arguments, exec)

    expect(prepareCall).toHaveBeenNthCalledWith(
      1,
      { provider: 'advisor-provider', model: 'advisor-model', reasoningEffort: 'high' },
      expect.any(AbortSignal),
    )
    expect(prepareCall).toHaveBeenNthCalledWith(
      2,
      { provider: 'advisor-provider', model: 'advisor-model' },
      expect.any(AbortSignal),
    )
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model' })
  })

  it('uses one prepared call for the route and image capability, and propagates other failures', async () => {
    const { ctx } = await mountAdvisor()
    const prepareCall = vi.fn(async (config: LlmCallConfig) => ({
      config,
      inputModalities: ['text'] as readonly ModelModality[],
    }))
    ctx.provide('llm', {
      prepareCall,
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const { exec, tool } = await enabledContext(ctx)

    await tool.execute({ question: 'Inspect' }, exec)
    expect(starts[0]?.agentOptions).toEqual({
      provider: 'advisor-provider',
      model: 'advisor-model',
      reasoningEffort: 'high',
    })
    expect(prepareCall).toHaveBeenCalledOnce()

    prepareCall.mockRejectedValueOnce(new Error('adapter unavailable'))
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('adapter unavailable')
    expect(starts).toHaveLength(1)
  })

  it('keeps a saved reasoning effort when the LLM service is not mounted', async () => {
    const { ctx } = await mountAdvisor()
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const { exec, tool } = await enabledContext(ctx)

    expect(ctx.get('llm')).toBeUndefined()
    await tool.execute(exec.arguments, exec)

    expect(starts[0]?.agentOptions).toMatchObject({ reasoningEffort: 'high' })
  })

  it('sends only requested images already present in the calling conversation', async () => {
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall: vi.fn(async (config: LlmCallConfig) => ({
        config,
        inputModalities: config.provider === 'vision'
          ? ['text', 'image'] as readonly ModelModality[]
          : ['text'] as readonly ModelModality[],
      })),
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const a = await enabledContext(ctx, { provider: 'vision', model: 'vision-model' })
    const b = await enabledContext(ctx, { provider: 'text', model: 'text-model' })
    a.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'inspect these' }, image('a'), image('b')],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await a.tool.execute({ question: 'Compare them', attachmentIds: ['sha256:b', 'sha256:a', 'sha256:b'] }, a.exec)
    expect(starts[0]?.prompt).toEqual([
      {
        type: 'text',
        text: 'Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\nCompare them',
      },
      image('b'),
      image('a'),
    ])
    await expect(b.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:b'] }, b.exec))
      .rejects.toThrow('not present in this conversation')
    await expect(a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:missing'] }, a.exec))
      .rejects.toThrow('not present in this conversation')
    expect(starts).toHaveLength(1)
  })

  it('skips offloaded image occurrences and keeps a retained occurrence of the same attachment', async () => {
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall: vi.fn(async (config: LlmCallConfig) => ({
        config,
        inputModalities: ['text', 'image'] as readonly ModelModality[],
      })),
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const a = await enabledContext(ctx, { provider: 'vision', model: 'vision-model' })
    a.agent.session.append('user/message', createUserMessage({
      content: [{ ...image('a'), offloaded: true }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:a'] }, a.exec))
      .rejects.toThrow('not present in this conversation')
    expect(starts).toHaveLength(0)

    a.agent.session.append('user/message', createUserMessage({
      content: [image('a'), { ...image('a'), offloaded: true }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:a'] }, a.exec)
    expect(starts).toHaveLength(1)
    expect(starts[0]?.prompt.slice(1)).toEqual([image('a')])
  })

  it('finds retained images in legacy nested tool-result content', async () => {
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall: vi.fn(async (config: LlmCallConfig) => ({
        config,
        inputModalities: ['text', 'image'] as readonly ModelModality[],
      })),
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const a = await enabledContext(ctx, { provider: 'vision', model: 'vision-model' })
    const nested = {
      type: 'tool-result',
      toolCallId: ToolCallId('legacy-call'),
      content: [
        { ...image('legacy'), offloaded: true },
        image('legacy'),
        image('other'),
      ],
    }
    a.agent.session.append('user/message', createUserMessage({
      content: [nested as never],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:other', 'sha256:legacy'] }, a.exec)

    expect(starts).toHaveLength(1)
    expect(starts[0]?.prompt.slice(1)).toEqual([image('other'), image('legacy')])
  })

  it('rejects advisor images when the exact advisor route is text only', async () => {
    const prepareCall = vi.fn(async (config: LlmCallConfig) => ({
      config,
      inputModalities: ['text'] as readonly ModelModality[],
    }))
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall,
    } as never)
    const start = vi.fn<SubagentProvider['start']>()
    ctx.subagents.registerProvider(spawnProvider(start))
    const a = await enabledContext(ctx, { provider: 'text', model: 'text-model' })
    a.agent.session.append('user/message', createUserMessage({
      content: [image('a')], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:a'] }, a.exec))
      .rejects.toThrow('does not support image input')
    expect(start).not.toHaveBeenCalled()
  })

  it('allows advisor images when the exact advisor route capabilities are unknown', async () => {
    const prepareCall = vi.fn(async (config: LlmCallConfig) => ({ config }))
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', {
      prepareCall,
    } as never)
    const starts: ResolvedSubagentStartRequest[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      return {
        id: request.parent.id,
        localAgent: undefined,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    }))
    const a = await enabledContext(ctx, { provider: 'unknown', model: 'unknown-model' })
    a.agent.session.append('user/message', createUserMessage({
      content: [image('a')], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(a.tool.execute({ question: 'Inspect', attachmentIds: ['sha256:a'] }, a.exec))
      .resolves.toEqual({ text: '' })
    expect(starts).toHaveLength(1)
    expect(starts[0]?.prompt.slice(1)).toEqual([image('a')])
  })

  it('reports every failure detail combination and disposes each run', async () => {
    const { ctx } = await mountAdvisor()
    let terminal: SubagentResult = { stopReason: 'aborted', output: [] }
    const dispose = vi.fn(async () => {})
    ctx.subagents.registerProvider(spawnProvider(async request => ({
      id: request.parent.id,
      localAgent: undefined,
      result: Promise.resolve(terminal),
      dispose,
    })))
    const { exec, tool } = await enabledContext(ctx)

    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('advisor run ended: aborted')
    terminal = { stopReason: 'error', output: [{ type: 'text', text: 'partial' }] }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow(
      'advisor run ended: error\nPartial output:\npartial',
    )
    terminal = { stopReason: 'max-tokens', output: [], diagnostic: 'token ceiling reached' }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow(
      'advisor run ended: max-tokens\nDiagnostic: token ceiling reached',
    )
    terminal = { stopReason: 'refusal', output: [{ type: 'text', text: 'declined' }], diagnostic: 'policy' }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow(
      'advisor run ended: refusal\nDiagnostic: policy\nPartial output:\ndeclined',
    )
    terminal = { stopReason: 'completed', output: [{ type: 'text', text: '' }] }
    await expect(tool.execute(exec.arguments, exec)).resolves.toEqual({ text: '' })
    expect(dispose).toHaveBeenCalledTimes(5)
  })

  it('preserves result failures when disposal succeeds and disposal failures when the result succeeds', async () => {
    const { ctx } = await mountAdvisor()
    let result: Promise<SubagentResult> = Promise.resolve({ stopReason: 'completed', output: [] })
    let dispose = async (): Promise<void> => {}
    const runs: SubagentRun[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      const run: SubagentRun = {
        id: request.parent.id,
        localAgent: undefined,
        result,
        dispose: () => dispose(),
      }
      runs.push(run)
      return run
    }))
    const { exec, tool } = await enabledContext(ctx)

    const rejectedResult = Promise.reject<SubagentResult>(new Error('result failed'))
    result = rejectedResult
    dispose = async () => { throw new Error('dispose failed') }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('dispose failed')
    expect(runs).toHaveLength(1)
    result = rejectedResult
    dispose = async () => {}
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('result failed')
    expect(runs).toHaveLength(2)

    result = Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
    dispose = async () => { throw new Error('dispose failed') }
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('dispose failed')
  })

  it('propagates provider start failures without attempting run disposal', async () => {
    const { ctx } = await mountAdvisor()
    const failure = new Error('spawn failed')
    ctx.subagents.registerProvider(spawnProvider(async () => { throw failure }))
    const { exec, tool } = await enabledContext(ctx)

    await expect(tool.execute(exec.arguments, exec)).rejects.toBe(failure)
  })

  it('awaits result settlement before disposing a run', async () => {
    const { ctx } = await mountAdvisor()
    let resolveResult!: (result: SubagentResult) => void
    const result = new Promise<SubagentResult>((resolve) => { resolveResult = resolve })
    const events: string[] = []
    const run: SubagentRun = {
      id: executionContext(ctx).agent.id,
      localAgent: undefined,
      result,
      async dispose() { events.push('dispose') },
    }
    ctx.subagents.registerProvider(spawnProvider(async () => run))
    const { exec, tool } = await enabledContext(ctx)

    const pending = tool.execute(exec.arguments, exec)
    await vi.waitFor(() =>{  expect(ctx.subagents.getProvider('spawn')).toBeDefined() })
    expect(events).toEqual([])
    resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: 'settled' }] })
    await expect(pending).resolves.toEqual({ text: 'settled' })
    expect(events).toEqual(['dispose'])
  })

  it('uses each session advisor route and applies changes only to later calls', async () => {
    const { ctx } = await mountAdvisor()
    const starts: ResolvedSubagentStartRequest[] = []
    const pending: Array<(result: SubagentResult) => void> = []
    const disposed: ReturnType<typeof vi.fn>[] = []
    ctx.subagents.registerProvider(spawnProvider(async (request) => {
      starts.push(request)
      const dispose = vi.fn(async () => {})
      disposed.push(dispose)
      const result = new Promise<SubagentResult>((resolve) => { pending.push(resolve) })
      return { id: request.parent.id, localAgent: undefined, result, dispose }
    }))
    const a = await enabledContext(ctx, { provider: 'magpie', model: 'gpt-6.3-astra' })
    const b = await enabledContext(ctx, { provider: 'mutantcat', model: 'super' })

    const firstA = a.tool.execute(a.exec.arguments, a.exec)
    const firstB = b.tool.execute(b.exec.arguments, b.exec)
    await vi.waitFor(() => { expect(starts).toHaveLength(2) })
    expect(starts.map(start => start.agentOptions)).toEqual([
      { provider: 'magpie', model: 'gpt-6.3-astra' },
      { provider: 'mutantcat', model: 'super' },
    ])

    await setAdvisor(ctx, a.agent, { provider: 'magpie', model: 'gpt-6.3-astra-fast' })
    expect(disposed.every(dispose => dispose.mock.calls.length === 0)).toBe(true)
    const nextA = a.tool.execute(a.exec.arguments, a.exec)
    const nextB = b.tool.execute(b.exec.arguments, b.exec)
    await vi.waitFor(() => { expect(starts).toHaveLength(4) })
    expect(starts[2]?.agentOptions).toEqual({ provider: 'magpie', model: 'gpt-6.3-astra-fast' })
    expect(starts[3]?.agentOptions).toEqual({ provider: 'mutantcat', model: 'super' })

    pending.splice(0).forEach((resolve, index) => {
      resolve({ stopReason: 'completed', output: [{ type: 'text', text: `reply-${index}` }] })
    })
    await expect(Promise.all([firstA, firstB, nextA, nextB])).resolves.toEqual([
      { text: 'reply-0' }, { text: 'reply-1' }, { text: 'reply-2' }, { text: 'reply-3' },
    ])
    expect(disposed).toHaveLength(4)
  })

  it('keeps advisor tools and routes isolated after replay and disable', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const a = await enabledContext(ctx, { provider: 'a', model: 'advisor-a' })
    const b = await enabledContext(ctx, { provider: 'b', model: 'advisor-b' })
    await setAdvisor(ctx, a.agent, undefined, false)
    await vi.waitFor(() => { expect(ctx.tools.get('ask_advisor', scopeOf(a.agent.ctx))).toBeUndefined() })
    await setAdvisor(ctx, a.agent, { provider: 'a', model: 'advisor-a-new' })
    await vi.waitFor(() => { expect(ctx.tools.get('ask_advisor', scopeOf(a.agent.ctx))).toBeDefined() })
    expect(ctx.sessionProjections.stateOf(a.agent.session, 'advisorMode'))
      .toMatchObject({ enabled: true, model: { provider: 'a', model: 'advisor-a-new' } })
    expect(ctx.sessionProjections.stateOf(b.agent.session, 'advisorMode'))
      .toMatchObject({ enabled: true, model: { provider: 'b', model: 'advisor-b' } })
  })

  it('installs advisor tools for scoped compositions, ignores unrelated agents, and cleans up disposed agents', async () => {
    const { ctx, composition, fiber } = await mountAdvisor(undefined, true)
    if (composition === undefined) throw new Error('expected scoped composition')
    ctx.subagents.registerProvider(spawnProvider())
    const inside = await createAgent(ctx, { parent: composition.ctx })
    const outside = await createAgent(ctx)
    await setAdvisor(ctx, inside)
    await setAdvisor(ctx, outside)
    await vi.waitFor(() => {
      expect(ctx.tools.get('ask_advisor', scopeOf(inside.ctx))).toBeDefined()
    })
    expect(ctx.tools.get('ask_advisor', scopeOf(outside.ctx))).toBeUndefined()
    inside.detach()
    await vi.waitFor(() => {
      expect(ctx.tools.get('ask_advisor', scopeOf(inside.ctx))).toBeUndefined()
    })
    await fiber.dispose()
  })

  it('never installs ask_advisor on a subagent that inherits advisor mode', async () => {
    const { ctx } = await mountAdvisor()
    ctx.subagents.registerProvider(spawnProvider())
    const parent = await enabledContext(ctx)
    const child = await createAgent(ctx, {
      meta: { origin: 'subagent' },
      seed: parent.agent.session.snapshotEvents(),
      inheritedEventCount: parent.agent.session.snapshotEvents().length,
    })
    expect(ctx.sessionProjections.stateOf(child.session, 'advisorMode')?.enabled).toBe(true)
    expect(ctx.tools.get('ask_advisor', scopeOf(child.ctx))).toBeUndefined()
  })
})
