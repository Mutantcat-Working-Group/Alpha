import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@mutantcat/cordis'
import type { Agent } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@mutantcat/dsh-agent-loop-testkit'
import { ToolCallId } from '@mutantcat/dsh-llm'
import { createScope, scopeOf } from '@mutantcat/dsh-scope'
import { SessionId } from '@mutantcat/dsh-session'
import JsonlSessionPersistence from '@mutantcat/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@mutantcat/dsh-session-query'
import { collaborationModeState } from '@mutantcat/dsh-collaboration-mode'
import { writeCollaborationMode } from '@mutantcat/dsh-collaboration-mode/write'
import { TeamTaskId, TeamId } from '@mutantcat/dsh-agent-team'
import SubagentRuntime from '@mutantcat/dsh-subagent'
import * as SubagentSpawn from '@mutantcat/dsh-subagent-spawn-in-process'
import { defineContentToolFixture } from '@mutantcat/dsh-tools'
import type { ToolRunContext } from '@mutantcat/dsh-tools'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import TeamService from '../../agent-team/src/index.ts'
import * as toolTeam from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []
const TEAM_TOOLS = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-tool-agent-team-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot, compression: 'none' })
  await ctx.plugin(TestSessionQuery)
  ctx.on('session/flush', () => {})
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(TeamService)
  const fiber = await ctx.plugin(toolTeam)
  ctx.llm.registerAdapter(['mock'], new MockAdapter(['hang']))
  const rootHandle = await ctx.agents.create({ sessionId: SessionId('tool-team-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  const otherHandle = await ctx.agents.create({ sessionId: SessionId('tool-team-other'), agentOptions: { provider: 'mock', model: 'mock' } })
  return { ctx, root: rootHandle.agent, other: otherHandle.agent, fiber, rootHandle, otherHandle }
}

async function toolNames(ctx: Context, agent: Agent): Promise<string[]> {
  const scope = scopeOf(agent.ctx)
  if (scope === undefined) throw new Error('expected an Agent scope')
  return (await ctx.systemPrompt.assemble({ scope })).tools.map(schema => schema.name)
}

async function teamNames(ctx: Context, agent: Agent): Promise<string[]> {
  return (await toolNames(ctx, agent)).filter(name => TEAM_TOOLS.includes(name)).sort()
}

async function select(ctx: Context, agent: Agent, mode: 'off' | 'team' | 'swarm') {
  return await writeCollaborationMode(agent.session, ctx.sessions, ctx.sessionProjections, () => mode)
}

async function settleTools(ctx: Context, agent: Agent, expected: string[]): Promise<void> {
  await vi.waitFor(async () => { expect(await teamNames(ctx, agent)).toEqual(expected) }, { timeout: 5_000 })
}

function getTool(_ctx: Context, agent: Agent, name: string) {
  const tool = agent.ctx.tools.get(name, agent)
  if (tool === undefined) throw new Error(`${name} is unavailable`)
  return tool
}

function execution(agent: Agent | undefined, name: string, args: unknown, signal = new AbortController().signal) {
  return {
    agent, signal, name, arguments: args, callId: ToolCallId(`call-${name}`),
  } as ToolRunContext
}

async function createTask(agent: Agent, subject: string, extra: Record<string, unknown> = {}) {
  return await getTool(agent.ctx, agent, 'team_task_create').execute(
    { subject, description: `${subject} details`, ...extra }, execution(agent, 'team_task_create', {}),
  ) as { id: string; revision: number; [key: string]: unknown }
}

async function updateTask(
  ctx: Context, agent: Agent, id: string, revision: number, action: string, extra: Record<string, unknown> = {},
) {
  return await getTool(ctx, agent, 'team_task_update').execute(
    { task_id: id, expected_revision: revision, action, ...extra }, execution(agent, 'team_task_update', {}),
  ) as { revision: number; status: string; owner?: string; [key: string]: unknown }
}

describe('tool-agent-team', () => {
  it('installs for roots and descendants only in Team mode and removes them on Swarm or plugin disposal', async () => {
    const { ctx, root, other, fiber } = await setup()
    expect(await teamNames(ctx, root)).toEqual([])
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    expect(await teamNames(ctx, other)).toEqual([])

    const child = await ctx.subagents.startContinuable({
      provider: 'spawn', name: 'worker', label: 'worker',
      request: { parent: root, prompt: [{ type: 'text', text: 'work' }] },
      signal: new AbortController().signal,
    })
    const resident = ctx.agents.get(child.childId)
    expect(resident).toBeDefined()
    await settleTools(ctx, resident!, TEAM_TOOLS)

    const requestCount = ctx.agents.list().length
    await select(ctx, root, 'swarm')
    await settleTools(ctx, root, [])
    await settleTools(ctx, resident!, [])
    expect(collaborationModeState(root.session, ctx.sessionProjections)).toBe('swarm')
    expect(ctx.agents.list()).toHaveLength(requestCount)
    expect(ctx.agents.get(child.childId)).toBe(resident)

    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    await fiber.dispose()
    await settleTools(ctx, root, [])
    await settleTools(ctx, resident!, [])
    expect(ctx.agents.get(child.childId)).toBe(resident)
  })

  it('rolls back a failed installation and retains a same-scope collision', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    await fiber.dispose()
    const scope = scopeOf(root.ctx)
    expect((await ctx.systemPrompt.assemble(scope === undefined ? {} : { scope })).sections.some(section => section.name === 'team:policy')).toBe(false)
    root.ctx.tools.register(defineContentToolFixture({
      name: 'team_task_create', description: 'collision', parameters: {},
      async execute() { return [{ type: 'text', text: 'collision' }] },
    }))

    await ctx.plugin(toolTeam)
    await vi.waitFor(async () => { expect(await teamNames(ctx, root)).toEqual(['team_task_create']) })
    expect((await ctx.systemPrompt.assemble(scope === undefined ? {} : { scope })).sections.some(section => section.name === 'team:policy')).toBe(false)
  })

  it('executes task commands and has the function-plugin export shape', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    expect(ctx.agentTeams.isEnabled(root)).toBe(true)
    await settleTools(ctx, root, TEAM_TOOLS)
    const signal = new AbortController().signal
    const createTool = root.ctx.tools.get('team_task_create', root)
    if (createTool === undefined) throw new Error('team_task_create is unavailable')
    await createTool.execute(
      { subject: 'ship', description: 'verify the team task tools' },
      { agent: root, signal, name: 'team_task_create', arguments: {}, callId: ToolCallId('create') } as ToolRunContext,
    )
    const task = ctx.agentTeams.listTasks(root)[0]!
    expect(task).toMatchObject({ subject: 'ship', status: 'pending', ready: true })
    expect(toolTeam.name).toBe('tool-agent-team')
    expect('default' in toolTeam).toBe(false)
  })

  it('creates, reads, filters, and paginates named tasks', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const first = await createTask(root, 'first', { blocked_by: [], write_scopes: ['src'] })
    expect(first).toMatchObject({ subject: 'first', status: 'pending', ready: true, writeScopes: ['src'] })
    expect(first).not.toHaveProperty('owner')
    const second = await createTask(root, 'second')
    const claimed = await updateTask(ctx, root, first.id, first.revision, 'claim')
    expect(claimed).toMatchObject({ status: 'in_progress', owner: 'lead' })
    const getter = root.ctx.tools.get('team_task_get', root)!
    expect(await getter.execute({ task_id: first.id }, execution(root, 'team_task_get', {})))
      .toMatchObject({ id: first.id, revision: claimed.revision, owner: 'lead' })
    expect(getter.output.render({}, claimed as never)).toEqual([{ type: 'text', text: JSON.stringify(claimed) }])
    const list = getTool(ctx, root, 'team_task_list')
    expect(await list.execute({}, execution(root, 'team_task_list', {}))).toEqual({
      tasks: [claimed, second],
    })
    expect(await list.execute({ status: 'pending', ready: true }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [second] })
    expect(await list.execute({ ready: false }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [claimed] })
    expect(await list.execute({ cursor: 20, limit: 1 }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [] })
    expect(await list.execute({ owner: 'lead' }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [claimed] })
    expect(await list.execute({ unowned: true }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [second] })
    expect(await list.execute({ unowned: false }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [claimed] })
    expect(await list.execute({ limit: 1 }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [claimed], nextCursor: 1 })
    expect(await list.execute({ cursor: 1, limit: 1 }, execution(root, 'team_task_list', {})))
      .toEqual({ tasks: [second] })
    expect(list.output.render({}, { tasks: [claimed], nextCursor: 1 } as never)).toEqual([{
      type: 'text', text: JSON.stringify({ tasks: [claimed], nextCursor: 1 }),
    }])
    await expect(getter.execute({ task_id: 'missing' }, execution(root, 'team_task_get', {})))
      .rejects.toMatchObject({ code: 'TEAM_TASK_NOT_FOUND' })
    for (const input of [{ cursor: -1 }, { cursor: 1.5 }, { limit: 0 }, { limit: 101 }, { owner: 'lead', unowned: true }]) {
      await expect(list.execute(input, execution(root, 'team_task_list', {}))).rejects.toBeInstanceOf(Error)
    }
  })

  it('forwards every update action and supports child and self owner names', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const child = await ctx.subagents.startContinuable({
      provider: 'spawn', name: 'worker', label: 'worker',
      request: { parent: root, prompt: [{ type: 'text', text: 'work' }] },
      signal: new AbortController().signal,
    })
    const resident = ctx.agents.get(child.childId)
    if (resident === undefined) throw new Error('child is not resident')
    const first = await createTask(resident, 'first')
    const blocker = await createTask(resident, 'blocker')
    const dependent = await createTask(resident, 'dependent', { blocked_by: [blocker.id] })
    const assigned = await updateTask(ctx, root, first.id, first.revision, 'reassign', { owner: 'worker' })
    expect(assigned).toMatchObject({ owner: 'worker', status: 'in_progress' })
    const unassigned = await updateTask(ctx, root, first.id, assigned.revision, 'reassign')
    expect(unassigned).not.toHaveProperty('owner')
    const reassigned = await updateTask(ctx, root, first.id, unassigned.revision, 'reassign', { owner: 'worker' })
    expect(await updateTask(ctx, resident, first.id, reassigned.revision, 'edit', {
      subject: 'edited', description: 'edited details', write_scopes: ['test'],
    })).toMatchObject({ subject: 'edited', description: 'edited details', writeScopes: ['test'] })
    await expect(updateTask(ctx, resident, dependent.id, dependent.revision, 'set_dependencies', {
      blocked_by: [blocker.id, blocker.id],
    })).rejects.toMatchObject({ code: 'TEAM_TASK_UNAUTHORIZED' })
    const noBlockers = await updateTask(ctx, root, dependent.id, dependent.revision, 'set_dependencies', {
      blocked_by: [],
    })
    const childClaimed = await updateTask(ctx, resident, first.id, reassigned.revision + 1, 'release')
    expect(childClaimed.status).toBe('pending')
    const completed = await updateTask(ctx, resident, first.id, childClaimed.revision, 'claim')
    expect(completed.status).toBe('in_progress')
    const complete = await updateTask(ctx, resident, first.id, completed.revision, 'complete')
    expect(complete.status).toBe('completed')
    const reopened = await updateTask(ctx, resident, first.id, complete.revision, 'reopen')
    expect(reopened.status).toBe('pending')
    const deletedBlocker = await updateTask(ctx, root, blocker.id, blocker.revision, 'delete')
    expect(deletedBlocker.status).toBe('deleted')
    expect(noBlockers.status).toBe('pending')
  })

  it('rejects missing callers and unknown owner names without changing tasks', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    for (const [name, input] of [
      ['team_task_create', { subject: 'task', description: 'details' }],
      ['team_task_get', { task_id: 'task-1' }],
      ['team_task_list', {}],
      ['team_task_update', { task_id: 'task-1', expected_revision: 1, action: 'claim' }],
    ] as const) {
      const tool = getTool(ctx, root, name)
      await expect(tool.execute(input, execution(undefined, name, input))).rejects.toThrow('requires a calling Agent')
    }
    const task = await createTask(root, 'task')
    await expect(updateTask(ctx, root, task.id, task.revision, 'reassign', { owner: 'missing' }))
      .rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
    await expect(getTool(ctx, root, 'team_task_get').execute({ task_id: task.id }, execution(root, 'team_task_get', {})))
      .resolves.toMatchObject({ revision: 1 })
    const controller = new AbortController()
    controller.abort()
    await expect(getTool(ctx, root, 'team_task_create').execute(
      { subject: 'aborted', description: 'aborted' }, execution(root, 'team_task_create', {}, controller.signal),
    )).rejects.toThrow('aborted')
    await expect(getTool(ctx, root, 'team_task_update').execute(
      { task_id: task.id, expected_revision: 1, action: 'claim' },
      execution(root, 'team_task_update', {}, controller.signal),
    )).rejects.toThrow('aborted')
  })

  it('disposes dynamic tools with its plugin', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    await fiber.dispose()
    expect(await teamNames(ctx, root)).toEqual([])
  })

  it('keeps reconciled tools after a transient authorization failure', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const failure = new Error('subagent lookup failed')
    const spy = vi.spyOn(ctx.subagents, 'rootOf').mockImplementationOnce(() => { throw failure })
    ctx.emit('tools/change')
    await vi.waitFor(() => { expect(spy).toHaveBeenCalled() })
    await settleTools(ctx, root, TEAM_TOOLS)
    spy.mockRestore()
    await select(ctx, root, 'off')
    await settleTools(ctx, root, [])
  })

  it('rolls back partial installs, warns on disposal failure, and retries', async () => {
    const { ctx, root, fiber } = await setup()
    const originalInject = root.ctx.inject.bind(root.ctx)
    const inject = vi.spyOn(root.ctx, 'inject')
    const dispose = vi.fn(async () => {})
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, (runtimeCtx) => {
        callback(runtimeCtx)
        throw new Error('mount failed')
      })
      const originalDispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await originalDispose()
        await dispose()
        throw new Error('dispose failed')
      })
      return installed
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await select(ctx, root, 'team')
      await vi.waitFor(() => { expect(dispose).toHaveBeenCalledOnce() })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed to dispose Team tools after install error') as never)
      await settleTools(ctx, root, TEAM_TOOLS)
    }
    finally {
      inject.mockRestore()
      warn.mockRestore()
    }
    await fiber.dispose()
  })

  it('does not reinstall tools for an Agent disposed during reconciliation', async () => {
    const { ctx, root, rootHandle, fiber } = await setup()
    const originalInject = root.ctx.inject.bind(root.ctx)
    const inject = vi.spyOn(root.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      void rootHandle.dispose()
      return installed
    })
    await expect(select(ctx, root, 'team')).rejects.toThrow('flush on a closed handle')
    await vi.waitFor(() => { expect(inject).toHaveBeenCalledOnce() })
    await vi.waitFor(() => { expect(ctx.agents.get(root.id)).toBeUndefined() })
    expect(await teamNames(ctx, root)).toEqual([])
    inject.mockRestore()
    await fiber.dispose()
  })

  it('waits for in-flight tool removal during plugin teardown', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const originalInject = root.ctx.inject.bind(root.ctx)
    const inject = vi.spyOn(root.ctx, 'inject')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        entered.resolve(undefined)
        await release.promise
        await dispose()
      })
      return installed
    })
    await select(ctx, root, 'off')
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const turningOff = select(ctx, root, 'off')
    await entered.promise
    let unloaded = false
    const unloading = fiber.dispose().then(() => { unloaded = true })
    await Promise.resolve()
    expect(unloaded).toBe(false)
    release.resolve(undefined)
    await Promise.all([turningOff, unloading])
    expect(unloaded).toBe(true)
    inject.mockRestore()
  })

  it('handles disposal without installed tools and waits for pending reconciliation', async () => {
    const { ctx, other, otherHandle, root, rootHandle, fiber } = await setup()
    ctx.emit('agent/disposed', { agent: other })
    await otherHandle.dispose()
    await settleTools(ctx, other, [])
    const originalInject = root.ctx.inject.bind(root.ctx)
    const inject = vi.spyOn(root.ctx, 'inject')
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      void installed.await().then(() => {
        entered.resolve(undefined)
        return release.promise
      })
      return installed
    })
    await select(ctx, root, 'team')
    ctx.emit('agent/disposed', { agent: root })
    const disposal = rootHandle.dispose()
    release.resolve(undefined)
    await entered.promise
    await disposal
    await vi.waitFor(() => { expect(ctx.agents.get(root.id)).toBeUndefined() })
    expect(await teamNames(ctx, root)).toEqual([])
    inject.mockRestore()
    await fiber.dispose()
  })

  it('does not let a delayed old lifecycle cleanup remove a replacement installation', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    await select(ctx, root, 'off')
    await settleTools(ctx, root, [])
    const inject = vi.spyOn(root.ctx, 'inject')
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const releaseUninstall = Promise.withResolvers<undefined>()
    const uninstallStarted = Promise.withResolvers<undefined>()
    const firstInstall = inject.mock.results[0]?.value as { dispose(): Promise<void> }
    const dispose = firstInstall.dispose.bind(firstInstall)
    vi.spyOn(firstInstall, 'dispose').mockImplementation(async () => {
      uninstallStarted.resolve(undefined)
      await releaseUninstall.promise
      await dispose()
    })
    try {
      const turningOff = select(ctx, root, 'off')
      await uninstallStarted.promise
      ctx.emit('agent/disposed', { agent: root })
      ctx.emit('agent/created', { agent: root, source: 'startup' })
      const turningOn = select(ctx, root, 'team')
      await Promise.resolve()
      expect(inject).toHaveBeenCalledTimes(1)
      releaseUninstall.resolve(undefined)
      await Promise.all([turningOff, turningOn])
      await vi.waitFor(() => { expect(inject).toHaveBeenCalledTimes(2) })
      await Promise.resolve()
      await settleTools(ctx, root, TEAM_TOOLS)
    }
    finally {
      releaseUninstall.resolve(undefined)
      inject.mockRestore()
      await fiber.dispose()
    }
  })

  it('removes tools when disposal fails and hides policy text after mode changes', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const scope = scopeOf(root.ctx)!
    expect((await ctx.systemPrompt.assemble({ scope })).sections.find(section => section.name === 'team:policy')?.text)
      .toContain('Agent Teams is available')
    const originalInject = root.ctx.inject.bind(root.ctx)
    const inject = vi.spyOn(root.ctx, 'inject')
    inject.mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      const dispose = installed.dispose.bind(installed)
      vi.spyOn(installed, 'dispose').mockImplementation(async () => {
        await dispose()
        throw new Error('remove failed')
      })
      return installed
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    await select(ctx, root, 'off')
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    await select(ctx, root, 'off')
    await settleTools(ctx, root, [])
    expect(warn).toHaveBeenCalledWith('tool-agent-team: failed to remove Team tools: Error: remove failed')
    expect((await ctx.systemPrompt.assemble({ scope })).sections.find(section => section.name === 'team:policy')?.text)
      .toBeUndefined()
    inject.mockRestore()
    warn.mockRestore()
    await fiber.dispose()
  })

  it('waits for an existing installation and handles reentrant reconciliation', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const inject = vi.spyOn(root.ctx, 'inject')
    await select(ctx, root, 'off')
    await settleTools(ctx, root, [])
    ctx.emit('tools/change')
    ctx.emit('tools/change')
    await settleTools(ctx, root, [])
    expect(inject).not.toHaveBeenCalled()
    inject.mockRestore()
    await fiber.dispose()
  })

  it('projects a stored owner id when its captured name is unavailable', async () => {
    const { ctx, root } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    root.session.append('team/task', {
      version: 2, teamId: TeamId(root.id),
      task: {
        id: TeamTaskId('task-1'), revision: 1, subject: 'legacy', description: 'legacy owner',
        status: 'in_progress', ownerId: root.id, blockedBy: [], writeScopes: [],
      },
    })
    expect(await getTool(ctx, root, 'team_task_get').execute(
      { task_id: 'task-1' }, execution(root, 'team_task_get', {}),
    )).toMatchObject({ owner: root.id })
  })

  it('hides guidance while disabled and removes an installation invalidated during its await', async () => {
    const { ctx, root, fiber } = await setup()
    await select(ctx, root, 'team')
    await settleTools(ctx, root, TEAM_TOOLS)
    const enabled = vi.spyOn(ctx.agentTeams, 'isEnabled').mockReturnValue(false)
    const scope = scopeOf(root.ctx)!
    expect((await ctx.systemPrompt.assemble({ scope })).sections.find(section => section.name === 'team:policy')?.text)
      .toBe('')
    enabled.mockReturnValue(true)
    ctx.emit('tools/change')
    await vi.waitFor(() => { expect(enabled).toHaveBeenCalled() })
    enabled.mockReturnValue(false)
    ctx.emit('tools/change')
    await settleTools(ctx, root, [])
    enabled.mockRestore()
    await fiber.dispose()
  })

  it('ignores foreign Agents in a scoped composition', async () => {
    const { ctx, root, fiber } = await setup()
    await fiber.dispose()
    const composition = createScope(ctx, {})
    const scopedFiber = await composition.ctx.plugin(toolTeam)
    await select(ctx, root, 'team')
    ctx.emit('tools/change')
    await settleTools(ctx, root, [])
    await scopedFiber.dispose()
  })

  it('uninstalls when mode changes during installation and after disposal starts', async () => {
    const { ctx, root, rootHandle, fiber } = await setup()
    const originalInject = root.ctx.inject.bind(root.ctx)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(root.ctx, 'inject').mockImplementationOnce((dependencies, callback) => {
      const installed = originalInject(dependencies, callback)
      void installed.await().then(() => {
        entered.resolve(undefined)
        return release.promise
      })
      return installed
    })
    await select(ctx, root, 'team')
    await entered.promise
    expect(getTool(ctx, root, 'team_task_list').isConcurrencySafe?.({})).toBe(true)
    expect(getTool(ctx, root, 'team_task_get').isConcurrencySafe?.({ task_id: 'task-1' })).toBe(true)
    await select(ctx, root, 'off')
    release.resolve(undefined)
    await settleTools(ctx, root, [])
    await rootHandle.dispose()
    await settleTools(ctx, root, [])
    await fiber.dispose()
  })
})
