/**
 * Manual Session cancellation stops the root Agent, its live subagent
 * descendants, and active subagent jobs while preserving pending inbox items.
 * @module dsh-api-session-controller/tests/commands-cancel
 */

import { Context } from '@mutantcat/cordis'
import AgentRegistry from '@mutantcat/dsh-agent'
import type { Agent, CancelOptions } from '@mutantcat/dsh-agent'
import { createInboxStub } from '@mutantcat/dsh-agent-loop-testkit'
import { JobId, type JobSnapshot } from '@mutantcat/dsh-jobs'
import SessionStore, { SessionId, type AgentCancelCause } from '@mutantcat/dsh-session'
import { describe, expect, it, vi, type Mock } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

type CancelMock = Mock<(cause: AgentCancelCause, options?: CancelOptions) => void>

async function registerAgent(
  ctx: Context,
  id: string,
  parentSession?: SessionId,
  origin?: 'subagent',
): Promise<{ agent: Agent; cancel: CancelMock }> {
  const session = ctx.sessions.create(SessionId(id), {
    meta: {
      cwd: '/workspace',
      ...(parentSession === undefined ? {} : { parentSession }),
      ...(origin === undefined ? {} : { origin }),
    },
  })
  const cancel = vi.fn<(cause: AgentCancelCause, options?: CancelOptions) => void>()
  const agent = {
    id: session.id,
    session,
    status: 'running',
    ctx,
    inbox: createInboxStub(),
    cancel,
  } as unknown as Agent
  await ctx.agents.register(agent)
  return { agent, cancel }
}

function job(
  id: string,
  owner: Agent,
  kind: JobSnapshot['kind'],
  status: JobSnapshot['status'] = 'running',
): JobSnapshot {
  return {
    id: JobId(id),
    kind,
    label: id,
    ownerSession: owner.id,
    status,
    startedAt: 1,
    reported: false,
  }
}

async function harness(): Promise<{
  ctx: Context
  controller: SessionCommandController
  root: Agent
  rootCancel: CancelMock
  child: Agent
  grandchild: Agent
  fork: Agent
  stopContinuableDescendants: Mock<(roots: readonly Agent[]) => Promise<void>>
  kill: Mock<(id: JobId, owner?: Agent, reason?: string) => 'requested' | 'already-finished'>
  list: Mock<(owner: Agent) => JobSnapshot[]>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  const { agent: root, cancel: rootCancel } = await registerAgent(ctx, 'root')
  const { agent: child } = await registerAgent(ctx, 'child', root.id, 'subagent')
  const { agent: grandchild } = await registerAgent(ctx, 'grandchild', child.id, 'subagent')
  const { agent: fork } = await registerAgent(ctx, 'fork', root.id)
  const kill = vi.fn<(id: JobId, owner?: Agent, reason?: string) => 'requested' | 'already-finished'>()
  const list = vi.fn<(owner: Agent) => JobSnapshot[]>((owner) => {
    if (owner === root) {
      return [
        job('root-subagent', root, 'subagent'),
        job('root-stopping', root, 'subagent', 'stopping'),
        job('root-bash', root, 'bash'),
        job('root-finished', root, 'subagent', 'completed'),
      ]
    }
    if (owner === child) return [job('child-subagent', child, 'subagent')]
    return []
  })
  ctx.provide('jobs', { list, kill } as never)
  const stopContinuableDescendants = vi.fn<(roots: readonly Agent[]) => Promise<void>>(async () => undefined)
  ctx.provide('subagents', { stopContinuableDescendants } as never)
  const agents = {
    serializeImageAdmission: <Value>(_agent: Agent, operation: () => Promise<Value>) => operation(),
  } as unknown as ApiSessionAgentController
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    root,
    rootCancel,
    child,
    grandchild,
    fork,
    stopContinuableDescendants,
    kill,
    list,
  }
}

describe('SessionCommandController.cancel subagent cleanup', () => {
  it('stops live subagent descendants and owned subagent jobs', async () => {
    const { ctx, controller, root, rootCancel, stopContinuableDescendants, kill } = await harness()
    try {
      expect(await controller.cancel({ sessionId: root.id })).toEqual({ accepted: true })
      expect(rootCancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
      expect(stopContinuableDescendants).toHaveBeenCalledWith([root])
      expect(kill.mock.calls.map(call => call[0])).toEqual([
        JobId('root-subagent'),
        JobId('root-stopping'),
        JobId('child-subagent'),
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('continues descendant cleanup when one interrupt fails and when the root fails', async () => {
    const { ctx, controller, root, rootCancel, stopContinuableDescendants, kill } = await harness()
    const error = new Error('root cancel failed')
    rootCancel.mockImplementation(() => { throw error })
    stopContinuableDescendants.mockRejectedValueOnce(new Error('descendant stop failed'))
    try {
      await expect(controller.cancel({ sessionId: root.id })).rejects.toBe(error)
      expect(kill).toHaveBeenCalledTimes(3)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('cancels without optional job and subagent services', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    installSessionReadTestServices(ctx)
    const { agent: root, cancel: rootCancel } = await registerAgent(ctx, 'standalone-root')
    const controller = new SessionCommandController(ctx, {} as ApiSessionAgentController, '/workspace')
    try {
      expect(await controller.cancel({ sessionId: root.id })).toEqual({ accepted: true })
      expect(rootCancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
