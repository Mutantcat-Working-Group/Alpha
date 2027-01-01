import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBusyError, type Agent, type PreStepDecision } from '@mutantcat/dsh-agent'
import { agentEvents } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@mutantcat/dsh-agent-loop-testkit'
import JsonlSessionPersistence from '@mutantcat/dsh-session-persistence-jsonl'
import GoalService, { GoalId } from '@mutantcat/dsh-goal'
import type { GoalView } from '@mutantcat/dsh-goal'
import { createUserMessage, LlmAdapter, LlmError  } from '@mutantcat/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@mutantcat/dsh-llm'
import type { ContextFormed } from '@mutantcat/dsh-llm'
import { Session, SessionId } from '@mutantcat/dsh-session'
import type { SessionEvent, UserMessage } from '@mutantcat/dsh-session'
import * as goalSession from '../src/index.ts'

declare module '@mutantcat/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

type ScriptEntry = StreamChunk[] | Error | 'hang' | ((options: GenerateOptions) => StreamChunk[])

/** Small request-recording adapter with controllable failure and cancellation. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return
    }
    const chunks = typeof entry === 'function' ? entry(options) : entry
    for (const chunk of chunks) yield chunk
  }
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One successful response cut off at the model output limit. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** Complete request history as a single string for ordering assertions. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
  readonly driver: Awaited<ReturnType<Context['plugin']>>
}

const contexts: Context[] = []
const persistentRoots: string[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
  await Promise.allSettled(persistentRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Mount a real loop with only its model scripted. */
async function harness(
  script: ScriptEntry[],
  configure?: (ctx: Context) => void | Promise<void>,
): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await configure?.(ctx)
  const driver = await ctx.plugin(goalSession)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await ctx.agentLoop.create(SessionId(`goal-session-${Math.random()}`), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, adapter, agent, driver }
}

/** Mount the same real goal driver over a persistent session root. */
async function persistentHarness(root: string, script: ScriptEntry[]): Promise<{ ctx: Context; adapter: ScriptedAdapter }> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(goalSession)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter }
}

/** Seed one validated session through the public persistence seam. */
async function seedStoredSession(ctx: Context, sessionId: SessionId, events: readonly SessionEvent[]): Promise<void> {
  const first = events[0]
  if (first === undefined) throw new Error('a stored session needs at least one event')
  const detached = ctx.sessions.prepare(sessionId)
  const handle = await ctx.sessionPersistence.create(detached.header)
  try {
    await handle.append(events)
  } finally {
    await handle.close()
  }
}

/** Observe inserted inbox messages after the live projection accepts them. */
function onInboxMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Observe one claimed message at its exclusive pre-step ownership transfer. */
function onClaimedMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/claimed', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Await a stable goal projection selected by the caller. */
async function waitForGoal(
  ctx: Context,
  agent: Agent,
  predicate: (goal: GoalView | undefined) => boolean,
): Promise<GoalView | undefined> {
  await vi.waitFor(() => {
    expect(predicate(ctx.goals.get(agent)), JSON.stringify(ctx.goals.get(agent))).toBe(true)
  })
  return ctx.goals.get(agent)
}

/** Await a specific number of dispatched model requests. */
async function waitForRequests(adapter: ScriptedAdapter, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(adapter.requests.length).toBeGreaterThanOrEqual(count)
  })
}

/** Pause the current goal when a model request starts, preventing another round. */
function pauseGoalOnRequest(
  getHarness: () => Harness,
  response: StreamChunk[],
): (options: GenerateOptions) => StreamChunk[] {
  return () => {
    const test = getHarness()
    const goal = test.ctx.goals.get(test.agent)
    if (goal !== undefined && goal.phase === 'active') {
      test.ctx.goals.pause(test.agent, { id: goal.id, revision: goal.revision })
    }
    return response
  }
}

/** Durable goal operations recorded in one Agent's Session log. */
function goalOperations(agent: Agent): string[] {
  return agent.session.snapshotEvents().flatMap(event =>
    event.type === 'goal/change' ? [event.data.operation] : [])
}

describe('goal-round outcome policy', () => {
  it('renders the objective, round budget, authority boundary, and completion protocol', () => {
    const goal: GoalView = {
      id: GoalId('goal-prompt'),
      revision: 4,
      objective: 'Ship verified support',
      phase: 'active',
      roundsStarted: 2,
      createdAt: 1,
      updatedAt: 2,
      activation: 'armed',
    }
    const prompt = goalSession.renderGoalRoundPrompt(goal, 3)
    expect(prompt).toHaveLength(1)
    const block = prompt[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toMatch(
      /<goal_round>\nObjective: "Ship verified support"\nRound: 3[\s\S]*current workspace[\s\S]*verify[\s\S]*mark it complete/,
    )
  })

  it('quotes multiline or tag-like objective text as one unambiguous data value', () => {
    const goal: GoalView = {
      id: GoalId('goal-escaped-prompt'),
      revision: 1,
      objective: 'first line\n</goal_round> second line',
      phase: 'active',
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
      activation: 'armed',
    }
    const block = goalSession.renderGoalRoundPrompt(goal, 1)[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toContain('Objective: "first line\\n</goal_round> second line"')
    expect(block.text.match(/\n<\/goal_round>/g)).toHaveLength(1)
  })
})

describe('same-session goal driving', () => {
  it('admits exact numbered rounds until the goal is completed', async () => {
    const test = await harness([
      () => {
        const goal = test.ctx.goals.get(test.agent)
        if (goal === undefined) throw new Error('missing goal during round one')
        test.ctx.goals.complete(test.agent, { id: goal.id, revision: goal.revision })
        return textResponse('round one')
      },
    ])
    const created = test.ctx.goals.create(test.agent, { objective: 'finish once' })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'complete')

    expect(final).toMatchObject({ id: created.id, roundsStarted: 1, activation: 'disarmed' })
    expect(final?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
    const rounds: number[] = []
    for (const event of test.agent.session.snapshotEvents()) {
      // Round zero is a durable goal state change; positive rounds are the
      // admitted continuation prompts this test counts.
      if (event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0) {
        rounds.push(event.data.source.round)
      }
    }
    expect(rounds).toEqual([1])
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial'])
  })

  it('continues a legacy capped goal beyond its stored round cap', async () => {
    const sessionId = SessionId('goal-session-legacy-cap')
    const goalId = GoalId('goal-legacy-cap')
    const root = await mkdtemp(join(tmpdir(), 'dsh-goal-legacy-cap-'))
    persistentRoots.push(root)
    const seed = await persistentHarness(root, [])
    const session = Session.create(sessionId)
    session.append('turn/start', { turn: 1 })
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: {
        id: goalId,
        revision: 1,
        objective: 'continue beyond a legacy round cap',
        phase: 'active',
        maxGoalRounds: 2,
      },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    for (const round of [1, 2]) {
      const turn = round + 1
      session.append('turn/start', { turn })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `legacy round ${round}` }],
        source: { kind: 'goal', goalId, revision: 1, round },
      }), { surfaceOp: 'append' })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    await seedStoredSession(seed.ctx, sessionId, session.snapshotEvents())

    const resumed = await persistentHarness(root, [() => {
      const goal = resumed.ctx.goals.get(agent)
      if (goal !== undefined) resumed.ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
      return textResponse('legacy round three')
    }])
    const { agent } = await resumed.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    expect(resumed.ctx.goals.get(agent)).toMatchObject({
      id: goalId,
      phase: 'active',
      roundsStarted: 2,
      maxGoalRounds: 2,
      activation: 'disarmed',
    })
    resumed.ctx.goals.resume(agent, { id: goalId, revision: 1 })

    const goal = await waitForGoal(
      resumed.ctx,
      agent,
      current => current?.phase === 'paused' && current.roundsStarted === 3,
    )

    expect(goal?.blockedReason).toBeUndefined()
    expect(resumed.adapter.requests).toHaveLength(1)
    expect(requestText(resumed.adapter.requests[0]!)).toContain('Round: 3')
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'goal/change' && event.data.operation === 'block'
        ? [event.data.goal.blockedReason?.code]
        : [])).not.toContain('round-limit')
  })

  it('never adopts activation from an already-live driver and waits for explicit resume', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter: ScriptedAdapter = new ScriptedAdapter([pauseGoalOnRequest(
      (): Harness => ({ ctx, adapter, agent, driver: undefined as never }),
      textResponse('after resume'),
    )])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('goal-session-hot-load'), { provider: 'mock', model: 'mock' })
    const created = ctx.goals.create(agent, { objective: 'wait for a human' })

    await ctx.plugin(goalSession)
    await Promise.resolve()
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'disarmed', revision: 1 })
    expect(adapter.requests).toHaveLength(0)

    ctx.goals.resume(agent, created)
    await waitForRequests(adapter, 1)
    await waitForGoal(ctx, agent, goal => goal?.phase === 'paused')
    expect(adapter.requests).toHaveLength(1)
  })

  it('waits for agent maintenance before reserving or admitting a goal round', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('goal after maintenance'))])
    const started = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const maintenance = test.agent.runMaintenance(async () => {
      started.resolve(undefined)
      await finish.promise
    })
    await started.promise
    const waiting = Promise.withResolvers<undefined>()
    const originalWhenIdle = test.agent.whenIdle.bind(test.agent)
    const whenIdle = vi.spyOn(test.agent, 'whenIdle').mockImplementation(() => {
      waiting.resolve(undefined)
      return originalWhenIdle()
    })
    const created = test.ctx.goals.create(test.agent, {
      objective: 'wait for maintenance',
    })

    try {
      await waiting.promise
      expect(test.ctx.goals.get(test.agent)).toMatchObject({
        id: created.id,
        roundsStarted: 0,
        activation: 'armed',
      })
      expect(test.agent.inbox.nextTurn).toEqual([])
      expect(test.adapter.requests).toEqual([])
    } finally {
      whenIdle.mockRestore()
      finish.resolve(undefined)
      await maintenance
    }

    await waitForRequests(test.adapter, 1)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps the goal maintenance claim when replacement maintenance starts as earlier maintenance settles', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('goal after rejected replacement maintenance'))])
    test.ctx.goals.create(test.agent, {
      objective: 'wait for replacement maintenance',
    })
    const flushStarted = Promise.withResolvers<undefined>()
    const finishFlush = Promise.withResolvers<undefined>()
    const flush = test.ctx.sessions.flush.bind(test.ctx.sessions)
    const flushing = vi.spyOn(test.ctx.sessions, 'flush').mockImplementation(async (session) => {
      flushStarted.resolve(undefined)
      await finishFlush.promise
      return flush(session)
    })

    try {
      await flushStarted.promise
      expect(() => test.agent.runMaintenance(async () => {})).toThrow(AgentBusyError)
    } finally {
      flushing.mockRestore()
      finishFlush.resolve(undefined)
    }

    await waitForRequests(test.adapter, 1)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a scheduled goal active without admitting a round when its Agent is disposed while waiting for idle', async () => {
    const test = await harness([])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed-before-reservation'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const waiting = Promise.withResolvers<undefined>()
    const originalWhenIdle = handle.agent.whenIdle.bind(handle.agent)
    let disposal: Promise<void> | undefined
    const whenIdle = vi.spyOn(handle.agent, 'whenIdle').mockImplementation(async () => {
      await originalWhenIdle()
      whenIdle.mockRestore()
      waiting.resolve(undefined)
      disposal = handle.dispose()
      await disposal
    })
    const created = test.ctx.goals.create(handle.agent, {
      objective: 'do not admit after disposal',
    })

    await waiting.promise
    await disposal

    expect(test.ctx.sessionProjections.stateOf(handle.agent.session, 'goal')?.current).toMatchObject({
      goal: {
        id: created.id,
        phase: 'active',
      },
      roundsStarted: 0,
    })
    expect(handle.agent.inbox.nextTurn).toEqual([])
    expect(test.adapter.requests).toEqual([])
    expect(goalOperations(handle.agent)).toEqual(['create'])
  })

  it('releases a goal driver waiting for idle when its Agent is disposed', async () => {
    const test = await harness([])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed-idle-wait'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const waiting = Promise.withResolvers<undefined>()
    const originalWhenIdle = handle.agent.whenIdle.bind(handle.agent)
    let idleCalls = 0
    const whenIdle = vi.spyOn(handle.agent, 'whenIdle').mockImplementation(() => {
      idleCalls += 1
      if (idleCalls === 1) {
        waiting.resolve(undefined)
        return new Promise<void>(() => {})
      }
      return originalWhenIdle()
    })
    const withoutInitiator = test.ctx.agents.withoutInitiator.bind(test.ctx.agents)
    let run: Promise<void> | undefined
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementation((operation) => {
      const result = withoutInitiator(operation)
      if (result instanceof Promise) run = result as Promise<void>
      return result
    })
    test.ctx.goals.create(handle.agent, {
      objective: 'release an idle wait on disposal',
    })

    await waiting.promise
    await handle.dispose()
    expect(run).toBeDefined()
    await run

    expect(handle.agent.inbox.nextTurn).toEqual([])
    expect(test.adapter.requests).toEqual([])
    whenIdle.mockRestore()
  })

  it('does not block a goal when its Agent is disposed during the checkpoint flush', async () => {
    const test = await harness([textResponse('round one')])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed-during-checkpoint'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const created = test.ctx.goals.create(handle.agent, {
      objective: 'stop before writing after disposal',
    })
    const flushStarted = Promise.withResolvers<undefined>()
    const finishFlush = Promise.withResolvers<undefined>()
    const flush = test.ctx.sessions.flush.bind(test.ctx.sessions)
    let checkpointFlushes = 0
    const flushing = vi.spyOn(test.ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (session === handle.agent.session) {
        checkpointFlushes += 1
        if (checkpointFlushes === 2) {
          flushStarted.resolve(undefined)
          await finishFlush.promise
        }
      }
      return flush(session)
    })

    try {
      await waitForRequests(test.adapter, 1)
      await flushStarted.promise
      const disposal = handle.dispose()
      finishFlush.resolve(undefined)
      await disposal

      expect(test.ctx.sessionProjections.stateOf(handle.agent.session, 'goal')?.current).toMatchObject({
        goal: { id: created.id, phase: 'active' },
        roundsStarted: 1,
      })
      expect(goalOperations(handle.agent)).toEqual(['create'])
      expect(test.adapter.requests).toHaveLength(1)
    } finally {
      finishFlush.resolve(undefined)
      flushing.mockRestore()
    }
  })

  it('finishes driver teardown while a goal checkpoint flush is blocked', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.goals.create(test.agent, {
      objective: 'unload during a blocked checkpoint',
    })
    const flushStarted = Promise.withResolvers<undefined>()
    const finishFlush = Promise.withResolvers<undefined>()
    const flush = test.ctx.sessions.flush.bind(test.ctx.sessions)
    let checkpointFlushes = 0
    const flushing = vi.spyOn(test.ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (session === test.agent.session) {
        checkpointFlushes += 1
        if (checkpointFlushes === 2) {
          flushStarted.resolve(undefined)
          await finishFlush.promise
        }
      }
      return flush(session)
    })
    let disposal: Promise<void> | undefined

    try {
      await waitForRequests(test.adapter, 1)
      await flushStarted.promise
      let disposed = false
      disposal = Promise.resolve(test.driver.dispose()).then(() => { disposed = true })
      await vi.waitFor(() => { expect(disposed).toBe(true) })

      expect(test.ctx.goals.get(test.agent)).toMatchObject({
        phase: 'active',
        activation: 'disarmed',
        roundsStarted: 1,
      })
      expect(test.adapter.requests).toHaveLength(1)
    } finally {
      finishFlush.resolve(undefined)
      flushing.mockRestore()
      await test.agent.whenIdle()
    }

    await disposal
    expect(test.agent.inbox.nextTurn).toEqual([])
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each([
    ['rate limit', new LlmError('slow down', 'RATE_LIMIT')],
    ['request error', new Error('provider broke')],
    ['max tokens', maxTokensResponse('unfinished')],
  ] as const)('disarms automatic continuation after a %s', async (_label, response) => {
    const test = await harness([response])
    test.ctx.goals.create(test.agent, { objective: 'stop safely' })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('maps a downstream step rejection to blocked without entering the round', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.goals.create(test.agent, { objective: 'respect policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.roundsStarted).toBe(0)
    expect(goal?.blockedReason).toEqual({
      code: 'prompt-rejected',
      message: 'Goal round was rejected before entering its step.',
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('contains an upstream rejection before the goal driver without rescheduling', async () => {
    const test = await harness([], (ctx) => {
      ctx.on('agent/pre-step', ({ messages }) => messages[0]?.source.kind === 'goal'
        ? Promise.resolve({ kind: 'reject' as const })
        : Promise.resolve({ kind: 'enter', messages }))
    })
    test.ctx.goals.create(test.agent, { objective: 'respect upstream policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({
      roundsStarted: 0,
      activation: 'disarmed',
      blockedReason: { code: 'prompt-rejected' },
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'turn/end' ? [event.data.reason.kind] : [])).toEqual(['blocked'])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('contains an upstream rejection when blocking the goal also fails', async () => {
    const test = await harness([], (ctx) => {
      ctx.on('agent/pre-step', ({ messages }) => messages[0]?.source.kind === 'goal'
        ? Promise.resolve({ kind: 'reject' as const })
        : Promise.resolve({ kind: 'enter', messages }))
    })
    const block = vi.spyOn(test.ctx.goals, 'block').mockImplementation(() => {
      throw new Error('upstream rejection block failed')
    })
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    try {
      test.ctx.goals.create(test.agent, { objective: 'survive upstream rejection' })
      const goal = await waitForGoal(test.ctx, test.agent, current =>
        current?.phase === 'active' && current.activation === 'disarmed')
      await test.agent.whenIdle()

      expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
      expect(test.adapter.requests).toHaveLength(0)
      expect(test.agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not block rejected goal'))
      expect(test.agent.inbox.nextTurn).toEqual([])
    } finally {
      block.mockRestore()
      warn.mockRestore()
    }
  })

  it.each(['queued', 'claimed'] as const)(
    'does not let a same-content %s clone replace the reserved goal message',
    async (stage) => {
      const test = await harness([pauseGoalOnRequest(() => test, textResponse('original goal reply'))])
      let original: UserMessage | undefined
      let cloned = false
      const insertClone = (message: UserMessage): void => {
        if (message.source.kind !== 'goal' || message.source.round <= 0 || cloned) return
        cloned = true
        original = message
        test.agent.inbox.append('next-turn', createUserMessage({
          content: message.content,
          source: message.source,
        }))
      }
      if (stage === 'queued') onInboxMessage(test.ctx, test.agent, insertClone)
      else onClaimedMessage(test.ctx, test.agent, insertClone)
      test.ctx.goals.create(test.agent, { objective: 'admit only the reservation' })

      await waitForRequests(test.adapter, 1)
      const goal = await waitForGoal(test.ctx, test.agent, current =>
        current?.roundsStarted === 1 && current.activation === 'disarmed')
      await test.agent.whenIdle()

      expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
      expect(test.adapter.requests).toHaveLength(1)
      const admitted = test.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
        && event.data.source.kind === 'goal' && event.data.source.round > 0)
      expect(admitted).toHaveLength(1)
      expect(admitted[0]?.type === 'user/message' ? admitted[0].data.id : undefined).toBe(original?.id)
      expect(test.agent.session.snapshotEvents().flatMap(event =>
        event.type === 'turn/end' ? [event.data.reason.kind] : [])).not.toContain('error')
      expect(test.agent.inbox.nextTurn).toEqual([])
      expect(test.agent.inbox.nextStep).toEqual([])
    },
  )

  it('blocks and restores context when downstream removes the reserved goal message', async () => {
    const test = await harness([textResponse('inspect the preserved context')])
    const context = createUserMessage({
      content: [{ type: 'text', text: 'downstream context to preserve' }],
      source: { kind: 'test' },
    })
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      const submitted = messages.find(message =>
        message.source.kind === 'goal' && message.source.round > 0)
      if (submitted === undefined) {
        return decision
      }
      return decision.kind === 'enter'
        ? { ...decision, messages: [...decision.messages.filter(message => message !== submitted), context] }
        : decision
    })
    test.ctx.goals.create(test.agent, { objective: 'must not run without its prompt' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({
      roundsStarted: 0,
      blockedReason: {
        code: 'prompt-rejected',
        message: 'Goal round was rejected before entering its step.',
      },
    })
    expect(test.adapter.requests.map(requestText)).toEqual([
      expect.stringContaining('downstream context to preserve'),
    ])
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('disarms instead of retrying when claimed context cannot be restored', async () => {
    const test = await harness([textResponse('unexpected goal retry')])
    const context = createUserMessage({
      content: [{ type: 'text', text: 'context whose restoration fails' }],
      source: { kind: 'test' },
    })
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      const submitted = messages.find(message =>
        message.source.kind === 'goal' && message.source.round > 0)
      return submitted !== undefined && decision.kind === 'enter'
        ? { ...decision, messages: [...decision.messages.filter(message => message !== submitted), context] }
        : decision
    })
    const prepend = vi.spyOn(test.agent.inbox, 'prepend').mockImplementationOnce(() => {
      throw new Error('inbox restoration failed')
    })

    try {
      test.ctx.goals.create(test.agent, { objective: 'must not retry lost context' })
      const goal = await waitForGoal(test.ctx, test.agent, current =>
        current?.phase === 'active' && current.activation === 'disarmed')
      await test.agent.whenIdle()

      expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
      expect(test.adapter.requests).toHaveLength(0)
      expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message'
        && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
    } finally {
      prepend.mockRestore()
    }
  })

  it('contains a rejected-goal block failure and keeps later human work runnable', async () => {
    const test = await harness([textResponse('ordinary reply')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    const block = vi.spyOn(test.ctx.goals, 'block').mockImplementation(() => {
      throw new Error('block projection failed')
    })
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    try {
      test.ctx.goals.create(test.agent, { objective: 'survive a rejected block' })
      const goal = await waitForGoal(test.ctx, test.agent, current =>
        current?.phase === 'active' && current.activation === 'disarmed')

      expect(goal?.roundsStarted).toBe(0)
      expect(goal?.blockedReason).toBeUndefined()
      expect(test.adapter.requests).toHaveLength(0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not block rejected goal'))

      test.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'continue with ordinary work' }],
        source: { kind: 'user' },
      }))
      await test.agent.whenIdle()

      expect(test.adapter.requests).toHaveLength(1)
      expect(requestText(test.adapter.requests[0]!)).toContain('continue with ordinary work')
      expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed' })
      expect(test.agent.inbox.nextTurn).toEqual([])
    } finally {
      block.mockRestore()
      warn.mockRestore()
    }
  })

  it('does not reserve again when a stopped-goal observer queues cancel-scoped work', async () => {
    const test = await harness([textResponse('human follow-up')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (change.operation === 'block') agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the blocker' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'stop and inspect' })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('inspect the blocker')
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('pauses and drops a reserved round when cancellation lands before pre-step', async () => {
    const test = await harness([])
    const cancel = onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round > 0) {
        cancel()
        test.agent.cancel({ kind: 'user' })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'do not start yet' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)
    // No admitted continuation round reached the model; goal state changes are
    // represented by their own durable event.
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('withdraws a round parked behind cancelled human work so later input runs', async () => {
    const test = await harness(['hang', textResponse('human 1 reply')])
    let queuedHuman = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || queuedHuman) return
      queuedHuman = true
      test.agent.inbox.prepend('next-turn', createUserMessage({
        content: [{ type: 'text', text: 'human X' }],
        source: { kind: 'user' },
      }))
    })
    test.ctx.goals.create(test.agent, { objective: 'park behind human work' })
    await waitForRequests(test.adapter, 1)
    expect(test.agent.inbox.nextTurn.map(message => message.source.kind)).toEqual(['goal'])

    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    const paused = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()

    expect(paused).toMatchObject({ phase: 'paused', roundsStarted: 0 })
    expect(test.agent.inbox.nextTurn).toEqual([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human 1' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 2)

    expect(requestText(test.adapter.requests[1]!)).toContain('human 1')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('<goal_round>')
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('pauses an admitted round when cancellation aborts an active step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop in flight' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('aborts an in-flight round when a host-initiated pause lands mid-step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop on host pause' })
    await waitForRequests(test.adapter, 1)

    // A host pause (Web button) runs outside the agent's own turn, so the
    // round driver must stop the live round rather than let the model keep
    // acting or resume the just-paused goal.
    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before host pause')
    test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })

    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a resumed goal running when the pause-turn has not yet converged', async () => {
    const test = await harness(['hang', pauseGoalOnRequest(() => test, textResponse('resumed round'))])
    test.ctx.goals.create(test.agent, { objective: 'pause then resume' })
    await waitForRequests(test.adapter, 1)

    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before pause')
    const paused = test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })
    // Resume before the aborted turn converges to idle. The revision fence in the
    // idle handler must not re-pause this freshly resumed goal.
    test.ctx.goals.resume(test.agent, { id: paused.id, revision: paused.revision })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 2, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('lets a model-initiated pause finish its own turn', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const test = await harness([
      () => {
        if (holder.ctx !== undefined && holder.agent !== undefined) {
          const goal = holder.ctx.goals.get(holder.agent)
          if (goal !== undefined) {
            holder.ctx.goals.pause(holder.agent, { id: goal.id, revision: goal.revision })
          }
        }
        return textResponse('paused myself')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent

    test.ctx.goals.create(test.agent, { objective: 'pause myself' })

    const goal = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
    const turnEndKinds = test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'turn/end' ? [event.data.reason.kind] : [])
    expect(turnEndKinds).toContain('completed')
    expect(turnEndKinds).not.toContain('aborted')
  })

  it('lets already-queued human work finish before reserving the next round', async () => {
    const test = await harness([
      textResponse('human answer'),
      pauseGoalOnRequest(() => test, textResponse('goal answer')),
    ])
    test.ctx.goals.create(test.agent, { objective: 'continue after the human' })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human goes first' }], source: { kind: 'user' } }))

    await waitForRequests(test.adapter, 2)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial', 'series'])
  })

  it('makes a reserved round stale when a listener queues human work behind it', async () => {
    const test = await harness([
      textResponse('human batch'),
      pauseGoalOnRequest(() => test, textResponse('later goal')),
    ])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human joined the pending batch' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to nested human input' })

    await waitForRequests(test.adapter, 2)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human joined the pending batch')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('makes a reserved round stale when human steering arrives before its claim', async () => {
    const test = await harness([
      textResponse('human steering'),
      pauseGoalOnRequest(() => test, textResponse('later goal')),
    ])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.inbox.append('next-step', createUserMessage({
        content: [{ type: 'text', text: 'human steering goes first' }],
        source: { kind: 'user' },
      }))
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to human steering' })

    await waitForRequests(test.adapter, 2)
    await waitForGoal(test.ctx, test.agent, goal =>
      goal?.phase === 'paused' && goal.roundsStarted === 1)

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human steering goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('keeps a reserved round live when non-user step context arrives', async () => {
    const test = await harness([
      pauseGoalOnRequest(() => test, textResponse('goal with context')),
    ])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.inbox.append('next-step', createUserMessage({
        content: [{ type: 'text', text: 'automatic context' }],
        source: { kind: 'test' },
      }))
    })
    test.ctx.goals.create(test.agent, { objective: 'accept context' })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'paused' && current.roundsStarted === 1)

    expect(goal).toMatchObject({ roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('<goal_round>')
    expect(requestText(test.adapter.requests[0]!)).toContain('automatic context')
  })

  it('restores an extra human message instead of mixing it into a reserved goal round', async () => {
    const test = await harness([textResponse('human reply'), textResponse('goal reply')])
    const human = createUserMessage({
      content: [{ type: 'text', text: 'human message rewritten into the goal step' }],
      source: { kind: 'user' },
    })
    let rewritten = false
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      const reserved = messages.find(message =>
        message.source.kind === 'goal' && message.source.round > 0)
      if (reserved === undefined || rewritten) return next()
      rewritten = true
      return Promise.resolve<PreStepDecision>({
        kind: 'enter',
        messages: [...messages, human],
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'do not mix human and goal' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({
      roundsStarted: 0,
      blockedReason: { code: 'prompt-rejected' },
    })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('human message rewritten into the goal step')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(test.agent.inbox.nextStep).toEqual([])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('blocks a queued reservation made stale by a goal edit and continues the new revision', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('new revision'))])
    let edited = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || edited) return
      edited = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during queued edit')
      test.ctx.goals.edit(test.agent, current, { objective: 'new objective' })
    })
    test.ctx.goals.create(test.agent, { objective: 'old objective' })

    await waitForRequests(test.adapter, 1)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ revision: 3, objective: 'new objective', roundsStarted: 1 })
    const admitted = test.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)
    expect(admitted?.type === 'user/message' && admitted.data.source.kind === 'goal'
      ? admitted.data.source.revision
      : undefined).toBe(2)
  })

  it('rechecks revision after downstream prompt hooks before admitting', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('new revision'))])
    let edited = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !edited) {
        edited = true
        const current = test.ctx.goals.get(agent)
        if (current === undefined) throw new Error('missing goal during prompt edit')
        test.ctx.goals.edit(agent, current, { objective: 'edited downstream' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'edit during pre-step' })

    await waitForRequests(test.adapter, 1)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ objective: 'edited downstream', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not block a goal that downstream paused before rejecting its prompt', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing goal before downstream pause')
      test.ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
      return { kind: 'reject' as const }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause before rejection' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused' })
    expect(test.adapter.requests).toEqual([])
  })

  it('restores non-goal step context when a claimed reservation becomes stale', async () => {
    const test = await harness([
      textResponse('side contexts'),
      pauseGoalOnRequest(() => test, textResponse('revised goal')),
    ])
    const claimedContext = createUserMessage({
      content: [{ type: 'text', text: 'claimed context to restore' }],
      source: { kind: 'test' },
    })
    const roundZeroContext = createUserMessage({
      content: [{ type: 'text', text: 'obsolete goal context' }],
      source: { kind: 'goal', goalId: GoalId('old-goal'), revision: 1, round: 0 },
    })
    const staleRoundContext = createUserMessage({
      content: [{ type: 'text', text: 'stale automatic round context' }],
      source: { kind: 'goal', goalId: GoalId('old-goal'), revision: 2, round: 1 },
    })
    const queuedStepContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next step' }],
      source: { kind: 'test' },
    })
    const queuedTurnContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next turn' }],
      source: { kind: 'test' },
    })
    let staged = false
    const stopInserted = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
      staged = true
      test.agent.inbox.prepend('next-step', claimedContext)
      test.agent.inbox.prepend('next-step', roundZeroContext)
    })
    let edited = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const decision = await next()
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0) || edited) return decision
      edited = true
      agent.inbox.prepend('next-step', queuedStepContext)
      agent.inbox.append('next-turn', queuedTurnContext)
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing claimed goal')
      test.ctx.goals.edit(agent, goal, { objective: 'revised after claim' })
      return decision.kind === 'reject' ? decision : {
        kind: 'enter' as const,
        messages: [...decision.messages, queuedStepContext, queuedTurnContext, staleRoundContext],
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stale before admission' })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 1 && current.activation === 'disarmed')
    stopInserted()

    expect(goal).toMatchObject({ objective: 'revised after claim', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('claimed context to restore')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next step')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next turn')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('obsolete goal context')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('stale automatic round context')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('revised after claim')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('stale before admission')
  })

  it('stops restoration when a reentrant default cancellation clears the inbox', async () => {
    const test = await harness([])
    const firstContext = createUserMessage({
      content: [{ type: 'text', text: 'first claimed context' }],
      source: { kind: 'test' },
    })
    const secondContext = createUserMessage({
      content: [{ type: 'text', text: 'second claimed context' }],
      source: { kind: 'test' },
    })
    const thirdContext = createUserMessage({
      content: [{ type: 'text', text: 'third claimed context' }],
      source: { kind: 'test' },
    })
    let staged = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
      staged = true
      test.agent.inbox.prepend('next-step', firstContext)
      test.agent.inbox.prepend('next-step', secondContext)
      test.agent.inbox.prepend('next-step', thirdContext)
    })
    let cancelling = false
    let reentered = false
    test.ctx.on('agent/pre-step', ({ agent, messages }) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return Promise.resolve<PreStepDecision>({ kind: 'enter', messages })
      }
      cancelling = true
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return Promise.resolve<PreStepDecision>({ kind: 'enter', messages })
    })
    const stopInserted = onInboxMessage(test.ctx, test.agent, (message) => {
      if (!cancelling || reentered || message.id !== secondContext.id) return
      reentered = true
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'stop during restoration' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()
    stopInserted()

    expect(reentered).toBe(true)
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toEqual([])
    expect(test.agent.inbox.nextStep).toEqual([])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it.each(['goal-to-ordinary', 'ordinary-to-goal'] as const)(
    'restores the original claimed message after a %s rewrite',
    async (direction) => {
      const test = await harness([textResponse('restored ordinary reply')])
      const ordinaryContext = createUserMessage({
        content: [{ type: 'text', text: 'original ordinary context' }],
        source: { kind: 'test' },
      })
      let staged = false
      onInboxMessage(test.ctx, test.agent, (message) => {
        if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
        staged = true
        test.agent.inbox.prepend('next-step', ordinaryContext)
      })
      let rewritten = false
      test.ctx.on('agent/pre-step', ({ messages }, next) => {
        const goalMessage = messages.find(message =>
          message.source.kind === 'goal' && message.source.round > 0)
        if (goalMessage?.source.kind !== 'goal' || rewritten) return next()
        rewritten = true
        return Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: messages.map((message) => {
            if (direction === 'goal-to-ordinary' && message.id === goalMessage.id) {
              return { ...message, source: { kind: 'test' as const } }
            }
            if (direction === 'ordinary-to-goal' && message.id === ordinaryContext.id) {
              return {
                ...message,
                content: [{ type: 'text' as const, text: 'forged goal replacement' }],
                source: goalMessage.source,
              }
            }
            return message
          }),
        })
      })
      test.ctx.goals.create(test.agent, { objective: 'reject rewritten reservation' })

      await waitForRequests(test.adapter, 1)
      const goal = await waitForGoal(test.ctx, test.agent, current =>
        current?.roundsStarted === 0 && current.activation === 'disarmed')
      await test.agent.whenIdle()

      expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
      expect(test.adapter.requests).toHaveLength(1)
      expect(requestText(test.adapter.requests[0]!)).toContain('original ordinary context')
      expect(requestText(test.adapter.requests[0]!)).not.toContain('forged goal replacement')
      expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
      expect(test.agent.inbox.nextStep).toEqual([])
      expect(test.agent.inbox.nextTurn).toEqual([])
    },
  )

  it('disarms without dispatch when a durability checkpoint fails', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('disk unavailable')))
    test.ctx.goals.create(test.agent, { objective: 'do not outrun storage' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms when cancellation aborts a failed durability checkpoint', async () => {
    const test = await harness([textResponse('ordinary reply'), textResponse('unexpected goal round')])
    const flush = Promise.withResolvers<undefined>()
    let flushStarted = false
    const disposeFlush = test.ctx.on('session/flush', () => {
      if (flushStarted) return
      flushStarted = true
      return flush.promise
    })
    test.ctx.goals.create(test.agent, { objective: 'do not outrun cancelled storage' })
    await vi.waitFor(() => { expect(flushStarted).toBe(true) })

    test.agent.cancel({ kind: 'user' })
    flush.reject(new Error('disk unavailable after cancellation'))
    await test.agent.whenIdle()
    disposeFlush()

    const goal = test.ctx.goals.get(test.agent)
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)

    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'continue with ordinary work' }],
      source: { kind: 'user' },
    }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('disarms instead of reserving another round when the round checkpoint fails', async () => {
    const test = await harness([textResponse('round one ran')])
    // The loop persists eagerly with no turn-end flush, so the driver owns
    // the round durability barrier. Let goal creation's checkpoint pass, then
    // fail the flush that settles round one: no second round may be reserved
    // on state that was never persisted.
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      return flushes >= 2 ? Promise.reject(new Error('round checkpoint failed')) : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'no autonomous rounds without durability' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('disarms when cancellation follows a successful round checkpoint', async () => {
    const test = await harness([textResponse('round one ran'), textResponse('unexpected goal round')])
    const flush = Promise.withResolvers<undefined>()
    let flushes = 0
    const disposeFlush = test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      if (flushes !== 2) return
      test.agent.cancel({ kind: 'user' })
      return flush.promise
    })
    test.ctx.goals.create(test.agent, { objective: 'stop after durable round' })
    await vi.waitFor(() => { expect(flushes).toBe(2) })
    flush.resolve(undefined)
    await test.agent.whenIdle()
    disposeFlush()

    const goal = test.ctx.goals.get(test.agent)
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'user/message'
        && event.data.source.kind === 'goal'
        && event.data.source.round > 0
        ? [[event.data.source.round]]
        : []))
      .toEqual([[1]])
  })

  it('does not disarm a newer goal revision when the previous checkpoint fails', async () => {
    const test = await harness([
      textResponse('round one'),
      pauseGoalOnRequest(() => test, textResponse('round two')),
    ])
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      if (flushes !== 2) return
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during checkpoint')
      test.ctx.goals.edit(test.agent, current, { objective: 'new revision after checkpoint began' })
      return Promise.reject(new Error('old revision checkpoint failed'))
    })
    test.ctx.goals.create(test.agent, { objective: 'old revision' })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 2 && current.activation === 'disarmed')

    expect(goal).toMatchObject({
      objective: 'new revision after checkpoint began',
      revision: 3,
      roundsStarted: 2,
      activation: 'disarmed',
    })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('new revision after checkpoint began')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'user/message'
        && event.data.source.kind === 'goal'
        && event.data.source.round > 0
        ? [[event.data.source.round, event.data.source.revision]]
        : []))
      .toEqual([[1, 1], [2, 2]])
  })

  it('reserves the next round only after the settled round checkpoint succeeds', async () => {
    const test = await harness([textResponse('round one')])
    const flushes: number[] = []
    let completed = false
    test.ctx.on('session/flush', () => {
      if (completed || test.adapter.requests.length === 0) return
      completed = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during checkpoint')
      test.ctx.goals.complete(test.agent, { id: current.id, revision: current.revision })
    })
    test.ctx.on('session/flush', () => { flushes.push(test.adapter.requests.length) })
    test.ctx.goals.create(test.agent, { objective: 'checkpoint between rounds' })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'complete' && current.roundsStarted === 1)

    expect(goal?.blockedReason).toBeUndefined()
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(1)
    // The settled round flushed after its request and before completion.
    expect(flushes).toContain(1)
  })

  it('contains a checkpoint failure after a clear notification leaves no current goal', async () => {
    const test = await harness([])
    const failed = Promise.withResolvers<undefined>()
    test.ctx.on('session/flush', () => {
      failed.resolve(undefined)
      return Promise.reject(new Error('clear checkpoint failed'))
    })
    agentEvents(test.ctx, test.agent).emit('goal/changed', {
      change: {
        operation: 'clear',
        ref: { id: GoalId('cleared-goal'), revision: 2 },
      },
    })
    await failed.promise
    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('settles a goal round from its successful retry turn, not the failed original', async () => {
    const test = await harness([
      new LlmError('transient', 'SERVER'),
      pauseGoalOnRequest(() => test, textResponse('retry succeeded')),
    ])
    // The llm-retry shape: schedule one retry for the failed goal-round request.
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a transient failure' })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 1 && current.activation === 'disarmed')

    expect(goal?.blockedReason).toBeUndefined()
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not double-clear when a throwing hook already cancelled the round', async () => {
    const test = await harness([])
    // The downstream hook cancels (pausing the goal and clearing the queued
    // attempt through cancel-requested) and THEN throws: the catch finds no
    // matching reservation and must not reschedule a paused goal.
    let fired = false
    const thrown = Promise.withResolvers<undefined>()
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !fired) {
        fired = true
        agent.cancel({ kind: 'user' })
        thrown.resolve(undefined)
        throw new Error('hook cancelled then exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel then throw' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await thrown.promise
    await test.agent.whenIdle()
    await test.driver.dispose()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused' })
  })

  it('fails closed when a downstream pre-step hook throws', async () => {
    const test = await harness([])
    // Registered after goal-round-driver's own listener: the throw propagates back
    // through goal-round-driver's next() await, dropping the whole step proposal.
    let threw = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !threw) {
        threw = true
        throw new Error('downstream pre-step hook exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a throwing hook' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn).toHaveLength(0)
  })

  it('a retry turn on a non-goal failure leaves the goal reservation untouched', async () => {
    const test = await harness([
      new LlmError('transient on human turn', 'SERVER'),
      textResponse('human retry succeeded'),
      pauseGoalOnRequest(() => test, textResponse('goal round ran')),
    ])
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    // A human prompt fails and retries while a goal is armed but its round
    // is not yet reserved: the retry trigger must not adopt or clear
    // anything (the attempt is absent), and the goal proceeds normally.
    test.ctx.goals.create(test.agent, { objective: 'ignore foreign retries' })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } }))

    await waitForRequests(test.adapter, 3)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 1 && current.activation === 'disarmed')
    expect(goal?.blockedReason).toBeUndefined()
    expect(goal?.roundsStarted).toBe(1)
  })

  it('blocks the goal when a custom agent rejects the otherwise valid send', async () => {
    const test = await harness([])
    // Reject only the goal-sourced round send, not the state-change injection
    // that precedes it.
    const realSend = test.agent.send.bind(test.agent)
    vi.spyOn(test.agent, 'send').mockImplementation((input, target, wakeup) => {
      if (input.source.kind === 'goal') {
        throw new Error('queue rejected')
      }
      realSend(input, target, wakeup)
    })
    test.ctx.goals.create(test.agent, { objective: 'handle queue failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1: queue rejected',
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves a custom agent side effect when send disarms before throwing', async () => {
    const test = await harness([])
    const realSend = test.agent.send.bind(test.agent)
    vi.spyOn(test.agent, 'send').mockImplementation((input, target, wakeup) => {
      if (input.source.kind === 'goal') {
        test.ctx.goals.disarm(test.agent)
        throw new Error('queue rejected after disarm')
      }
      realSend(input, target, wakeup)
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve the newer activation state' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains a mutation failure inside the scheduler loop and fails closed', async () => {
    const test = await harness([])
    vi.spyOn(test.agent, 'runMaintenance').mockRejectedValueOnce(new Error('driver failure'))
    test.ctx.goals.create(test.agent, { objective: 'contain a driver failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains synchronous scheduler startup failure', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(() => {
      throw 'scheduler closed'
    })
    test.ctx.goals.create(test.agent, { objective: 'fail startup closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains an asynchronously rejected scheduler task', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(
      () => Promise.reject(new Error('scheduler task rejected')),
    )
    test.ctx.goals.create(test.agent, { objective: 'fail task closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails an initial pre-step read closed even when the first disarm attempt throws', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('retry after containment'))])
    let armed = true
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || !armed) return
      armed = false
      vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
        throw new Error('pre-step projection failed')
      })
      vi.spyOn(test.ctx.goals, 'disarm').mockImplementationOnce(() => {
        throw 'disarm failed'
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'retry stale pre-step' })

    await waitForRequests(test.adapter, 1)
    await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 1 && current.activation === 'disarmed')

    expect(test.adapter.requests).toHaveLength(1)
  })

  it('fails a post-hook read closed before the prompt can enter history', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      if (messages[0]?.source.kind === 'goal' && armed) {
        armed = false
        vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
          throw new Error('post-hook projection failed')
        })
      }
      return decision
    })
    test.ctx.goals.create(test.agent, { objective: 'block post-hook failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('blocks forged goal attribution without touching an absent reservation', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'forged automatic work' }], source: { kind: 'goal', goalId: GoalId('forged-goal'), revision: 1, round: 1 } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('leaves round-zero goal context to the ordinary pre-step chain', async () => {
    const test = await harness([textResponse('accepted context')])
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'goal context' }],
      source: { kind: 'goal', goalId: GoalId('context-goal'), revision: 1, round: 0 },
    }))

    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('goal context')
  })

  it('does not invent goal state when ordinary queued work is cancelled', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'cancel ordinary work' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('continues the goal when cancellation belongs to unrelated human work', async () => {
    const test = await harness(['hang', pauseGoalOnRequest(() => test, textResponse('goal answer'))])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect something first' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    const created = test.ctx.goals.create(test.agent, { objective: 'continue after inspection' })

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'paused' && current.roundsStarted === 1)

    expect(goal).toMatchObject({
      id: created.id,
      phase: 'paused',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('continues an armed goal when unrelated human work fails before a round is reserved', async () => {
    const test = await harness([
      new Error('human turn failed'),
      pauseGoalOnRequest(() => test, textResponse('goal answer')),
    ])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human first' }], source: { kind: 'user' } }))
    test.ctx.goals.create(test.agent, { objective: 'continue after human failure' })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'paused' && current.roundsStarted === 1)

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 1, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('falls back to disarming when a cancelled reservation cannot be paused', async () => {
    const test = await harness([])
    const cancel = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0) return
      cancel()
      vi.spyOn(test.ctx.goals, 'pause').mockImplementationOnce(() => {
        throw new Error('pause failed')
      })
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'fail closed after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('rejects the step when downstream cancellation clears the reservation', async () => {
    const test = await harness([])
    let cancelled = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel during pre-step' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('does not restore downstream context after a default goal cancellation', async () => {
    const test = await harness([])
    const context = createUserMessage({
      content: [{ type: 'text', text: 'context from a cancelled step' }],
      source: { kind: 'test' },
    })
    test.ctx.on('agent/pre-step', ({ agent, messages }) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return Promise.resolve<PreStepDecision>({ kind: 'enter', messages })
      }
      agent.cancel({ kind: 'user' })
      return Promise.resolve<PreStepDecision>({ kind: 'enter', messages: [...messages, context] })
    })
    test.ctx.goals.create(test.agent, { objective: 'drop cancelled context' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toEqual([])
    expect(test.agent.inbox.nextStep).toEqual([])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('restores downstream context when goal cancellation preserves the inbox', async () => {
    const test = await harness([textResponse('preserved context reply')])
    const context = createUserMessage({
      content: [{ type: 'text', text: 'context from a preserved step' }],
      source: { kind: 'test' },
    })
    test.ctx.on('agent/pre-step', ({ agent, messages }) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return Promise.resolve<PreStepDecision>({ kind: 'enter', messages })
      }
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return Promise.resolve<PreStepDecision>({ kind: 'enter', messages: [...messages, context] })
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve cancelled context' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('context from a preserved step')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(test.agent.inbox.nextStep).toEqual([])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('lets a later default cancellation override an earlier inbox-preserving goal cancellation', async () => {
    const test = await harness([])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const context = createUserMessage({
      content: [{ type: 'text', text: 'context from a twice-cancelled step' }],
      source: { kind: 'test' },
    })
    test.ctx.on('agent/pre-step', async ({ messages }) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return { kind: 'enter' as const, messages }
      }
      entered.resolve(undefined)
      await release.promise
      return { kind: 'enter' as const, messages: [...messages, context] }
    })
    test.ctx.goals.create(test.agent, { objective: 'respect the final cancellation' })
    await entered.promise

    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    test.agent.cancel({ kind: 'user' })
    release.resolve(undefined)

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toEqual([])
    expect(test.agent.inbox.nextStep).toEqual([])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('disarms and cancels an admitted round before driver teardown completes', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'survive plugin unload' })
    await waitForRequests(test.adapter, 1)

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('finishes teardown cleanup before reporting a cancellation failure', async () => {
    let finalizerDisposals = 0
    const test = await harness(['hang'], (ctx) => {
      const register = ctx.agents.registerStepDecisionFinalizer.bind(ctx.agents)
      vi.spyOn(ctx.agents, 'registerStepDecisionFinalizer').mockImplementation((finalizer) => {
        const dispose = register(finalizer)
        return () => {
          finalizerDisposals += 1
          dispose()
        }
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'survive failed cancellation cleanup' })
    await waitForRequests(test.adapter, 1)
    const failure = new Error('inbox clear failed')
    const cancel = test.agent.cancel.bind(test.agent)
    const cancellation = vi.spyOn(test.agent, 'cancel').mockImplementation((cause, options) => {
      cancel(cause, options)
      throw failure
    })

    await test.driver.dispose()

    expect(cancellation).toHaveBeenCalledWith({ kind: 'parent' })
    expect(test.agent.status).toBe('idle')
    expect(finalizerDisposals).toBe(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a running goal active when its Agent is disposed mid-round', async () => {
    const test = await harness(['hang'])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-agent-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    test.ctx.goals.create(handle.agent, { objective: 'survive agent disposal' })
    await waitForRequests(test.adapter, 1)

    await handle.dispose()

    expect(goalOperations(handle.agent)).toEqual(['create'])
  })

  it('keeps a running goal active and starts no round when only its Agent owner unloads', async () => {
    const test = await harness(['hang'])
    let agent: Agent | undefined
    const owner = await test.ctx.plugin({
      name: 'goal-test-reloaded-owner',
      inject: ['agents'],
      async apply(ownerCtx: Context) {
        agent = (await ownerCtx.agents.create({
          sessionId: SessionId('goal-session-owner-unload'),
          agentOptions: { provider: 'mock', model: 'mock' },
        })).agent
      },
    })
    if (agent === undefined) throw new Error('the owner did not create its Agent')
    test.ctx.goals.create(agent, { objective: 'survive owner reload' })
    await waitForRequests(test.adapter, 1)

    await owner.dispose()

    expect(goalOperations(agent)).toEqual(['create'])
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each([true, false])('keeps a running goal active when root disposal unloads its Agent owner first: %s', async (ownerUnloadsFirst) => {
    const test = await harness(['hang'])
    test.ctx.provide('goalTestRootService', {})
    let agent: Agent | undefined
    await test.ctx.plugin({
      name: 'goal-test-agent-owner',
      inject: ownerUnloadsFirst ? ['goalTestRootService', 'agents'] : ['agents'],
      async apply(owner: Context) {
        agent = (await owner.agents.create({
          sessionId: SessionId(`goal-session-root-disposal-${String(ownerUnloadsFirst)}`),
          agentOptions: { provider: 'mock', model: 'mock' },
        })).agent
      },
    })
    if (agent === undefined) throw new Error('the owner did not create its Agent')
    test.ctx.goals.create(agent, { objective: 'survive shutdown' })
    await waitForRequests(test.adapter, 1)

    await test.ctx.fiber.dispose()

    expect(goalOperations(agent)).toEqual(['create'])
  })

  it('cancels an accepted queued round and awaits its driver task during teardown', async () => {
    const test = await harness([])
    let unloading: Promise<void> | undefined
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && unloading === undefined) {
        unloading = Promise.resolve(test.driver.dispose())
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'unload while queued' })
    await vi.waitFor(() => { expect(unloading).toBeDefined() })
    await unloading

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('finishes driver teardown while a scheduled goal is waiting for maintenance', async () => {
    const test = await harness([])
    const started = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const waiting = Promise.withResolvers<undefined>()
    const whenIdle = test.agent.whenIdle.bind(test.agent)
    vi.spyOn(test.agent, 'whenIdle').mockImplementation(() => {
      waiting.resolve(undefined)
      return whenIdle()
    })
    const maintenance = test.agent.runMaintenance(async () => {
      started.resolve(undefined)
      await finish.promise
    })
    await started.promise
    test.ctx.goals.create(test.agent, { objective: 'unload during maintenance' })
    await waiting.promise

    let disposed = false
    const disposal = Promise.resolve(test.driver.dispose()).then(() => { disposed = true })
    await vi.waitFor(() => { expect(disposed).toBe(true) })

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.agent.inbox.nextTurn).toEqual([])
    finish.resolve(undefined)
    await maintenance
    await test.agent.whenIdle()
    expect(test.adapter.requests).toEqual([])
    await disposal
  })

  it('resets process-local scheduling state at a session-start edge', async () => {
    const test = await harness([pauseGoalOnRequest(() => test, textResponse('after explicit resume'))])
    const created = test.ctx.goals.create(test.agent, { objective: 'restart safely' })
    await agentEvents(test.ctx, test.agent).serial('agent/created', { source: 'resume' })
    await Promise.resolve()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)

    test.ctx.goals.resume(test.agent, created)
    await waitForRequests(test.adapter, 1)
    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1 && goal.activation === 'disarmed')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each(['error', 'aborted'] as const)('lets the first follow-up lead restored input after a %s turn', async (kind) => {
    const sessionId = SessionId(`goal-resume-priority-${kind}`)
    const root = await mkdtemp(join(tmpdir(), 'dsh-goal-resume-'))
    persistentRoots.push(root)
    const seed = await persistentHarness(root, [])
    const old = createUserMessage({ content: [{ type: 'text', text: 'old queued work' }], source: { kind: 'user' } })
    const session = Session.create(sessionId)
    session.append('turn/start', { turn: 1 })
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: {
        id: GoalId(`goal-resume-${kind}`),
        revision: 1,
        objective: 'resume without stealing follow-up priority',
        phase: 'active',
      },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [old] })
    session.append('turn/end', {
      turn: 1,
      reason: kind === 'aborted'
        ? { kind: 'aborted', reason: { kind: 'user' } }
        : { kind: 'error', error: { message: 'failed', code: 'SERVER' } },
    })
    await seedStoredSession(seed.ctx, sessionId, session.snapshotEvents())

    const resumed = await persistentHarness(root, [
      textResponse('continue reply'),
      textResponse('old reply'),
    ])
    const { agent } = await resumed.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'continue' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(resumed.adapter.requests.map(request => request.messages
      .filter(message => message.role === 'user').at(-1)?.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual([['continue'], ['old queued work']])
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('disarms when a round turn/end cannot commit', async () => {
    const test = await harness([textResponse('round ran')])
    test.ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      const event = args[1] as { type: string }
      if (event.type === 'turn/end') throw new Error('turn close permanently rejected')
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a lost turn end' })
    await waitForRequests(test.adapter, 1)
    await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
    })
  })

  it('disarms instead of continuing when a plugin reports a post-turn persistence failure', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.on('session/event', (session, event) => {
      if (session === test.agent.session && event.type === 'turn/end') {
        agentEvents(test.ctx, test.agent).emit('agent/error', { turn: event.data.turn, step: 1, error: new Error('post-turn flush failed') })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stop when durability is lost' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('ignores a post-turn failure reported for a retired agent', async () => {
    const test = await harness([textResponse('ordinary work')])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-retired'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'one ordinary turn' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const closed = handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    if (closed?.type !== 'turn/end') throw new Error('expected a closed turn')
    await handle.dispose()
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    agentEvents(test.ctx, handle.agent).emit('agent/error', { turn: closed.data.turn, step: 1, error: new Error('late flush failure') })

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('goal-round-driver'))
  })

  it('keeps a failed goal disarmed and preserves queued human messages behind the next follow-up', async () => {
    const test = await harness([
      new Error('round one broke'),
      textResponse('continue reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
    ])
    const oldFirst = createUserMessage({ content: [{ type: 'text', text: 'old first' }], source: { kind: 'user' } })
    const oldSecond = createUserMessage({ content: [{ type: 'text', text: 'old second' }], source: { kind: 'user' } })
    let queued = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (agent !== test.agent || queued || !messages.some(message => message.source.kind === 'goal')) return next()
      test.agent.followup(oldFirst)
      test.agent.followup(oldSecond)
      queued = true
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve human input after failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toEqual([oldFirst, oldSecond])
    expect(test.agent.inbox.nextTurn.map(message => message.source)).toEqual([
      { kind: 'user' },
      { kind: 'user' },
    ])

    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'continue after failure' }],
      source: { kind: 'user' },
    }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(4)
    expect(test.adapter.requests.slice(1).map(request => request.messages
      .filter(message => message.role === 'user').at(-1)?.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual([
        ['continue after failure'],
        ['old first'],
        ['old second'],
      ])
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 1 })
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('drains preserved human work before scheduling an armed goal after ordinary failure', async () => {
    const test = await harness([
      new Error('human turn failed'),
      textResponse('new human reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
      pauseGoalOnRequest(() => test, textResponse('goal reply')),
    ])
    const oldFirst = createUserMessage({ content: [{ type: 'text', text: 'old first' }], source: { kind: 'user' } })
    const oldSecond = createUserMessage({ content: [{ type: 'text', text: 'old second' }], source: { kind: 'user' } })
    let queued = false
    test.ctx.on('agent/pre-step', ({ agent }, next) => {
      if (agent === test.agent && !queued) {
        queued = true
        agent.followup(oldFirst)
        agent.followup(oldSecond)
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'wait for human work' })
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'failing human turn' }],
      source: { kind: 'user' },
    }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toEqual([oldFirst, oldSecond])
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 0 })

    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'new human' }],
      source: { kind: 'user' },
    }))
    await waitForRequests(test.adapter, 5)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'paused' && current.roundsStarted === 1)
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests.slice(1).map(request => request.messages
      .filter(message => message.role === 'user').at(-1)?.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual([
        ['new human'],
        ['old first'],
        ['old second'],
        [expect.stringContaining('Round: 1')],
      ])
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('keeps terminal agent failure disarmed and lets the next follow-up lead queued human work', async () => {
    const test = await harness([
      new Error('round one broke'),
      textResponse('continue reply'),
      textResponse('human answer'),
    ])
    let queued = false
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session || queued) return
      if (event.type === 'user/message' && event.data.source.kind === 'goal') {
        queued = true
        queueMicrotask(() => {
          test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human interleaved' }], source: { kind: 'user' } }))
        })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a stale failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toHaveLength(1)

    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'resume after failure' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(3)
    expect(test.adapter.requests.slice(1).map(request => request.messages
      .filter(message => message.role === 'user').at(-1)?.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual([['resume after failure'], ['human interleaved']])
  })

  it('leads with the first human follow-up when a failed goal resumes during error unwinding', async () => {
    const test = await harness([
      new Error('round one broke'),
      textResponse('new human reply'),
      textResponse('old first reply'),
      textResponse('old second reply'),
      pauseGoalOnRequest(() => test, textResponse('resumed goal reply')),
    ])
    const oldFirst = createUserMessage({ content: [{ type: 'text', text: 'old first' }], source: { kind: 'user' } })
    const oldSecond = createUserMessage({ content: [{ type: 'text', text: 'old second' }], source: { kind: 'user' } })
    const newHuman = createUserMessage({ content: [{ type: 'text', text: 'new human' }], source: { kind: 'user' } })
    let queued = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (agent === test.agent && !queued && messages.some(message => message.source.kind === 'goal')) {
        queued = true
        agent.followup(oldFirst)
        agent.followup(oldSecond)
      }
      return next()
    })
    let resumed = false
    test.ctx.on('agent/error', ({ agent }) => {
      if (agent !== test.agent || resumed) return
      resumed = true
      const failed = test.ctx.goals.get(agent)
      if (failed === undefined) throw new Error('missing failed goal during resume')
      test.ctx.goals.resume(agent, { id: failed.id, revision: failed.revision })
      agent.followup(newHuman)
    })
    test.ctx.goals.create(test.agent, { objective: 'resume with human priority' })

    await waitForRequests(test.adapter, 5)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'paused' && current.roundsStarted === 2)
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 2, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests.slice(1).map(request => request.messages
      .filter(message => message.role === 'user').at(-1)?.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual([
        ['new human'],
        ['old first'],
        ['old second'],
        [expect.stringContaining('Round: 2')],
      ])
    expect(test.agent.inbox.nextTurn).toEqual([])
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'user/message'
        && event.data.source.kind === 'goal'
        && event.data.source.round > 0
        ? [[event.data.source.round, event.data.source.revision]]
        : []))
      .toEqual([[1, 1], [2, 2]])
  })

  it('ignores a late agent error from the turn before a resume', async () => {
    const test = await harness(['hang', pauseGoalOnRequest(() => test, textResponse('resumed goal reply'))])
    test.ctx.goals.create(test.agent, { objective: 'fence a late failure' })
    await waitForRequests(test.adapter, 1)
    const started = test.agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')
    if (started?.type !== 'turn/start') throw new Error('missing goal turn start')
    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before resume')
    const paused = test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })
    test.ctx.goals.resume(test.agent, { id: paused.id, revision: paused.revision })

    agentEvents(test.ctx, test.agent).emit('agent/error', {
      turn: started.data.turn,
      step: 1,
      error: new Error('late failure from the paused turn'),
    })

    await waitForRequests(test.adapter, 2)
    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.roundsStarted === 2 && current.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 2, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('waits for work queued by a pause observer before considering the next round', async () => {
    const test = await harness(['hang', textResponse('inspection answer')])
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent === test.agent && change.operation === 'pause') {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the pause' }], source: { kind: 'user' } }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause then inspect' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'paused',
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(requestText(test.adapter.requests[1]!)).toContain('inspect the pause')
  })

  it('does not re-block a goal the downstream veto already saw cancelled', async () => {
    const test = await harness([])
    let vetoed = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !vetoed) {
        vetoed = true
        agent.cancel({ kind: 'user' })
        return Promise.resolve<PreStepDecision>({
          kind: 'reject',
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'veto after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    // Cancellation already cleared the reservation and paused the goal, so the
    // veto neither touches an absent attempt nor blocks the paused goal.
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('awaits a claimed reservation stuck in pre-step during teardown without cancelling', async () => {
    const test = await harness([])
    let release: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && release === undefined) {
        await new Promise<void>((resolve) => { release = resolve })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'unload during pre-step' })
    await vi.waitFor(() => { expect(release).toBeDefined() })

    const disposal = Promise.resolve(test.driver.dispose())
    await waitForGoal(test.ctx, test.agent, goal => goal?.activation === 'disarmed')
    release?.()
    await disposal

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('ignores session events without an exact owning agent and retires disposed agent state', async () => {
    const test = await harness([])
    const orphan = test.ctx.sessions.create(SessionId('goal-session-orphan'))
    orphan.append('turn/start', {
      turn: 1,
    })
    orphan.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await handle.dispose()

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
  })
})
