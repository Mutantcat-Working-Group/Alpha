import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@mutantcat/cordis'
import type { Agent } from '@mutantcat/dsh-agent'
import AgentLoop from '@mutantcat/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@mutantcat/dsh-agent-loop-testkit'
import { SessionId } from '@mutantcat/dsh-session'
import JsonlSessionPersistence from '@mutantcat/dsh-session-persistence-jsonl'
import { collaborationModeState } from '@mutantcat/dsh-collaboration-mode'
import { writeCollaborationMode } from '@mutantcat/dsh-collaboration-mode/write'
import type { CollaborationMode } from '@mutantcat/dsh-collaboration-mode'
import SubagentRuntime from '@mutantcat/dsh-subagent'
import * as SubagentSpawn from '@mutantcat/dsh-subagent-spawn-in-process'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { TestSessionQuery } from './test-session-query.ts'
import TeamService from '../src/index.ts'
import type { Config } from '../src/types.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

/** One persistence-backed Team stack owned by its caller. */
export interface TeamHarness {
  readonly ctx: Context
  readonly root: Agent
  readonly adapter: MockAdapter
  readonly storageRoot: string
  dispose(removeStorage?: boolean): Promise<void>
}

/** Mount real Session, Agent, subagent, projection, and JSONL persistence services. */
export async function mountTeam(
  script: Script = [],
  config: Config = {},
  storageRoot = mkdtempSync(join(tmpdir(), 'dsh-agent-team-')),
  rootId = SessionId('team-root'),
  resume?: boolean,
): Promise<TeamHarness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot, compression: 'none' })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(TeamService, config)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const root = resume === true
    ? (await ctx.agents.resume({ resumeSessionId: rootId, agentOptions: { provider: 'mock', model: 'mock' } })).agent
    : await ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
  return {
    ctx, root, adapter, storageRoot,
    dispose: async (removeStorage = true) => {
      await ctx.fiber.dispose()
      if (removeStorage) rmSync(storageRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

/** Select a mode through the shared durable collaboration-mode API. */
export async function selectMode(harness: TeamHarness, mode: CollaborationMode) {
  return await writeCollaborationMode(
    harness.root.session, harness.ctx.sessions, harness.ctx.sessionProjections, () => mode,
  )
}

/** Create a named continuable child and return its initially resident Agent. */
export async function startChild(ctx: Context, parent: Agent, name?: string): Promise<Agent> {
  const started = await ctx.subagents.startContinuable({
    provider: 'spawn', label: name ?? 'worker', ...name === undefined ? {} : { name },
    request: {
      parent,
      prompt: [{ type: 'text', text: 'finish the initial task' }],
    },
    signal: new AbortController().signal,
  })
  const child = ctx.agents.get(started.childId)
  if (child === undefined) throw new Error(`child ${started.childId} was not resident`)
  return child
}

/** Resume the root through the persistence-backed Agent factory. */
export async function resumeTeamRoot(harness: TeamHarness): Promise<Agent> {
  return harness.root
}

/** Mount a Team stack with a hanging named child ready for task ownership. */
export async function mountTeamWithChild(name?: string): Promise<TeamHarness & { child: Agent }> {
  const harness = await mountTeam(['hang'])
  await selectMode(harness, 'team')
  const child = await startChild(harness.ctx, harness.root, name)
  return { ...harness, child }
}

/** Mount an enabled Team stack. */
export async function mountEnabledTeam(config: Config = {}): Promise<TeamHarness> {
  const harness = await mountTeam([], config)
  await selectMode(harness, 'team')
  return harness
}

/** Read the root's mode through the same projection reader as TeamService. */
export function modeOf(harness: TeamHarness) {
  return collaborationModeState(harness.root.session, harness.ctx.sessionProjections)
}
