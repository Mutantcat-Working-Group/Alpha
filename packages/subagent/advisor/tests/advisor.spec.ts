import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime, { type ToolRunContext } from '@mutantcat/dsh-tools'
import type { Agent } from '@mutantcat/dsh-agent'
import { Session, SessionId } from '@mutantcat/dsh-session'
import { ToolCallId } from '@mutantcat/dsh-llm'
import SubagentRuntime, {
  type SubagentProvider, type SubagentResult, type SubagentRun, type ResolvedSubagentStartRequest,
} from '@mutantcat/dsh-subagent'
import { SettingsProvider } from '@mutantcat/dsh-settings'
import { ADVISOR_SETTINGS_NAMESPACE, AdvisorSettingsSchema } from '@mutantcat/dsh-advisor-mode'
import * as Advisor from '../src/index.ts'

class MemorySettings extends SettingsProvider {
  readonly writable = true
  private storedDocument: Record<string, unknown> = {}

  constructor(ctx: Context, document: Record<string, unknown> = {}) {
    super(ctx)
    this.storedDocument = document
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(this.storedDocument)
  }

  protected persist(_ns: string, section: Record<string, unknown>): Promise<void> {
    this.storedDocument = section
    return Promise.resolve()
  }

}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const enabledModel = { provider: 'advisor-provider', model: 'advisor-model', reasoningEffort: 'high' }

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
  document?: Record<string, unknown>,
  beforeAdvisor?: (ctx: Context) => void,
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(MemorySettings, document)
  await ctx.plugin(SubagentRuntime)
  beforeAdvisor?.(ctx)
  const fiber = await ctx.plugin(Advisor)
  return { ctx, fiber }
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

async function enableAdvisor(
  ctx: Context,
  model: { provider: string; model: string; reasoningEffort?: string } = enabledModel,
): Promise<void> {
  await ctx.settings.update(ADVISOR_SETTINGS_NAMESPACE, { enabled: true, model })
}

describe('advisor', () => {
  it('registers its schema, follows settings, calls the advisor, and unloads', async () => {
    const { ctx, fiber } = await mountAdvisor()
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

    expect(ctx.settings.describe().map(entry => entry.ns)).toContain('advisor-mode')
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    await ctx.settings.update('advisor-mode', {
      enabled: true,
      model: { provider: 'advisor-provider', model: 'advisor-model', reasoningEffort: 'high' },
    })
    expect(ctx.tools.get('ask_advisor')).toBeDefined()
    await ctx.settings.update('advisor-mode', { enabled: false })
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    await ctx.settings.update('advisor-mode', { enabled: true })
    expect(ctx.tools.get('ask_advisor')).toBeDefined()

    const id = SessionId('advisor-parent')
    const agent = { id, session: Session.create(id), ctx } as unknown as Agent
    const signal = new AbortController().signal
    const exec = {
      agent, signal, callId: ToolCallId('advisor-call'), name: 'ask_advisor',
      arguments: { question: 'Which design?', context: 'Two options' },
      deferContext() {},
    } as unknown as ToolRunContext
    const tool = ctx.tools.get('ask_advisor')!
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
    expect(starts[0]?.toolFilter).toEqual({ deny: ['ask_advisor'] })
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
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    expect(ctx.settings.describe().map(entry => entry.ns)).not.toContain('advisor-mode')
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('inactive context')
    expect(starts).toHaveLength(2)
  })

  it('reconciles spawn provider additions and removals without duplicate registration', async () => {
    const { ctx } = await mountAdvisor()
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    const removeSpawn = ctx.subagents.registerProvider(spawnProvider())
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()

    ctx.subagents.registerProvider({ ...spawnProvider(), name: 'other' })
    removeSpawn()
    await enableAdvisor(ctx)
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()

    ctx.subagents.registerProvider(spawnProvider())
    const removeReplacement = ctx.subagents.registerProvider({ ...spawnProvider(), name: 'other-replacement' })
    const registered = ctx.tools.get('ask_advisor')
    expect(registered).toBeDefined()
    ctx.subagents.registerProvider({ ...spawnProvider(), name: 'another' })
    ctx.emit('subagent/provider-added', { ...spawnProvider(), name: 'unrelated' })
    ctx.emit('subagent/provider-removed', 'unrelated')
    expect(ctx.tools.get('ask_advisor')).toBe(registered)

    await ctx.settings.update(ADVISOR_SETTINGS_NAMESPACE, { enabled: false })
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    await enableAdvisor(ctx)
    expect(ctx.tools.get('ask_advisor')).toBeDefined()
    await ctx.settings.update(ADVISOR_SETTINGS_NAMESPACE, { enabled: false })
    removeReplacement()
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
  })

  it('keeps the tool registered for an enabled model with no provider', async () => {
    const { ctx } = await mountAdvisor()
    await enableAdvisor(ctx)
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
    const remove = ctx.subagents.registerProvider(spawnProvider())
    expect(ctx.tools.get('ask_advisor')).toBeDefined()
    expect(ctx.tools.get('ask_advisor')).toBeDefined()
    remove()
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
  })

  it('registers from stored settings at startup, preserves unrelated settings, and disposes the active tool', async () => {
    const { ctx } = await mountAdvisor({
      [ADVISOR_SETTINGS_NAMESPACE]: { enabled: true, model: enabledModel },
    })
    ctx.subagents.registerProvider(spawnProvider())
    const tool = ctx.tools.get('ask_advisor')
    expect(tool).toBeDefined()
    ctx.settings.register('other', AdvisorSettingsSchema)
    await ctx.settings.update('other', { enabled: true })
    expect(ctx.tools.get('ask_advisor')).toBe(tool)
    await ctx.settings.replace(ADVISOR_SETTINGS_NAMESPACE, {})
    expect(ctx.tools.get('ask_advisor')).toBeUndefined()
  })

  it('keeps the startup registration when spawn is announced again', async () => {
    const { ctx } = await mountAdvisor({
      [ADVISOR_SETTINGS_NAMESPACE]: { enabled: true, model: enabledModel },
    }, (child) => {
      child.subagents.registerProvider(spawnProvider())
    })
    const tool = ctx.tools.get('ask_advisor')
    expect(tool).toBeDefined()
    ctx.emit('subagent/provider-added', spawnProvider())
    expect(ctx.tools.get('ask_advisor')).toBe(tool)
  })

  it('stays unregistered when the settings namespace is absent', () => {
    const registerTool = vi.fn()
    const register = vi.fn()
    const ctx = {
      settings: { get: () => undefined, register },
      subagents: { getProvider: () => undefined },
      tools: { register: registerTool },
      effect: vi.fn(),
      on: vi.fn(),
    } as unknown as Context

    Advisor.apply(ctx)

    expect(register).toHaveBeenCalledWith(ADVISOR_SETTINGS_NAMESPACE, expect.anything())
    expect(registerTool).not.toHaveBeenCalled()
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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

    await ctx.settings.update(ADVISOR_SETTINGS_NAMESPACE, { enabled: false })
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('advisor mode is disabled or has no advisor model')
    await ctx.settings.update(ADVISOR_SETTINGS_NAMESPACE, { model: undefined })
    await expect(tool.execute(exec.arguments, exec)).rejects.toThrow('advisor mode is disabled or has no advisor model')
    await enableAdvisor(ctx)
    const parentless = executionContext(ctx, false)
    await expect(tool.execute(parentless.exec.arguments, parentless.exec)).rejects.toThrow('ask_advisor requires a calling agent')
    parentless.controller.abort()
    const cancelled = executionContext(ctx)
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
    await enableAdvisor(ctx, { provider: 'advisor-provider', model: 'advisor-model' })
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

    await expect(tool.execute(exec.arguments, exec)).resolves.toEqual({ text: 'first second' })
    expect(starts[0]?.prompt).toEqual([{
      type: 'text',
      text: 'Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\nWhich design?',
    }])
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model' })
    expect(starts[0]?.agentOptions).not.toHaveProperty('reasoningEffort')
  })

  it('drops a saved reasoning effort only when the resolved model declares other efforts', async () => {
    const resolveModelInfo = vi.fn(async (_provider: string, _model: string) => ({
      provider: 'advisor-provider',
      id: 'advisor-model',
      name: 'Advisor',
      reasoning: { efforts: [{ id: 'low', name: 'Low' }] },
    }))
    const { ctx } = await mountAdvisor()
    ctx.provide('llm', { resolveModelInfo } as never)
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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)

    await ctx.tools.get('ask_advisor')!.execute(exec.arguments, exec)

    expect(resolveModelInfo).toHaveBeenCalledWith('advisor-provider', 'advisor-model')
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model' })
  })

  it('drops a saved reasoning effort when the resolved model has no reasoning metadata', async () => {
    const { ctx } = await mountAdvisor()
    const resolveModelInfo = vi.fn(async () => ({
      provider: 'advisor-provider',
      id: 'advisor-model',
      name: 'Advisor',
    }))
    ctx.provide('llm', { resolveModelInfo } as never)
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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

    await tool.execute(exec.arguments, exec)
    expect(starts[0]?.agentOptions).toEqual({ provider: 'advisor-provider', model: 'advisor-model' })

    resolveModelInfo.mockRejectedValueOnce(new Error('adapter unavailable'))
    await tool.execute(exec.arguments, exec)
    expect(starts[1]?.agentOptions).toMatchObject({ reasoningEffort: 'high' })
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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)

    expect(ctx.get('llm')).toBeUndefined()
    await ctx.tools.get('ask_advisor')!.execute(exec.arguments, exec)

    expect(starts[0]?.agentOptions).toMatchObject({ reasoningEffort: 'high' })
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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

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
    await enableAdvisor(ctx)
    const { exec } = executionContext(ctx)
    const tool = ctx.tools.get('ask_advisor')!

    const pending = tool.execute(exec.arguments, exec)
    await vi.waitFor(() =>{  expect(ctx.subagents.getProvider('spawn')).toBeDefined() })
    expect(events).toEqual([])
    resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: 'settled' }] })
    await expect(pending).resolves.toEqual({ text: 'settled' })
    expect(events).toEqual(['dispose'])
  })
})
