import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import type { Agent } from '@mutantcat/dsh-agent'
import { agentCarrier } from '@mutantcat/dsh-agent'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@mutantcat/dsh-agent-loop-testkit'
import { createUserMessage, HarnessError, ToolCallId } from '@mutantcat/dsh-llm'
import { SessionId } from '@mutantcat/dsh-session'
import SubagentRuntime from '@mutantcat/dsh-subagent'
import * as control from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SubagentRuntime)
  const fiber = await ctx.plugin(control)
  const handle = await ctx.agents.create({ sessionId: SessionId('waiting') })
  const other = await harness.create(SessionId('other'))
  return { ctx, harness, fiber, handle, agent: handle.agent, other }
}

function input(text = 'new input') {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Wait until the tool body has entered before triggering competing events. */
async function startWait(
  ctx: Context,
  agent: Agent,
  args: unknown = {},
  signal = new AbortController().signal,
  callId = 'wait',
  rootCallId = callId,
) {
  const entered = Promise.withResolvers<undefined>()
  const off = ctx.on('tools/execute', (exec, next) => {
    const result = next()
    if (exec.name === 'wait_agent' && exec.agent === agent) entered.resolve(undefined)
    return result
  })
  const result = ctx.tools.execute({
    name: 'wait_agent',
    callId: ToolCallId(callId),
    rootCallId: ToolCallId(rootCallId),
    arguments: args,
    agent,
    signal,
  })
  await entered.promise
  off()
  return { result }
}

function text(result: Awaited<ReturnType<Context['tools']['execute']>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

describe('wait_agent', () => {
  it('registers without Team policy and leaves pending input for normal admission', async () => {
    const { ctx, agent, harness } = await setup()
    const schemas = ctx.tools.schemas().filter(schema => schema.name === 'wait_agent')
    expect(schemas).toHaveLength(1)
    expect(schemas[0]?.description).toContain('next step')
    expect(JSON.stringify(schemas[0])).not.toMatch(/\b(?:Team|teammate|Lead)\b/)

    const message = input()
    agent.inject(message)
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep.map(item => item.id)).toEqual([message.id])
    expect(harness.claim(agent, 'next-step', 1).map(item => item.id)).toEqual([message.id])

    vi.useFakeTimers()
    const later = await startWait(ctx, agent, { timeout_ms: 10_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await later.result).toMatchObject({ isError: false, value: { timedOut: true } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns for reported pending input to a different model tool call', async () => {
    const { ctx, agent } = await setup()
    agent.inject(input('reported'))
    expect(await (await startWait(ctx, agent)).result).toMatchObject({ isError: false, value: { timedOut: false } })
    const next = await startWait(ctx, agent, {}, undefined, 'next-call')
    expect(await next.result).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('does not return again in one model tool call for pending input an earlier wait already reported', async () => {
    const { ctx, agent } = await setup()
    agent.inject(input('reported'))
    expect(await (await startWait(ctx, agent, {}, undefined, 'code:ptc:1', 'code')).result)
      .toMatchObject({ isError: false, value: { timedOut: false } })

    vi.useFakeTimers()
    const repeated = await startWait(ctx, agent, { timeout_ms: 10_000 }, undefined, 'code:ptc:2', 'code')
    let returned = false
    void repeated.result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input('new'))
    expect(await repeated.result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns to concurrent model calls when input is already pending', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    agent.inject(input('pending'))
    const waits = await Promise.all([
      startWait(ctx, agent, {}, undefined, 'first'),
      startWait(ctx, agent, {}, undefined, 'second'),
    ])
    const results: unknown[] = []
    for (const wait of waits) void wait.result.then((result) => { results.push(result) })
    await vi.advanceTimersByTimeAsync(0)
    expect(results).toEqual([
      expect.objectContaining({ isError: false, value: { timedOut: false } }),
      expect.objectContaining({ isError: false, value: { timedOut: false } }),
    ])
    expect(vi.getTimerCount()).toBe(0)
    expect(agent.inbox.nextStep).toHaveLength(1)
  })

  it('wakes only for caller next-step input, including while other agents are idle', async () => {
    const { ctx, agent, other } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent, { timeout_ms: 10_000 })
    let returned = false
    void result.then(() => { returned = true })
    agent.inbox.splice('next-turn', 0, 0, [input('queued')])
    other.inject(input('someone else'))
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input('steering'))
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(agent.inbox.nextStep).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends concurrent waits on input without consuming it', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const first = await startWait(ctx, agent, { timeout_ms: 10_000 })
    const second = await startWait(ctx, agent, { timeout_ms: 10_000 })
    let returned = false
    void first.result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input())
    for (const result of await Promise.all([first.result, second.result])) {
      expect(result).toMatchObject({ isError: false, value: { timedOut: false } })
    }
    expect(agent.inbox.nextStep).toHaveLength(1)
    agent.inbox.clear()
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    const later = await startWait(ctx, agent, { timeout_ms: 10_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await later.result).toMatchObject({ isError: false, value: { timedOut: true } })
  })

  it.each(['input', 'timeout', 'cancel', 'dispose', 'unload'] as const)(
    'removes its subscriptions after %s',
    async (settlement) => {
      const { ctx, agent, handle, fiber } = await setup()
      vi.useFakeTimers()
      const listeners = () => ['agent/inbox/inserted', 'agent/disposed'].map(name =>
        ctx.events.dispatch('emit', [agentCarrier(agent), name, { agent }]).length)
      const baseline = listeners()
      const controller = new AbortController()
      const { result } = await startWait(ctx, agent, { timeout_ms: 10_000 }, controller.signal)
      expect(listeners()).toEqual(baseline.map(count => count + 1))
      switch (settlement) {
        case 'input': agent.inject(input()); break
        case 'timeout': await vi.advanceTimersByTimeAsync(10_000); break
        case 'cancel': controller.abort(new Error('stop waiting')); break
        case 'dispose': await handle.dispose(); break
        case 'unload': await fiber.dispose(); break
      }
      await result
      expect(listeners()).toEqual(baseline)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('subscribes before checking pending input', async () => {
    const { ctx, agent } = await setup()
    const message = input('arrived during the pending check')
    vi.spyOn(agent.inbox, 'nextStep', 'get').mockImplementationOnce(() => {
      agent.inject(message)
      return []
    })
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep.map(item => item.id)).toEqual([message.id])
  })

  it('leaves no timer when plugin disposal rejects listener registration', async () => {
    const { ctx, agent, fiber } = await setup()
    vi.useFakeTimers()
    const definition = ctx.tools.get('wait_agent')!
    const execute = definition.execute.bind(definition)
    let disposal = Promise.resolve()
    vi.spyOn(definition, 'execute').mockImplementation((args, exec) => {
      disposal = Promise.resolve(fiber.dispose())
      return execute(args, exec)
    })
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: true })
    await disposal
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    [{}, 30_000],
    [{ timeout_ms: 10_000 }, 10_000],
    [{ timeout_ms: 3_600_000 }, 3_600_000],
  ])('expires at the resolved timeout %j', async (args, timeoutMs) => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent, args)
    let returned = false
    void result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(returned).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: true } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([9_999, 3_600_001])('rejects out-of-range timeout %s before checking pending input', async (timeoutMs) => {
    const { ctx, agent } = await setup()
    agent.inject(input())
    const { result } = await startWait(ctx, agent, { timeout_ms: timeoutMs })
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_INVALID_TIMEOUT' } } })
  })

  it('preserves caller cancellation and removes the timer', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const controller = new AbortController()
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    controller.abort(new HarnessError('caller stopped waiting', 'CALLER_STOPPED'))
    expect(await result).toMatchObject({
      isError: true, error: { info: { code: 'CALLER_STOPPED' }, message: 'caller stopped waiting' },
    })
    expect(vi.getTimerCount()).toBe(0)
    agent.inject(input('after cancellation'))
  })

  it('surfaces a non-Error abort reason through the tool error path', async () => {
    const { ctx, agent } = await setup()
    const controller = new AbortController()
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    controller.abort({ kind: 'user' })
    expect(await result).toMatchObject({
      isError: true, error: { message: '[object Object]' },
    })
  })

  it('preserves cancellation at body entry before inbox subscriptions exist', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const controller = new AbortController()
    const definition = ctx.tools.get('wait_agent')!
    const execute = definition.execute.bind(definition)
    vi.spyOn(definition, 'execute').mockImplementation((args, exec) => {
      controller.abort(new HarnessError('cancelled at entry', 'CALLER_STOPPED'))
      return execute(args, exec)
    })
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    expect(await result).toMatchObject({
      isError: true, error: { info: { code: 'CALLER_STOPPED' }, message: 'cancelled at entry' },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports agent disposal without claiming an inbox update', async () => {
    const { ctx, agent, handle } = await setup()
    const unrelated = await ctx.agents.create({ sessionId: SessionId('unrelated') })
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent)
    await unrelated.dispose()
    expect(vi.getTimerCount()).toBe(1)
    await handle.dispose()
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports plugin unload and permits a clean reload', async () => {
    const { ctx, agent, fiber } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent)
    await fiber.dispose()
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    expect(vi.getTimerCount()).toBe(0)
    expect(ctx.tools.get('wait_agent')).toBeUndefined()
    await ctx.plugin(control)
    agent.inject(input())
    expect(await (await startWait(ctx, agent)).result).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('rejects calls without a live calling agent', async () => {
    const { ctx, agent, handle } = await setup()
    const missing = await ctx.tools.execute({
      name: 'wait_agent',
      callId: ToolCallId('missing'),
      arguments: {},
      signal: new AbortController().signal,
    })
    expect(missing).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    await handle.dispose()
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    expect(text(missing)).toContain('requires a calling agent')
  })
})
