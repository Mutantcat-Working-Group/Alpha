import { afterEach, describe, expect, it, vi } from 'vitest'
/* oxlint-disable typescript/unbound-method -- Provider disposal mocks are standalone functions, not service methods. */
import { Context } from '@mutantcat/cordis'
import AgentRegistry, { type Agent } from '@mutantcat/dsh-agent'
import CommandRuntime from '@mutantcat/dsh-commands'
import { ToolCallId } from '@mutantcat/dsh-llm'
import { createScope, scopeOf, scopeTarget } from '@mutantcat/dsh-scope'
import SessionStore, { Session, SessionId } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import SubagentRuntime, {
  type ResolvedSubagentStartRequest, type SubagentProvider, type SubagentResult, type SubagentRun,
} from '@mutantcat/dsh-subagent'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime from '@mutantcat/dsh-tools'
import type { ToolRunContext } from '@mutantcat/dsh-tools'
import {
  AGENT_SWARM, Config, apply, createSwarmOwner, createSwarmTool, inject, swarmProjectionDefinition, type SwarmResult,
} from '../src/index.ts'

const contexts: Context[] = []
let nextId = 0

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

interface RunFixture {
  run: SubagentRun
  request: ResolvedSubagentStartRequest
  dispose: ReturnType<typeof vi.fn>
}

class SwarmProvider implements SubagentProvider {
  readonly name = 'swarm-test'
  readonly inheritsParentContext = false
  readonly capabilities = {
    agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false,
  }
  readonly starts: RunFixture[] = []
  active = 0
  maxActive = 0
  gate: (() => Promise<void>) | undefined
  outcome: SubagentResult | ((request: ResolvedSubagentStartRequest) => SubagentResult) = {
    output: [{ type: 'text', text: 'done' }], stopReason: 'completed',
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const id = SessionId(`swarm-child-${++nextId}`)
    const child = Session.create(id)
    const fixture: Partial<RunFixture> = {}
    let resolveResult!: (result: SubagentResult) => void
    const result = new Promise<SubagentResult>((resolve) => { resolveResult = resolve })
    let disposed = false
    const dispose = vi.fn(async () => {
      if (!disposed) {
        disposed = true
        this.active--
        resolveResult({ output: [], stopReason: 'aborted' })
      }
    })
    fixture.request = request
    fixture.dispose = dispose
    fixture.run = {
      id,
      localAgent: { id, session: child } as Agent,
      result,
      dispose,
    }
    this.starts.push(fixture as RunFixture)
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    if (this.gate === undefined) {
      const outcome = typeof this.outcome === 'function' ? this.outcome(request) : this.outcome
      resolveResult(outcome)
    }
    else {
      void this.gate().then(() => {
        if (!disposed) {
          this.active--
          const outcome = typeof this.outcome === 'function' ? this.outcome(request) : this.outcome
          resolveResult(outcome)
        }
      }, (error: unknown) => {
        if (!disposed) {
          this.active--
          resolveResult({ output: [], stopReason: 'error', diagnostic: String(error) })
        }
      })
    }
    return fixture.run
  }
}

async function setup(config = { maxConcurrency: 2, maxItems: 8 }) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(AgentRegistry)
  const provider = new SwarmProvider()
  const disposeProvider = ctx.subagents.registerProvider(provider)
  const session = ctx.sessions.create(SessionId(`parent-${nextId++}`))
  ctx.on('session/flush', () => {})
  ctx.provide('sessionPersistence', { flushSession: async () => true } as never)
  const agent = { id: session.id, session, options: {} } as unknown as Agent
  const scope = createScope(ctx, agent)
  ;(agent as { ctx?: Context }).ctx = scope.ctx
  const fiber = await ctx.plugin({
    name: 'tool-swarm',
    inject,
    apply: (pluginCtx: Context, pluginConfig: Parameters<typeof apply>[1]) => {
      apply(pluginCtx, pluginConfig, session)
    },
  }, {
    provider: provider.name,
    ...config,
  })
  const detach = ctx.agents.enter(agent, undefined)
  await ctx.agents.announce(agent, 'startup')
  return { ctx, provider, fiber, agent, session, detach, disposeProvider }
}

async function setupWithoutAgent(config = { maxConcurrency: 2, maxItems: 8 }, scoped = true) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(AgentRegistry)
  const provider = new SwarmProvider()
  ctx.subagents.registerProvider(provider)
  let composition: ReturnType<typeof createScope> | undefined
  ctx.on('session/flush', () => {})
  ctx.provide('sessionPersistence', { flushSession: async () => true } as never)
  if (scoped) {
    await ctx.plugin(Object.assign((pluginCtx: Context) => {
      composition = createScope(pluginCtx, {})
    }, { inject: ['sessions'] }))
  }
  const pluginCtx = composition?.ctx ?? ctx
  const fiber = await pluginCtx.plugin({
    name: 'tool-swarm',
    inject,
    apply: (pluginCtx: Context, pluginConfig: Parameters<typeof apply>[1]) => {
      apply(pluginCtx, pluginConfig)
    },
  }, { provider: provider.name, ...config })
  return { ctx, pluginCtx, composition, provider, fiber }
}

async function setupWithoutProvider(scoped = true) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(AgentRegistry)
  ctx.on('session/flush', () => {})
  let composition: ReturnType<typeof createScope> | undefined
  if (scoped) {
    await ctx.plugin(Object.assign((pluginCtx: Context) => {
      composition = createScope(pluginCtx, {})
    }, { inject: ['sessions'] }))
  }
  const pluginCtx = composition?.ctx ?? ctx
  const fiber = await pluginCtx.plugin({
    name: 'tool-swarm',
    inject,
    apply: (pluginCtx: Context, pluginConfig: Parameters<typeof apply>[1]) => {
      apply(pluginCtx, pluginConfig)
    },
  }, { provider: 'swarm-test', maxConcurrency: 2, maxItems: 8 })
  return { ctx, pluginCtx, composition, fiber }
}

function makeAgent(ctx: Context, id: string, parent?: Context): Agent {
  const session = Session.create(SessionId(id))
  const agent = { id: session.id, session, options: {} } as unknown as Agent
  const parentScope = parent === undefined ? undefined : scopeOf(parent)
  const scope = parentScope === undefined
    ? createScope(ctx, agent)
    : createScope(ctx, agent, { parent: parentScope })
  ;(agent as { ctx?: Context }).ctx = scope.ctx
  return agent
}

async function activate(ctx: Context, agent: Agent): Promise<void> {
  await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
  await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function toolNames(ctx: Context, agent: Agent): string[] {
  return ctx.tools.schemas(scopeOf(agent.ctx)).map(schema => schema.name)
}

let callId = 0
function call(ctx: Context, agent: Agent | undefined, input: unknown, signal = new AbortController().signal) {
  return ctx.tools.execute({
    callId: ToolCallId(`swarm-call-${++callId}`), name: AGENT_SWARM,
    arguments: input, signal, ...agent === undefined ? {} : { agent },
  })
}

function args(items = ['a', 'b', 'c'], extra: Record<string, unknown> = {}) {
  return { prompt_template: 'work {{item}}', items, ...extra }
}

function directExecution(agent: Agent | undefined, signal = new AbortController().signal): ToolRunContext {
  return {
    callId: ToolCallId('direct-call'), rootCallId: ToolCallId('direct-call'),
    token: Symbol('direct-call') as ToolRunContext['token'],
    name: AGENT_SWARM, arguments: args(), signal, ...agent === undefined ? {} : { agent },
    deferContext: () => {}, concludeTurn: () => {},
  }
}

function projectionState(key: string, active = true): unknown {
  return key === 'collaborationMode'
    ? { mode: active ? 'swarm' : 'off' }
    : key === 'swarm'
      ? { active }
      : undefined
}

function runWith(result: Promise<SubagentResult>, dispose = vi.fn(async () => {})): SubagentRun {
  const id = SessionId(`direct-child-${++nextId}`)
  return { id, localAgent: undefined, result, dispose }
}

/** Inject failure only into owner disposal, which includes member cleanup callbacks. */
function rejectOwnerDisposal(error: Error) {
  const original = Promise.allSettled.bind(Promise)
  return vi.spyOn(Promise, 'allSettled').mockImplementation((promises) => {
    if (new Error().stack?.includes('disposeOwner')) throw error
    return original(promises)
  })
}

/** Assert on the provider's disposal mock without binding its method. */
function expectDisposed(dispose: SubagentRun['dispose']): {
  toHaveBeenCalled: () => void
  toHaveBeenCalledOnce: () => void
} {
  return {
    toHaveBeenCalled: () => { expect(dispose).toHaveBeenCalled() },
    toHaveBeenCalledOnce: () => { expect(dispose).toHaveBeenCalledOnce() },
  }
}

async function directHarness(owner = createSwarmOwner()) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const start = vi.fn<Context['subagents']['start']>()
  const subagents = { start } as unknown as Context['subagents']
  ctx.provide('subagents', subagents)
  const agent = makeAgent(ctx, `direct-parent-${nextId++}`)
  const tool = createSwarmTool(ctx, {
    provider: 'swarm-test', maxConcurrency: 2, maxItems: 8,
  }, agent, owner)
  ctx.sessionProjections = {
    stateOf: (_session: unknown, key: string) => projectionState(key),
  } as unknown as Context['sessionProjections']
  return { ctx, agent, owner, tool, start }
}

describe('tool-swarm', () => {
  it('supplies loader defaults and rejects invalid direct-call limits', async () => {
    expect(Config({ provider: 'swarm-test' })).toEqual({
      provider: 'swarm-test', maxConcurrency: 5, maxItems: 128,
    })
    const contexts = new Context()
    const cases: [Parameters<typeof apply>[1], string][] = [
      [{ provider: '' }, 'provider must be a non-empty string'],
      [{ provider: '   ' }, 'provider must be a non-empty string'],
      [{ provider: 1 } as unknown as Parameters<typeof apply>[1], 'provider must be a non-empty string'],
      [{ provider: 'swarm-test', maxConcurrency: 0 }, 'maxConcurrency must be a positive safe integer'],
      [{ provider: 'swarm-test', maxConcurrency: 1.5 }, 'maxConcurrency must be a positive safe integer'],
      [{ provider: 'swarm-test', maxConcurrency: Number.MAX_SAFE_INTEGER + 1 }, 'maxConcurrency must be a positive safe integer'],
      [{ provider: 'swarm-test', maxItems: 1 }, 'maxItems must be a safe integer of at least 2'],
      [{ provider: 'swarm-test', maxItems: 2.5 }, 'maxItems must be a safe integer of at least 2'],
      [{ provider: 'swarm-test', maxItems: Number.MAX_SAFE_INTEGER + 1 }, 'maxItems must be a safe integer of at least 2'],
      [{ provider: 'swarm-test', maxConcurrency: 3, maxItems: 2 }, 'maxConcurrency must not exceed maxItems'],
    ]
    for (const [config, message] of cases) {
      expect(() =>{  apply(contexts, config) }).toThrow(`tool-swarm: ${message}`)
    }
    await contexts.fiber.dispose()
  })

  it('rejects foreign, absent, inactive, and disposed owners', async () => {
    const { ctx, provider, agent } = await setup()
    await activate(ctx, agent)
    const tool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
    await expect(call(ctx, undefined, args())).resolves.toMatchObject({
      isError: true, error: { message: 'unknown tool "AgentSwarm"' },
    })
    await expect(tool?.execute(args(), directExecution(undefined))).rejects.toThrow('AgentSwarm requires its owning agent')
    const foreign = makeAgent(ctx, 'foreign-swarm-parent')
    Object.defineProperty(foreign, 'id', { value: SessionId('foreign-agent') })
    await expect(tool?.execute(args(), directExecution(foreign))).rejects.toThrow('AgentSwarm requires its owning agent')
    expect(provider.starts).toHaveLength(0)

    await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
    const tools = ctx.tools.schemas(scopeOf(agent.ctx))
    expect(tools.map(schema => schema.name)).not.toContain(AGENT_SWARM)

    const directCtx = new Context()
    contexts.push(directCtx)
    const directAgent = makeAgent(directCtx, 'direct-owner-parent')
    const owner = createSwarmOwner()
    const directTool = createSwarmTool(directCtx, {
      provider: provider.name, maxConcurrency: 2, maxItems: 8,
    }, directAgent, owner)
    directCtx.sessionProjections = {
      stateOf: () => undefined,
    } as unknown as Context['sessionProjections']
    await expect(directTool.execute(args(), directExecution(directAgent))).rejects.toThrow(
      'AgentSwarm is only available while swarm mode is active',
    )
    directCtx.sessionProjections = {
      stateOf: (_session: unknown, key: string) => projectionState(key),
    } as unknown as Context['sessionProjections']
    owner.disposed = true
    await expect(directTool.execute(args(), directExecution(directAgent))).rejects.toThrow('AgentSwarm owner is disposed')
    owner.disposed = false
    owner.controller.abort()
    await expect(directTool.execute(args(), directExecution(directAgent))).rejects.toThrow('AgentSwarm owner is disposed')
  })

  it('rejects non-integer and out-of-range concurrency before starting', async () => {
    const { ctx, provider, agent } = await setup()
    await activate(ctx, agent)
    const tool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
    for (const maxConcurrency of [0, -1, 1.5, 3, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      await expect(call(ctx, agent, args(['a', 'b'], { max_concurrency: maxConcurrency }))).resolves.toMatchObject({
        isError: true,
      })
      await expect(tool?.execute(args(['a', 'b'], { max_concurrency: maxConcurrency }), directExecution(agent)))
        .rejects.toThrow(Number.isInteger(maxConcurrency) ? 'max_concurrency must be between 1 and 2' : 'must be an integer')
    }
    expect(provider.starts).toHaveLength(0)
  })

  it('renders every template placeholder, mixed output, and optional member metadata', async () => {
    const { ctx, provider, agent } = await setup()
    await activate(ctx, agent)
    provider.outcome = (request) => {
      const text = request.prompt[0]?.type === 'text' ? request.prompt[0].text : ''
      return text.includes('a')
        ? { output: [{ type: 'text', text: 'first ' }, { type: 'reasoning', text: 'private' }, { type: 'text', text: 'second' }], stopReason: 'completed' }
        : { output: [{ type: 'text', text: 'failed output' }], stopReason: 'error' }
    }
    const result = await call(ctx, agent, args(['a', 'b'], { max_concurrency: 1, prompt_template: 'work {{item}} / {{item}}' }))
    if (result.isError) throw new Error('expected aggregate success')
    const value = result.value as unknown as SwarmResult
    expect(value.results[0]).toMatchObject({
      index: 0, item: 'a', prompt: 'work a / a', status: 'completed',
      stopReason: 'completed', output: 'first second',
    })
    expect(value.results[1]).toMatchObject({
      index: 1, item: 'b', prompt: 'work b / b', status: 'failed',
      stopReason: 'error', output: 'failed output',
    })
  })

  it('publishes call, result, output rendering, and exclusive concurrency schemas', async () => {
    const { ctx, provider, agent } = await setup()
    await activate(ctx, agent)
    provider.outcome = (request) => {
      const item = request.prompt[0]?.type === 'text' ? request.prompt[0].text : ''
      if (item === 'work a') return { output: [], stopReason: 'aborted' }
      if (item === 'work b') return { output: [{ type: 'text', text: 'partial' }], stopReason: 'error', diagnostic: 'broken' }
      return { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }
    }
    const input = args()
    const result = await call(ctx, agent, input)
    const content = [{ type: 'text' as const, text: 'Swarm: 0 completed, 1 failed, 1 aborted.' }]
    const definition = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
    expect(definition?.isConcurrencySafe?.(input)).toBe(false)
    expect(definition?.presentCall?.(input)).toEqual({
      card: 'generic', title: AGENT_SWARM, kind: 'other',
      content: [{ type: 'text', text: '3 items\nwork {{item}}' }],
    })
    expect(definition?.presentResult?.(input, { content, isError: false })).toEqual({
      card: 'generic', title: AGENT_SWARM, content,
    })
    expect(definition?.output.render(input, result.value as never)).toEqual([{
      type: 'text',
      text: [
        'Swarm: 1 completed, 1 failed, 1 aborted.',
        '',
        '1. a [aborted]',
        '',
        '2. b [failed]\npartial\nbroken',
        '',
        '3. c [completed]\nok',
      ].join('\n'),
    }])
  })

  it('keeps Error and non-Error provider startup failures in member order', async () => {
    const { ctx, provider, agent } = await setup()
    await activate(ctx, agent)
    provider.start = async (request) => {
      const item = request.prompt[0]?.type === 'text' ? request.prompt[0].text : ''
      if (item === 'work a') throw new Error('startup a')
      if (item === 'work b') throw 'startup b'
      throw new Error('unexpected start')
    }
    const result = await call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
    if (result.isError) throw new Error('expected aggregate success')
    expect(result.value).toMatchObject({
      total: 2, completed: 0, failed: 2, aborted: 0,
      results: [
        { index: 0, status: 'failed', diagnostic: 'startup a', output: '' },
        { index: 1, status: 'failed', diagnostic: 'startup b', output: '' },
      ],
    })
  })

  it('reports startup rejection after cancellation without failing the aggregate', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
    controller.abort()
    startup.reject(new Error('late startup failure'))
    await expect(pending).resolves.toMatchObject({
      total: 2, completed: 0, failed: 0, aborted: 2,
      results: [
        { index: 0, status: 'aborted', diagnostic: 'swarm was cancelled before this member finished starting' },
        { index: 1, status: 'aborted', diagnostic: 'swarm was cancelled before this member started' },
      ],
    })
  })

  it.each([
    new Error('owner cancelled startup'),
    'owner cancelled startup',
  ])('retains a startup rejection observed after owner cancellation: %s', async (reason) => {
    const { agent, owner, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    start.mockReturnValue(startup.promise)
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
    await vi.waitFor(() => { expect(start).toHaveBeenCalledOnce() })
    const request = start.mock.calls[0]?.[0]
    if (request === undefined) throw new Error('expected provider start request')
    Object.defineProperty(owner, 'controller', { value: new AbortController() })
    startup.reject(reason)
    queueMicrotask(() => { owner.controller.abort() })
    await expect(pending).resolves.toMatchObject({
      total: 2, completed: 0, failed: 0, aborted: 2,
      results: [
        { index: 0, status: 'aborted', diagnostic: 'owner cancelled startup' },
        { index: 1, status: 'aborted', diagnostic: 'This operation was aborted' },
      ],
    })
    await owner.cleanup()
  })

  it('cancels an already-aborted call before startup and disposes a returned run', async () => {
    const { agent } = await directHarness()
    const startup = deferred<SubagentRun>()
    const dispose = vi.fn(async () => {})
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }), dispose)
    const ctx = new Context()
    contexts.push(ctx)
    const owner = createSwarmOwner()
    ctx.provide('subagents', { start: () => {
      owner.controller.abort()
      return startup.promise
    } })
    const projections = { stateOf: (_session: unknown, key: string) => projectionState(key) }
    ctx.provide('sessionProjections', projections)
    const abortedTool = createSwarmTool(ctx, {
      provider: 'swarm-test', maxConcurrency: 2, maxItems: 8,
    }, agent, owner)
    await expect(abortedTool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent)))
      .resolves.toMatchObject({ total: 2, completed: 0, failed: 0, aborted: 2 })
    startup.resolve(run)
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
  })

  it('checks cancellation again after resolving the provider service', async () => {
    const { agent } = await directHarness()
    const ctx = new Context()
    contexts.push(ctx)
    const controller = new AbortController()
    const start = vi.fn<Context['subagents']['start']>()
    Object.defineProperty(ctx, 'subagents', {
      get: () => {
        controller.abort()
        return { start: () => {
          controller.abort()
          return start('swarm-test', {
            prompt: [], parent: agent, signal: controller.signal,
          })
        } }
      },
    })
    ctx.provide('sessionProjections', { stateOf: (_session: unknown, key: string) => projectionState(key) })
    const tool = createSwarmTool(ctx, {
      provider: 'swarm-test', maxConcurrency: 2, maxItems: 8,
    }, agent, createSwarmOwner())
    await expect(tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal)))
      .resolves.toMatchObject({
        total: 2, completed: 0, failed: 0, aborted: 2,
        results: [
          { index: 0, diagnostic: 'This operation was aborted' },
          { index: 1, diagnostic: 'swarm was cancelled before this member started' },
        ],
      })
    expect(start).not.toHaveBeenCalled()
  })

  it('disposes a run that resolves in the cancellation callback before startup fulfillment', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
    const originalResolve = startup.resolve
    startup.resolve = (value) => {
      controller.abort()
      originalResolve(value)
    }
    startup.resolve(run)
    await expect(pending).resolves.toMatchObject({ total: 2, completed: 0, failed: 0, aborted: 2 })
    expectDisposed(run.dispose).toHaveBeenCalledOnce()
  })

  it('contains late-start rejection after the abort listener wins the race', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
    const originalAbort = controller.abort.bind(controller)
    controller.abort = () => {
      startup.reject(new Error('rejected during abort dispatch'))
      originalAbort()
    }
    controller.abort()
    await expect(pending).resolves.toMatchObject({ total: 2, completed: 0, failed: 0, aborted: 2 })
  })

  it('ignores an abort callback after startup has already settled', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const any = vi.spyOn(AbortSignal, 'any').mockReturnValue(controller.signal)
    try {
      const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
      startup.resolve(run)
      await vi.waitFor(() => { expectDisposed(run.dispose).toHaveBeenCalled() })
      const abort = add.mock.calls.find(call => call[0] === 'abort')?.[1]
      expect(abort).toBeTypeOf('function')
      if (typeof abort !== 'function') throw new Error('expected abort listener')
      abort.call(controller.signal, new Event('abort'))
      add.mockRestore()
      await pending
    }
    finally {
      add.mockRestore()
      any.mockRestore()
    }
  })

  it('marks queued work aborted after owner cancellation during startup', async () => {
    const { agent, owner, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    start.mockImplementationOnce(() => {
      owner.controller.abort()
      return startup.promise
    })
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
    await vi.waitFor(() => { expect(start).toHaveBeenCalledOnce() })
    startup.resolve(run)
    await expect(pending).resolves.toMatchObject({
      total: 2, completed: 0, failed: 0, aborted: 2,
      results: [
        { index: 0, status: 'aborted', diagnostic: 'swarm was cancelled before this member finished starting' },
        { index: 1, status: 'aborted', diagnostic: 'This operation was aborted' },
      ],
    })
    expectDisposed(run.dispose).toHaveBeenCalledOnce()
  })

  it('swallows member settlement and disposal rejections without losing other results', async () => {
    const { agent, owner, tool, start } = await directHarness()
    const dispose = vi.fn(async () => { throw new Error('dispose failed') })
    const rejectedResult = deferred<SubagentResult>()
    const rejected = runWith(rejectedResult.promise, dispose)
    const completed = runWith(Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }))
    let index = 0
    start.mockImplementation(async () => {
      const run = [rejected, completed][index++]
      if (run === undefined) throw new Error('unexpected member start')
      return run
    })
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
    rejectedResult.reject(new Error('result failed'))
    await expect(pending).resolves.toMatchObject({
      total: 2, completed: 1, failed: 1, aborted: 0,
      results: [
        { index: 0, status: 'failed', diagnostic: 'result failed' },
        { index: 1, status: 'completed', output: 'ok' },
      ],
    })
    expect(dispose).toHaveBeenCalledOnce()
    expectDisposed(completed.dispose).toHaveBeenCalledOnce()
    expect(owner.runs.size).toBe(0)
  })

  it('stringifies non-Error member rejections', async () => {
    const { agent, tool, start } = await directHarness()
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Verify non-Error provider failures become diagnostics.
    start.mockResolvedValue(runWith(Promise.reject('plain rejection')))
    const result = await tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
    expect(result).toMatchObject({
      total: 2,
      failed: 2,
      results: [
        { index: 0, diagnostic: 'plain rejection' },
        { index: 1, diagnostic: 'plain rejection' },
      ],
    })
  })

  it('marks a member aborted when owner cancellation wins during startup', async () => {
    const { agent, owner, tool, start } = await directHarness()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    const controller = new AbortController()
    owner.controller.signal.addEventListener('abort', () => { controller.abort() }, { once: true })
    start.mockImplementationOnce(async () => {
      owner.controller.abort()
      return run
    })
    await expect(tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))).resolves.toMatchObject({
      total: 2,
      completed: 0,
      failed: 0,
      aborted: 2,
      results: [
        { index: 0, status: 'aborted', diagnostic: 'swarm was cancelled before this member finished starting' },
        { index: 1, status: 'aborted', diagnostic: 'swarm was cancelled before this member started' },
      ],
    })
    expectDisposed(run.dispose).toHaveBeenCalledOnce()
  })

  it('discards startup settlement after cancellation has already won', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
    controller.abort()
    startup.resolve(run)
    await expect(pending).resolves.toMatchObject({ total: 2, completed: 0, failed: 0, aborted: 2 })
    await vi.waitFor(() => { expectDisposed(run.dispose).toHaveBeenCalledOnce() })
  })

  it('disposes startup fulfillment that observes cancellation during listener removal', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    const run = runWith(Promise.resolve({ output: [], stopReason: 'completed' }))
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    remove.mockImplementationOnce(() => { controller.abort() })
    const any = vi.spyOn(AbortSignal, 'any').mockReturnValue(controller.signal)
    try {
      const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
      startup.resolve(run)
      await expect(pending).resolves.toMatchObject({ total: 2, completed: 0, failed: 0, aborted: 2 })
      await vi.waitFor(() => { expectDisposed(run.dispose).toHaveBeenCalled() })
      expect(remove).toHaveBeenCalled()
    }
    finally {
      remove.mockRestore()
      any.mockRestore()
    }
  })

  it('discards startup rejection that observes cancellation during listener removal', async () => {
    const { agent, tool, start } = await directHarness()
    const startup = deferred<SubagentRun>()
    start.mockReturnValue(startup.promise)
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    remove.mockImplementationOnce(() => { controller.abort() })
    const any = vi.spyOn(AbortSignal, 'any').mockReturnValue(controller.signal)
    try {
      const pending = tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent, controller.signal))
      startup.reject(new Error('rejected after cancellation'))
      await expect(pending).resolves.toMatchObject({
        total: 2, completed: 0, failed: 0, aborted: 2,
        results: [
          { status: 'aborted', diagnostic: 'swarm was cancelled before this member finished starting' },
          { status: 'aborted', diagnostic: 'swarm was cancelled before this member started' },
        ],
      })
      expect(remove).toHaveBeenCalled()
    }
    finally {
      remove.mockRestore()
      any.mockRestore()
    }
  })

  it('rejects a missing rendered prompt before starting a member', async () => {
    const { agent, tool, start } = await directHarness()
    const map = vi.spyOn(Array.prototype, 'map')
    map.mockImplementationOnce(function (callback, thisArg) {
      return [undefined, callback.call(thisArg, 'b', 1, [])]
    })
    try {
      await expect(tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent)))
        .rejects.toThrow('AgentSwarm rendered prompt is missing')
    }
    finally {
      map.mockRestore()
    }
    expect(start).not.toHaveBeenCalled()
  })

  it('captures synchronous provider throws as member diagnostics', async () => {
    const { agent, tool, start } = await directHarness()
    start.mockImplementation(() => { throw new Error('synchronous start failure') })
    await expect(tool.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))).resolves.toMatchObject({
      total: 2, completed: 0, failed: 2, aborted: 0,
      results: [
        { index: 0, status: 'failed', diagnostic: 'synchronous start failure' },
        { index: 1, status: 'failed', diagnostic: 'synchronous start failure' },
      ],
    })
  })

  it('folds only whole swarm mode replacements, including replay', () => {
    const state = swarmProjectionDefinition.init({} as never, 0 as never)
    expect(state).toMatchObject({ active: false })
    const on = { type: 'swarm/mode' as const, seq: 0 as never, time: 0, data: { active: true } }
    const active = swarmProjectionDefinition.apply(state, on)
    expect(active).toMatchObject({ active: true })
    expect(swarmProjectionDefinition.apply(active, { type: 'turn/start', seq: 1 as never, time: 1, data: { turn: 1 } })).toBe(active)
    expect(swarmProjectionDefinition.apply(active, { ...on, seq: 2 as never, data: { active: false } })).toMatchObject({ active: false })
    expect(swarmProjectionDefinition.wire.viewSchema.parse(swarmProjectionDefinition.wire.view(active))).toEqual({ active: true })
    expect(swarmProjectionDefinition.wire.view(swarmProjectionDefinition.init({} as never, 0 as never))).toEqual({ active: false })
    expect(swarmProjectionDefinition.apply(state, { ...on, seq: -1 as never })).toBe(state)
    expect(swarmProjectionDefinition.apply(active, { ...on, seq: 3 as never })).toBe(active)
    expect(swarmProjectionDefinition.apply(active, {
      type: 'collaboration/mode', seq: 4 as never, time: 4, data: { mode: 'off' },
    })).toMatchObject({ active: false })
    expect(swarmProjectionDefinition.apply(swarmProjectionDefinition.apply(active, {
      type: 'collaboration/mode', seq: 4 as never, time: 4, data: { mode: 'off' },
    }), { type: 'collaboration/mode', seq: 5 as never, time: 5, data: { mode: 'team' } })).toMatchObject({ active: false })
  })

  it('persists command switches, installs only in the active session, and treats repeated commands as no-ops', async () => {
    const { ctx, agent, session } = await setup()
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    expect((await ctx.commands.execute(agent, '/swarm', [], new AbortController().signal))?.result.text)
      .toBe('Swarm mode is off.')
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
    expect(session.snapshotEvents().filter(event => event.type === 'collaboration/mode')).toHaveLength(1)
    expect(ctx.sessionProjections.stateOf(session, 'swarm')).toMatchObject({ active: true })
    expect(toolNames(ctx, agent)).toContain(AGENT_SWARM)
    await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    await ctx.commands.execute(agent, '/swarm invalid', [], new AbortController().signal)
    expect(ctx.sessionProjections.stateOf(session, 'swarm')).toMatchObject({ active: false })
    await activate(ctx, agent)
    expect((await ctx.commands.execute(agent, '/swarm', [], new AbortController().signal))?.result.text)
      .toBe('Swarm mode is on.')
  })

  it('keeps Team mode when Swarm is queried or switched off and rejects subagent control', async () => {
    const { ctx, agent, session } = await setup()
    session.append('collaboration/mode', { mode: 'team' })
    expect(await ctx.commands.execute(agent, '/swarm', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'success', text: 'Swarm mode is off (Agent Teams is on).' } })
    expect(await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'success', text: 'Swarm mode off.' } })
    expect(ctx.sessionProjections.stateOf(session, 'collaborationMode')).toMatchObject({ mode: 'team' })
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)

    const child = makeAgent(ctx, 'swarm-command-child')
    Object.defineProperty(child.session, 'header', {
      value: { ...child.session.header, origin: 'subagent' },
    })
    expect(await ctx.commands.execute(child, '/swarm on', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'error', text: 'Switch collaboration mode from the root session.' } })
  })

  it('uses off when the command has no readable collaboration projection', async () => {
    const { ctx, agent } = await setup()
    const stateOf = vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValueOnce(undefined)
    try {
      expect(await ctx.commands.execute(agent, '/swarm', [], new AbortController().signal))
        .toMatchObject({ result: { kind: 'success', text: 'Swarm mode is off.' } })
    }
    finally {
      stateOf.mockRestore()
    }
  })

  it('ignores lifecycle events for other providers', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'unrelated-provider-events', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const inject = vi.spyOn(agent.ctx, 'inject')
    try {
      const unrelated: SubagentProvider = {
        name: 'other-provider',
        inheritsParentContext: false,
        capabilities: { ...provider.capabilities },
        start: provider.start.bind(provider),
      }
      ctx.emit('subagent/provider-added', unrelated)
      ctx.emit('subagent/provider-removed', unrelated.name)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(inject).not.toHaveBeenCalled()
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      inject.mockRestore()
      detach()
      await fiber.dispose()
    }
  })

  it('reconciles scoped agents, ignores unrelated agents, and cleans up disposed agents', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const inside = makeAgent(ctx, 'scoped-inside', composition.ctx)
    const outside = makeAgent(ctx, 'scoped-outside')
    const insideDetach = ctx.agents.enter(inside, undefined)
    const outsideDetach = ctx.agents.enter(outside, undefined)
    await ctx.agents.announce(inside, 'startup')
    await ctx.agents.announce(outside, 'startup')
    await activate(ctx, inside)
    outside.session.append('swarm/mode', { active: true })
    await vi.waitFor(() => { expect(ctx.sessionProjections.stateOf(outside.session, 'swarm')).toMatchObject({ active: true }) })
    expect(toolNames(ctx, outside)).not.toContain(AGENT_SWARM)

    await ctx.commands.execute(inside, '/swarm off', [], new AbortController().signal)
    expect(toolNames(ctx, inside)).not.toContain(AGENT_SWARM)
    await ctx.commands.execute(inside, '/swarm on', [], new AbortController().signal)
    await vi.waitFor(() => { expect(toolNames(ctx, inside)).toContain(AGENT_SWARM) })
    await ctx.commands.execute(inside, '/swarm on', [], new AbortController().signal)

    let release!: () => void
    provider.gate = () => new Promise<void>((resolve) => { release = resolve })
    const pending = ctx.tools.get(AGENT_SWARM, scopeOf(inside.ctx))?.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(inside))
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
    insideDetach()
    release()
    await pending
    await vi.waitFor(() => { expect(provider.starts[0]?.dispose).toHaveBeenCalledOnce() })
    outsideDetach()
    await fiber.dispose()
  })

  it('reconciles only the scoped agent whose Session owns the mode event', async () => {
    const { ctx, composition, provider } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const first = makeAgent(ctx, 'mode-event-first', composition.ctx)
    const second = makeAgent(ctx, 'mode-event-second', composition.ctx)
    const firstDetach = ctx.agents.enter(first, undefined)
    const secondDetach = ctx.agents.enter(second, undefined)
    const detachFirstSession = composition.ctx.sessions.enter(first.session)
    composition.ctx.sessions.announce(first.session)
    await Promise.all([ctx.agents.announce(first, 'startup'), ctx.agents.announce(second, 'startup')])
    const firstFiber = vi.spyOn(first.ctx, 'inject')
    const secondFiber = vi.spyOn(second.ctx, 'inject')
    try {
      const mode = first.session.append('swarm/mode', { active: true })
      expect(ctx.sessionProjections.stateOf(first.session, 'swarm')).toMatchObject({ active: true })
      await vi.waitFor(() => { expect(firstFiber).toHaveBeenCalledOnce() })
      await vi.waitFor(() => { expect(toolNames(ctx, first)).toContain(AGENT_SWARM) })
      expect(secondFiber).not.toHaveBeenCalled()
      expect(toolNames(ctx, second)).not.toContain(AGENT_SWARM)
      expect(mode.type).toBe('swarm/mode')
    }
    finally {
      firstFiber.mockRestore()
      secondFiber.mockRestore()
      detachFirstSession()
      firstDetach()
      secondDetach()
    }
    expect(provider.starts).toHaveLength(0)
  })

  it('keeps swarm state durable while hiding and restoring AgentSwarm with provider lifecycle', async () => {
    const { ctx, composition, fiber } = await setupWithoutProvider()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'provider-lifecycle', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    try {
      await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      expect(ctx.sessionProjections.stateOf(agent.session, 'swarm')).toMatchObject({ active: true })
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)

      const provider = new SwarmProvider()
      const removeProvider = ctx.subagents.registerProvider(provider)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })

      removeProvider()
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
      expect(ctx.sessionProjections.stateOf(agent.session, 'swarm')).toMatchObject({ active: true })

      ctx.subagents.registerProvider(provider)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
      expect(ctx.sessionProjections.stateOf(agent.session, 'swarm')).toMatchObject({ active: true })
    }
    finally {
      detach()
      await fiber.dispose()
    }
  })

  it('finishes started members when swarm mode is turned off', async () => {
    const { ctx, provider, agent } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await activate(ctx, agent)
    const gate = Promise.withResolvers<undefined>()
    provider.gate = () => gate.promise
    const pending = call(ctx, agent, args(['a', 'b']))
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })

    await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    expect(provider.starts[0]?.request.signal.aborted).toBe(false)
    expect(provider.starts[0]?.dispose).not.toHaveBeenCalled()

    gate.resolve(undefined)
    const result = await pending
    expect(result).toMatchObject({ isError: false })
    if (result.isError) throw new Error('expected swarm success')
    expect(result.value).toMatchObject({ completed: 2, failed: 0, aborted: 0 })
    expect(provider.starts).toHaveLength(2)
    expect(provider.starts.every(fixture => fixture.dispose.mock.calls.length === 1)).toBe(true)
  })

  it('finishes started members when the swarm provider is removed and reuses ownership after restore', async () => {
    const { ctx, composition, fiber } = await setupWithoutProvider()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'provider-removal-owner', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const provider = new SwarmProvider()
    let removeProvider = ctx.subagents.registerProvider(provider)
    try {
      await activate(ctx, agent)
      const gate = Promise.withResolvers<undefined>()
      provider.gate = () => gate.promise
      const firstTool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
      const pending = firstTool?.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })

      removeProvider()
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
      expect(provider.starts[0]?.request.signal.aborted).toBe(false)
      expect(provider.starts[0]?.dispose).not.toHaveBeenCalled()

      gate.resolve(undefined)
      const firstResult = await pending
      expect(firstResult).toMatchObject({
        total: 2, completed: 1, failed: 1, aborted: 0,
        results: [
          { index: 0, status: 'completed' },
          { index: 1, status: 'failed', diagnostic: 'no subagent provider registered for "swarm-test"' },
        ],
      })
      expect(provider.starts[0]?.dispose).toHaveBeenCalledOnce()

      provider.gate = undefined
      removeProvider = ctx.subagents.registerProvider(provider)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
      const reused = await call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
      expect(reused).toMatchObject({ isError: false })
      if (reused.isError) throw new Error('expected restored swarm success')
      expect(reused.value).toMatchObject({ completed: 2, failed: 0, aborted: 0 })
    }
    finally {
      provider.gate = undefined
      removeProvider()
      detach()
      await fiber.dispose()
    }
  })

  it('cancels started members when the Agent is disposed', async () => {
    const { ctx, provider, agent, detach } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await activate(ctx, agent)
    const gate = Promise.withResolvers<undefined>()
    provider.gate = () => gate.promise
    const pending = call(ctx, agent, args(['a', 'b']))
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })

    detach()
    await vi.waitFor(() => { expect(provider.starts[0]?.dispose).toHaveBeenCalledOnce() })
    gate.resolve(undefined)
    await pending
  })

  it('warns when removing a scoped tool fiber fails and still clears ownership', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'fiber-removal-warning', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('remove failed')
      })
      return installed
    })
    await activate(ctx, agent)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to remove AgentSwarm: Error: remove failed')
      })
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      inject.mockRestore()
      warn.mockRestore()
      detach()
    }
    await fiber.dispose()
  })

  it('disposes a partially installed fiber after an initial mount failure and allows retry', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'fiber-install-failure', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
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
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await expect(
        ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal),
      ).rejects.toThrow('first mount failed')
      await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('tool-swarm: failed to reconcile AgentSwarm') as never,
      )
      await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
      await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
    }
    finally {
      inject.mockRestore()
      warn.mockRestore()
      detach()
    }
    await fiber.dispose()
  })

  it('warns when agent-disposed cleanup fails', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'agent-cleanup-warning', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('owner cleanup failed')
      })
      return installed
    })
    await activate(ctx, agent)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      detach()
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to clean up AgentSwarm: Error: owner cleanup failed')
      })
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      inject.mockRestore()
      warn.mockRestore()
    }
    await fiber.dispose()
  })

  it('warns when owner cleanup fails without hiding failed tool-fiber removal', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'independent-cleanup-failures', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    const detachSession = composition.ctx.sessions.enter(agent.session)
    composition.ctx.sessions.announce(agent.session)
    await ctx.agents.announce(agent, 'startup')
    const gate = Promise.withResolvers<undefined>()
    provider.gate = () => gate.promise
    const originalStart = provider.start.bind(provider)
    provider.start = async (request) => {
      const run = await originalStart(request)
      const dispose = run.dispose
      run.dispose = vi.fn(async () => {
        await dispose()
        // The injected owner-disposal failure covers this teardown path.
      })
      return run
    }
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('tool fiber cleanup failed')
      })
      return installed
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let allSettled: ReturnType<typeof rejectOwnerDisposal> | undefined
    try {
      await activate(ctx, agent)
      const pending = call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
      const liveTool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
      expect(liveTool).toBeDefined()
      allSettled = rejectOwnerDisposal(new Error('owned member cleanup failed'))
      detach()
      expect(ctx.agents.get(agent.id)).toBeUndefined()
      gate.resolve(undefined)
      await pending
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to clean up AgentSwarm: Error: tool fiber cleanup failed')
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to clean up AgentSwarm: Error: owned member cleanup failed')
      })
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      gate.resolve(undefined)
      provider.gate = undefined
      allSettled?.mockRestore()
      inject.mockRestore()
      warn.mockRestore()
      detachSession()
      detach()
      await fiber.dispose()
    }
  })

  it('handles owners removed from their map while teardown is being assembled', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'teardown-owner-absence', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalStart = provider.start.bind(provider)
    const providerGate = Promise.withResolvers<undefined>()
    provider.gate = () => providerGate.promise
    provider.start = async (request) => {
      const run = await originalStart(request)
      const dispose = run.dispose
      run.dispose = vi.fn(async () => {
        ctx.agents.list = () => []
        await dispose()
      })
      return run
    }
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await activate(ctx, agent)
      const pending = call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
      await fiber.dispose()
      providerGate.resolve(undefined)
      await pending
      expect(provider.starts[0]?.dispose).toHaveBeenCalledTimes(2)
      expect(warn).not.toHaveBeenCalled()
    }
    finally {
      providerGate.resolve(undefined)
      provider.gate = undefined
      warn.mockRestore()
      detach()
      await fiber.dispose()
    }
  })

  it('does not reinstall swarm tools for an agent disposed during reconciliation', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'disposed-during-reconcile', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    const detachSession = composition.ctx.sessions.enter(agent.session)
    composition.ctx.sessions.announce(agent.session)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      detach()
      return installed
    })

    agent.session.append('swarm/mode', { active: true })
    await vi.waitFor(() => { expect(inject).toHaveBeenCalledOnce() })

    await vi.waitFor(() => {
      expect(ctx.agents.get(agent.id)).toBeUndefined()
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    })
    inject.mockRestore()
    detachSession()
    detach()
    await fiber.dispose()
  })

  it('removes an existing install when its mode changes while installation is awaited', async () => {
    const { ctx, pluginCtx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'existing-install-invalidated', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    const detachSession = composition.ctx.sessions.enter(agent.session)
    composition.ctx.sessions.announce(agent.session)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const installReady = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const awaitInstall = installed.await.bind(installed)
      vi.spyOn(installed, 'await').mockImplementation(function () {
        const pending = installReady.promise.then(() => awaitInstall())
        return Object.assign(pending, installed)
      })
      return installed
    })
    try {
      agent.session.append('swarm/mode', { active: true })
      await vi.waitFor(() => { expect(inject).toHaveBeenCalledOnce() })
      agent.session.append('swarm/mode', { active: false })
      pluginCtx.emit('subagent/provider-removed', provider.name)
      installReady.resolve(undefined)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
      expect(inject).toHaveBeenCalledOnce()
    }
    finally {
      installReady.resolve(undefined)
      inject.mockRestore()
      detachSession()
      detach()
      await fiber.dispose()
    }
  })

  it('rechecks a still-active existing install after awaiting it', async () => {
    const { ctx, pluginCtx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'existing-install-active', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const awaitInstall = installed.await.bind(installed)
      vi.spyOn(installed, 'await').mockImplementation(function () {
        const pending = gate.then(() => awaitInstall())
        return Object.assign(pending, installed)
      })
      return installed
    })
    try {
      const activating = ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await vi.waitFor(() => { expect(inject).toHaveBeenCalledOnce() })
      agent.session.append('swarm/mode', { active: true })
      pluginCtx.emit('subagent/provider-added', provider)
      release()
      await activating
      expect(toolNames(ctx, agent)).toContain(AGENT_SWARM)
      expect(inject).toHaveBeenCalledOnce()
    }
    finally {
      release()
      inject.mockRestore()
      detach()
      await fiber.dispose()
    }
  })

  it('cleans up a failed replacement install without discarding its existing owner', async () => {
    const { ctx, composition, fiber } = await setupWithoutProvider()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'failed-replacement-install', composition.ctx)
    const provider = new SwarmProvider()
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const removeProvider = ctx.subagents.registerProvider(provider)
    try {
      await activate(ctx, agent)
      removeProvider()
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
      inject.mockImplementationOnce((dependencies, callback) => {
        const installed = originalInject(dependencies, (runtimeCtx) => {
          callback(runtimeCtx)
          throw new Error('replacement mount failed')
        })
        return installed
      })
      ctx.subagents.registerProvider(provider)
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
      try {
        await vi.waitFor(() => {
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('replacement mount failed') as never)
        })
        expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
      }
      finally {
        warn.mockRestore()
      }
    }
    finally {
      inject.mockRestore()
      detach()
      await fiber.dispose()
    }
  })

  it('reports failed-install disposal and owner cleanup independently', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'failed-install-cleanup-errors', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    const detachSession = composition.ctx.sessions.enter(agent.session)
    composition.ctx.sessions.announce(agent.session)
    await ctx.agents.announce(agent, 'startup')
    const gate = Promise.withResolvers<undefined>()
    provider.gate = () => gate.promise
    const originalStart = provider.start.bind(provider)
    provider.start = async (request) => {
      const run = await originalStart(request)
      const dispose = run.dispose
      run.dispose = vi.fn(async () => {
        await dispose()
        // The injected owner-disposal failure covers this teardown path.
      })
      return run
    }
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    let mountTool: ReturnType<Context['tools']['get']>
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, (runtimeCtx) => {
        callback(runtimeCtx)
        mountTool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
        void mountTool?.execute(args(['a', 'b'], { max_concurrency: 1 }), directExecution(agent))
        throw new Error('install with running member failed')
      })
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('fiber cleanup failed')
      })
      return installed
    })
    const allSettled = rejectOwnerDisposal(new Error('member cleanup failed'))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await expect(ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal))
        .rejects.toThrow('install with running member failed')
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
      gate.resolve(undefined)
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('fiber cleanup failed'))
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to clean up AgentSwarm owner: Error: member cleanup failed')
      })
    }
    finally {
      gate.resolve(undefined)
      provider.gate = undefined
      allSettled.mockRestore()
      inject.mockRestore()
      warn.mockRestore()
      detachSession()
      detach()
      await fiber.dispose()
    }
  })

  it('suppresses reconciliation warnings when a failed install outlives its Agent', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent()
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'removed-failed-install', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, (runtimeCtx) => {
        callback(runtimeCtx)
        throw new Error('removed during failed install')
      })
      const awaitInstall = installed.await.bind(installed)
      vi.spyOn(installed, 'await').mockImplementation(function () {
        const pending = awaitInstall()
        void pending.catch(() => { queueMicrotask(() => { detach() }) })
        return Object.assign(pending, installed)
      })
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('removed fiber cleanup failed')
      })
      return installed
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await expect(ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal))
        .rejects.toThrow('removed during failed install')
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith('tool-swarm: failed to dispose AgentSwarm after install error: Error: removed fiber cleanup failed')
      })
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('failed to reconcile AgentSwarm') as never)
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      inject.mockRestore()
      warn.mockRestore()
      detach()
      await fiber.dispose()
    }
  })

  it('does not share pending uninstalls between distinct tool fibers for one Agent', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'fiber-specific-uninstall', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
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

    try {
      await activate(ctx, agent)
      const turningOff = ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
      await firstDisposeStarted.promise
      const turningOn = ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await Promise.resolve()
      expect(inject).toHaveBeenCalledOnce()

      releaseFirstDispose.resolve(undefined)
      await Promise.all([turningOff, turningOn])
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
      expect(inject).toHaveBeenCalledTimes(2)

      await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
      await vi.waitFor(() => { expect(secondDispose).toHaveBeenCalledOnce() })
    }
    finally {
      releaseFirstDispose.resolve(undefined)
      inject.mockRestore()
      detach()
    }
    await fiber.dispose()
  })

  it('waits for pending owner cleanup before installing a replacement', async () => {
    const { ctx, composition, provider, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'owner-cleanup-sharing', composition.ctx)
    let detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const cleanupStarted = Promise.withResolvers<undefined>()
    const releaseCleanup = Promise.withResolvers<undefined>()
    const originalStart = provider.start.bind(provider)
    provider.gate = () => new Promise<void>(() => {})
    provider.start = async (request) => {
      const run = await originalStart(request)
      const originalDispose = run.dispose
      run.dispose = vi.fn(async () => {
        cleanupStarted.resolve(undefined)
        await releaseCleanup.promise
        await originalDispose()
      })
      return run
    }

    try {
      await activate(ctx, agent)
      const pending = call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })

      detach()
      await cleanupStarted.promise
      detach = ctx.agents.enter(agent, undefined)
      const reenter = ctx.agents.announce(agent, 'startup')
      const reactivating = ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await Promise.resolve()
      await Promise.resolve()
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)

      releaseCleanup.resolve(undefined)
      await Promise.all([reenter, reactivating, pending])
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
    }
    finally {
      releaseCleanup.resolve(undefined)
      provider.gate = undefined
      detach()
    }
    await fiber.dispose()
  })

  it('does not let a delayed old lifecycle cleanup remove a replacement installation', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'swarm-lifecycle-reentry', composition.ctx)
    let detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const oldDisposeStarted = Promise.withResolvers<undefined>()
    const releaseOldDispose = Promise.withResolvers<undefined>()
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    let first = true
    inject.mockImplementation((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      if (!first) return installed
      first = false
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        oldDisposeStarted.resolve(undefined)
        await releaseOldDispose.promise
        await dispose()
      })
      return installed
    })
    try {
      await activate(ctx, agent)
      detach()
      await oldDisposeStarted.promise
      detach = ctx.agents.enter(agent, undefined)
      const reenter = ctx.agents.announce(agent, 'startup')
      const reactivating = ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })

      releaseOldDispose.resolve(undefined)
      await Promise.all([reenter, reactivating])
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
      const replacementTool = ctx.tools.get(AGENT_SWARM, scopeOf(agent.ctx))
      await expect(call(ctx, agent, args(['a'], { max_concurrency: 1 })))
        .resolves.not.toMatchObject({ isError: true, error: { message: 'AgentSwarm owner is disposed' } })
      expect(replacementTool).toBeDefined()
    }
    finally {
      releaseOldDispose.resolve(undefined)
      inject.mockRestore()
      detach()
    }
    await fiber.dispose()
  })

  it('installs a replacement after pending owner cleanup rejects', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'rejected-owner-cleanup', composition.ctx)
    let detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const cleanupStarted = Promise.withResolvers<undefined>()
    const cleanupResult = Promise.withResolvers<never>()
    const originalAllSettled = Promise.allSettled.bind(Promise)
    const allSettled = vi.spyOn(Promise, 'allSettled').mockImplementation((promises) => {
      if (!new Error().stack?.includes('disposeOwner')) return originalAllSettled(promises)
      cleanupStarted.resolve(undefined)
      return cleanupResult.promise
    })
    const inject = vi.spyOn(agent.ctx, 'inject')
    try {
      await activate(ctx, agent)
      detach()
      await cleanupStarted.promise
      detach = ctx.agents.enter(agent, undefined)
      const reenter = ctx.agents.announce(agent, 'startup')
      const reactivating = ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
      await Promise.resolve()
      await Promise.resolve()
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)

      cleanupResult.reject(new Error('owner cleanup rejected'))
      await Promise.all([reenter, reactivating])
      await vi.waitFor(() => { expect(toolNames(ctx, agent)).toContain(AGENT_SWARM) })
      expect(inject).toHaveBeenCalledTimes(2)
    }
    finally {
      cleanupResult.reject(new Error('owner cleanup rejected'))
      allSettled.mockRestore()
      inject.mockRestore()
      detach()
    }
    await fiber.dispose()
  })

  it('waits for in-flight reconciliation before unloading dynamic tools', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const agent = makeAgent(ctx, 'teardown-reconcile', composition.ctx)
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    const originalInject = agent.ctx.inject.bind(agent.ctx)
    const inject = vi.spyOn(agent.ctx, 'inject')
    const firstDisposeStarted = Promise.withResolvers<undefined>()
    const releaseFirstDispose = Promise.withResolvers<undefined>()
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

    await activate(ctx, agent)
    const turningOff = ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal)
    await firstDisposeStarted.promise
    try {
      let unloaded = false
      const unloading = fiber.dispose().then(() => { unloaded = true })
      await Promise.resolve()
      await Promise.resolve()
      expect(unloaded).toBe(false)

      releaseFirstDispose.resolve(undefined)
      await Promise.all([turningOff, unloading])
      expect(unloaded).toBe(true)
    }
    finally {
      releaseFirstDispose.resolve(undefined)
      await turningOff.catch(() => undefined)
      inject.mockRestore()
      detach()
    }
  })

  it('ignores agents outside an unscoped composition and reconciles already-live agents on mount', async () => {
    const { ctx, provider } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 }, false)
    const agent = makeAgent(ctx, 'unscoped-existing')
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    agent.session.append('swarm/mode', { active: true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    detach()

    const liveCtx = new Context()
    contexts.push(liveCtx)
    await liveCtx.plugin(SessionStore)
    await liveCtx.plugin(SessionProjectionRegistry)
    await liveCtx.plugin(SystemPrompt)
    await liveCtx.plugin(ToolRuntime)
    await liveCtx.plugin(CommandRuntime)
    await liveCtx.plugin(SubagentRuntime)
    await liveCtx.plugin(AgentRegistry)
    liveCtx.subagents.registerProvider(provider)
    const live = makeAgent(liveCtx, 'live-before-mount')
    liveCtx.sessions.enter(live.session)
    live.session.append('swarm/mode', { active: true })
    const liveDetach = liveCtx.agents.enter(live, undefined)
    await liveCtx.agents.announce(live, 'startup')
    const fiber = await liveCtx.plugin({
      name: 'tool-swarm', inject,
      apply: (pluginCtx: Context, pluginConfig: Parameters<typeof apply>[1]) => {
        apply(pluginCtx, pluginConfig)
      },
    }, { provider: provider.name, maxConcurrency: 2, maxItems: 8 })
    await vi.waitFor(() => { expect(liveCtx.sessionProjections.stateOf(live.session, 'swarm')).toMatchObject({ active: true }) })
    expect(toolNames(liveCtx, live)).not.toContain(AGENT_SWARM)
    liveDetach()
    await fiber.dispose()
  })

  it('never installs AgentSwarm on a seeded subagent that inherits swarm mode', async () => {
    const { ctx, composition, fiber } = await setupWithoutAgent({ maxConcurrency: 2, maxItems: 8 })
    if (composition === undefined) throw new Error('expected scoped composition')
    const parent = makeAgent(ctx, 'swarm-parent', composition.ctx)
    const parentDetach = ctx.agents.enter(parent, undefined)
    const parentSessionDetach = composition.ctx.sessions.enter(parent.session)
    composition.ctx.sessions.announce(parent.session)
    await ctx.agents.announce(parent, 'startup')
    await activate(ctx, parent)
    const child = makeAgent(ctx, 'swarm-fork-child', composition.ctx)
    child.session.append('swarm/mode', { active: true })
    Object.defineProperty(child.session, 'header', {
      value: { ...child.session.header, origin: 'subagent' },
    })
    const childDetach = ctx.agents.enter(child, undefined)
    await ctx.agents.announce(child, 'startup')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ctx.sessionProjections.stateOf(child.session, 'swarm')).toMatchObject({ active: true })
    expect(toolNames(ctx, child)).not.toContain(AGENT_SWARM)
    parentSessionDetach()
    parentDetach()
    childDetach()
    await fiber.dispose()
  })

  it('rejects invalid templates, item counts, duplicates, and excessive concurrency before starting', async () => {
    const { ctx, provider, agent } = await setup()
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    for (const input of [
      { prompt_template: 'no placeholder', items: ['a', 'b'] },
      args(['a']), args(Array.from({ length: 9 }, (_, i) => String(i))),
      args(['a', 'a']), args(['a', 'b'], { max_concurrency: 3 }),
    ]) {
      await expect(call(ctx, agent, input)).resolves.toMatchObject({ isError: true })
    }
    expect(provider.starts).toHaveLength(0)
  })

  it('renders prompts, enforces bounded concurrency, returns ordered output, and disposes every run', async () => {
    const { ctx, provider, agent, session } = await setup()
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    provider.outcome = { output: [{ type: 'text', text: 'answer ' }], stopReason: 'completed' }
    provider.gate = () => Promise.resolve()
    const result = await call(ctx, agent, args())
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected swarm success')
    const value = result.value as unknown as SwarmResult
    expect(value).toMatchObject({ total: 3, completed: 3, failed: 0, aborted: 0 })
    expect(value.results.map(member => member.index)).toEqual([0, 1, 2])
    expect(value.results.map(member => member.item)).toEqual(['a', 'b', 'c'])
    expect(value.results.map(member => member.prompt)).toEqual(['work a', 'work b', 'work c'])
    expect(provider.maxActive).toBe(2)
    expect(provider.starts.every(fixture => fixture.request.catalogTag === 'swarm')).toBe(true)
    expect(provider.starts.every(fixture => fixture.dispose.mock.calls.length === 1)).toBe(true)
    expect(ctx.sessionProjections.snapshot(session).values.subagentCatalog?.every(entry => entry.tag === 'swarm')).toBe(true)
    expect(result.content[0]).toMatchObject({ type: 'text' })
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain('Swarm: 3 completed, 0 failed, 0 aborted.')
  })

  it('constructs the tool schema without registering it or mutating the session', () => {
    const ctx = new Context()
    contexts.push(ctx)
    const session = Session.create(SessionId('schema-parent'))
    const agent = { id: session.id, session } as Agent
    const owner = createSwarmOwner()
    const tool = createSwarmTool(ctx, {
      provider: 'swarm-test', maxConcurrency: 2, maxItems: 8,
    }, agent, owner)

    expect(tool.name).toBe(AGENT_SWARM)
    expect(session.snapshotEvents()).toEqual([])
    expect(owner.runs.size).toBe(0)
  })

  it('shares repeated owner cleanup while an active member settles', async () => {
    const owner = createSwarmOwner()
    const run = runWith(new Promise<SubagentResult>(() => {}))
    const settlement = Promise.resolve()
    owner.runs.set(run, { settlement, dispose: async () => {} })
    owner.controller.abort()

    await Promise.all([owner.cleanup(), owner.cleanup()])
    expect(owner.disposed).toBe(true)
  })

  it('shares an in-flight owner cleanup across repeated disposal notifications', async () => {
    const { ctx, provider, agent, detach } = await setup({ maxConcurrency: 1, maxItems: 8 })
    const entered = ctx.agents.get(agent.id)
    if (entered === undefined) throw new Error('expected entered agent')
    await activate(ctx, agent)
    const gate = Promise.withResolvers<undefined>()
    provider.gate = () => gate.promise
    const originalStart = provider.start.bind(provider)
    provider.start = async (request) => {
      const run = await originalStart(request)
      const dispose = run.dispose
      run.dispose = vi.fn(async () => {
        await Promise.resolve()
        ctx.emit(scopeTarget(agent, agent), 'agent/disposed', { agent })
        await dispose()
      })
      return run
    }
    try {
      const pending = call(ctx, agent, args(['a', 'b'], { max_concurrency: 1 }))
      await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
      detach()
      gate.resolve(undefined)
      await pending
      await vi.waitFor(() => { expect(provider.starts[0]?.dispose).toHaveBeenCalled() })
      expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    }
    finally {
      gate.resolve(undefined)
      provider.gate = undefined
      detach()
    }
  })

  it('retains partial output and failures while other members complete', async () => {
    const { ctx, provider, agent } = await setup({ maxConcurrency: 3, maxItems: 8 })
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    provider.outcome = (request) => {
      const prompt = request.prompt[0]
      const item = prompt?.type === 'text' ? prompt.text : ''
      if (item === 'work b') {
        return { output: [{ type: 'text', text: 'partial' }], stopReason: 'error', diagnostic: 'member failed' }
      }
      return { output: [{ type: 'text', text: 'answer ' + item }], stopReason: 'completed' }
    }
    const result = await call(ctx, agent, args())
    if (result.isError) throw new Error('expected aggregate success')
    const value = result.value as unknown as SwarmResult
    expect(value).toMatchObject({ completed: 2, failed: 1, aborted: 0 })
    expect(value.results[1]).toMatchObject({ output: 'partial', diagnostic: 'member failed', status: 'failed' })
    expect(provider.starts.every(fixture => fixture.dispose.mock.calls.length === 1)).toBe(true)
  })

  it('cancellation aborts started members, prevents queued starts, and disposes every started run', async () => {
    const { ctx, provider, agent } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    let release!: () => void
    provider.gate = () => new Promise<void>((resolve) => {
      release = resolve
      provider.starts[0]?.request.signal.addEventListener('abort', () =>{  resolve() }, { once: true })
    })
    const controller = new AbortController()
    const pending = call(ctx, agent, args(), controller.signal)
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
    controller.abort()
    const result = await pending
    release()
    expect(result).toMatchObject({ isError: true, error: { message: 'tool call aborted' } })
    expect(provider.starts).toHaveLength(1)
    expect(provider.starts[0]?.dispose).toHaveBeenCalled()
  })

  it('unloading disposes active members and removes projection and tools', async () => {
    const { ctx, provider, fiber, agent, session } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    let release!: () => void
    provider.gate = () => new Promise<void>((resolve) => {
      release = resolve
      provider.starts[0]?.request.signal.addEventListener('abort', () =>{  resolve() }, { once: true })
    })
    const pending = call(ctx, agent, args())
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
    await fiber.dispose()
    await pending
    release()
    expect(provider.starts[0]?.dispose).toHaveBeenCalled()
    expect(ctx.sessionProjections.stateOf(session, 'swarm')).toBeUndefined()
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
  })

  it('reconciles provider removal and keeps the command usable when persistence is unconfirmed', async () => {
    const { ctx, fiber, agent, disposeProvider } = await setup()
    await activate(ctx, agent)
    disposeProvider()
    await vi.waitFor(() => { expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM) })
    expect(await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'success', text: 'Swarm mode on.' } })
    expect(toolNames(ctx, agent)).not.toContain(AGENT_SWARM)
    vi.spyOn(ctx.sessionPersistence, 'flushSession').mockResolvedValueOnce(false)
    expect(await ctx.commands.execute(agent, '/swarm off', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'error', text: 'Swarm mode changed, but persistence was not confirmed.' } })
    expect(await ctx.commands.execute(agent, '/swarm', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'success', text: 'Swarm mode is off.' } })
    await fiber.dispose()
  })

  it('does not report slash-command success without an active durable writer', async () => {
    const { ctx, agent } = await setup()
    vi.spyOn(ctx.sessionPersistence, 'flushSession').mockResolvedValue(false)
    expect(await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal))
      .toMatchObject({ result: { kind: 'error', text: 'Swarm mode changed, but persistence was not confirmed.' } })
  })

  it('stops waiting for startup on cancellation and disposes a late run', async () => {
    const { ctx, provider, agent } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    let releaseStart!: () => void
    const originalStart = provider.start.bind(provider)
    provider.start = async (request) => {
      await new Promise<void>((resolve) => {
        releaseStart = resolve
        request.signal.addEventListener('abort', () =>{  resolve() }, { once: true })
      })
      return originalStart(request)
    }
    const controller = new AbortController()
    const pending = call(ctx, agent, args(), controller.signal)
    await vi.waitFor(() => { expect(releaseStart).toBeTypeOf('function') })
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ isError: true, error: { message: 'tool call aborted' } })
    await vi.waitFor(() => { expect(provider.starts).toHaveLength(1) })
    await vi.waitFor(() => { expect(provider.starts[0]?.dispose).toHaveBeenCalledOnce() })
    expect(provider.starts).toHaveLength(1)
  })

  it('waits for late startup disposal during owner cleanup', async () => {
    const { ctx, provider, agent } = await setup({ maxConcurrency: 1, maxItems: 8 })
    await ctx.commands.execute(agent, '/swarm on', [], new AbortController().signal)
    const owner = createSwarmOwner()
    const tool = createSwarmTool(ctx, {
      provider: 'swarm-test', maxConcurrency: 1, maxItems: 8,
    }, agent, owner)
    const startup = deferred<SubagentRun>()
    const start = vi.fn(() => startup.promise)
    provider.start = start
    let releaseDispose!: () => void
    const dispose = vi.fn(() => new Promise<void>((resolve) => { releaseDispose = resolve }))
    const pending = tool.execute(args(), directExecution(agent))
    await vi.waitFor(() => { expect(start).toHaveBeenCalledOnce() })
    const cleanup = owner.cleanup()
    startup.resolve(runWith(Promise.resolve({ output: [], stopReason: 'completed' }), dispose))
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
    let cleaned = false
    void cleanup.then(() => { cleaned = true })
    await Promise.resolve()
    expect(cleaned).toBe(false)
    releaseDispose()
    await cleanup
    await pending
    expect(cleaned).toBe(true)
  })
})
