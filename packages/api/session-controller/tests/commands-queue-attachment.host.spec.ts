import { RemoteError } from '@mutantcat/dsh-typert-protocol'
import { Context } from '@mutantcat/cordis'
import AgentRegistry from '@mutantcat/dsh-agent'
import type { Agent, Inbox, ModelSelectionRef } from '@mutantcat/dsh-agent'
import { AttachmentError, AttachmentId } from '@mutantcat/dsh-attachment'
import type { ImageAttachmentRef } from '@mutantcat/dsh-attachment'
import { createAssistantMessage, createUserMessage, MessageId } from '@mutantcat/dsh-llm'
import type { ContextFormed } from '@mutantcat/dsh-llm'
import SessionStore, {
  SESSION_FORMAT_VERSION, Session, SessionId, SessionLogOffset, SessionSeq,
} from '@mutantcat/dsh-session'
import type { SessionEvent, SessionHeader, UserMessage } from '@mutantcat/dsh-session'
import { snapshotSubagentDescriptor, SUBAGENT_DESCRIPTOR_VERSION } from '@mutantcat/dsh-subagent'
import { subagentIdentityProjectionDefinition } from '@mutantcat/dsh-subagent/src/projection.ts'
import { describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { createInboxStub } from '@mutantcat/dsh-agent-loop-testkit'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

declare module '@mutantcat/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

async function commandHarness(
  childMode?: 'continuable' | 'seeded-continuable' | 'seed-only' | 'one-shot' | 'unknown' | 'corrupt',
): Promise<{
  ctx: Context
  controller: SessionCommandController
  agent: Agent
  inbox: Inbox
  steer: ReturnType<typeof vi.fn>
  steerPending: ReturnType<typeof vi.fn>
  steerPendingBatch: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  unregister: () => Promise<void>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  ctx.sessionProjections.register(subagentIdentityProjectionDefinition)
  const sessionId = SessionId('commands-session')
  const ancestor = Session.create(SessionId('ancestor'))
  ancestor.append('subagent/descriptor', snapshotSubagentDescriptor({
    mode: 'continuable', provider: 'test', label: 'ancestor',
  }))
  // A seeded child inherits exactly the ancestor prefix; its own descriptor
  // is appended after creation, as the continuation manager does. `seed-only`
  // never appends one: the identity folds as continuable, but from the
  // inherited prefix rather than this Session's own suffix.
  const lineage = childMode === 'seeded-continuable' || childMode === 'seed-only'
    ? ancestor.snapshotEvents()
    : undefined
  const session = ctx.sessions.create(sessionId, {
    ...lineage === undefined ? {} : { seed: lineage, inheritedEventCount: SessionLogOffset(lineage.length) },
    meta: {
      cwd: '/workspace',
      ...(childMode === undefined ? {} : {
        origin: 'subagent' as const,
        parentSession: SessionId('offline-parent'),
      }),
      ...lineage === undefined ? {} : { isSeeded: true },
    },
  })
  if (childMode === 'continuable' || childMode === 'seeded-continuable') {
    session.append('subagent/descriptor', snapshotSubagentDescriptor({
      mode: 'continuable', provider: 'test', label: 'child',
    }))
  } else if (childMode === 'one-shot') {
    session.append('subagent/descriptor', snapshotSubagentDescriptor({
      mode: 'one-shot', provider: 'test', label: 'child',
    }))
  } else if (childMode === 'corrupt') {
    session.append('subagent/descriptor', {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'continuable',
      provider: 1,
    } as never)
  }
  const inbox = createInboxStub()
  const steer = vi.fn((message: UserMessage) => { inbox.append('next-step', message) })
  const steerPending = vi.fn((messageId: UserMessage['id']) => {
    return inbox.moveTo(messageId, 'next-step', 0)
  })
  const steerPendingBatch = vi.fn((messageIds: readonly UserMessage['id'][]) => {
    inbox.moveBatch(messageIds, 'next-step')
  })
  const cancel = vi.fn()
  const agent = {
    id: session.id,
    session,
    inbox,
    status: 'running',
    ctx,
    steer,
    steerPending,
    steerPendingBatch,
    followup: vi.fn(),
    cancel,
  } as unknown as Agent
  const unregister = await ctx.agents.register(agent)
  ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  const selection: ModelSelectionRef = {
    current: { provider: 'fixture', model: 'fixture-model' },
    assembled: undefined,
  }
  const agents = {
    resolveAgent: (id: SessionId) => Promise.resolve(id === agent.id
      ? { agent }
      : { error: new RemoteError('session/not-found', 'missing', { sessionId: id }) }),
    selectionFor: () => selection,
    serializeImageAdmission: <Value>(_agent: Agent, operation: () => Promise<Value>) => operation(),
    composeAgent: () => Promise.resolve({ setup: () => {} }),
  } as unknown as ApiSessionAgentController
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    agent,
    inbox,
    steer,
    steerPending,
    steerPendingBatch,
    cancel,
    unregister,
  }
}

async function expectFailure(operation: Promise<unknown>, code: string): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code })
}

describe('Session queue commands', () => {
  it('preserves the cold Agent resolver rejection', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    const error = new RemoteError('session/agent-busy', 'owned by a child', { reason: 'subagent-owned' })
    const controller = new SessionCommandController(ctx, {
      resolveAgent: () => Promise.resolve({ error }),
    } as unknown as ApiSessionAgentController, '/workspace')
    try {
      await expect(controller.updateQueue({
        sessionId: SessionId('cold-child'), itemId: MessageId('pending'), action: { kind: 'remove' },
      })).rejects.toBe(error)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('edits, removes, steers, and rejects stale queue occurrences', async () => {
    const { ctx, controller, agent, inbox, steerPending, cancel } = await commandHarness()
    const queued = createUserMessage({ content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    inbox.append('next-turn', queued)
    inbox.append('next-step', nextStep)

    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: agent.id,
      itemId: queued.id,
      action: {
        kind: 'edit',
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('att-edit'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
          },
        }],
      },
    })), 'session/attachment-invalid')
    for (const content of [[], [{ type: 'text' as const, text: ' \t\n' }]]) {
      await expectFailure(Promise.resolve().then(() => controller.updateQueue({
        sessionId: agent.id,
        itemId: queued.id,
        action: { kind: 'edit', content },
      })), 'gateway/bad-request')
    }
    expect(inbox.nextTurn[0]?.content).toEqual([{ type: 'text', text: 'queued' }])
    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: SessionId('missing'), itemId: queued.id, action: { kind: 'remove' },
    })), 'session/queue-item-not-found')
    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: agent.id, itemId: MessageId('missing'), action: { kind: 'remove' },
    })), 'session/queue-item-not-found')
    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: agent.id, itemId: nextStep.id, action: { kind: 'steer' },
    })), 'session/steer-unavailable')

    Object.assign(agent, { status: 'idle' })
    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: agent.id, itemId: queued.id, action: { kind: 'steer' },
    })), 'session/steer-unavailable')
    expect(await controller.updateQueue({
      sessionId: agent.id,
      itemId: queued.id,
      action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] },
    })).toEqual({ accepted: true })
    expect(inbox.nextTurn[0]?.content).toEqual([{ type: 'text', text: 'edited' }])
    // An edit rewrites content in place, so the occurrence a client addressed
    // by id stays addressable.
    expect(inbox.nextTurn[0]?.id).toBe(queued.id)
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: nextStep.id, action: { kind: 'remove' },
    })).toEqual({ accepted: true })

    Object.assign(agent, { status: 'running' })
    const steered = inbox.nextTurn[0]
    if (steered === undefined) throw new Error('missing edited queue item')
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: steered.id, action: { kind: 'steer' },
    })).toEqual({ accepted: true })
    expect(steerPending).toHaveBeenLastCalledWith(steered.id)

    const queuedFile = createUserMessage({
      content: [{
        type: 'file',
        attachment: { attachmentId: AttachmentId('file-queued'), name: 'queued.txt', bytes: 6 },
      }],
      source: { kind: 'user', rpcId: 'file-rpc' as never },
    })
    inbox.append('next-turn', queuedFile)
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: queuedFile.id, action: { kind: 'steer' },
    })).toEqual({ accepted: true })
    expect(steerPending).toHaveBeenLastCalledWith(queuedFile.id)
    expect(queuedFile).toMatchObject({
      source: { kind: 'user', rpcId: 'file-rpc' },
      content: [{ type: 'file', attachment: { name: 'queued.txt', bytes: 6 } }],
    })

    const mixed = createUserMessage({
      content: [
        { type: 'text', text: 'old text' },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('image-mixed'),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
        {
          type: 'file',
          attachment: { attachmentId: AttachmentId('file-mixed'), name: 'mixed.txt', bytes: 9 },
        },
      ],
      source: { kind: 'user', rpcId: 'mixed-rpc' as never },
    })
    const onlyAttachments = createUserMessage({
      content: [
        {
          type: 'file',
          attachment: { attachmentId: AttachmentId('file-only'), name: 'only.txt', bytes: 4 },
        },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('image-only'),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      ],
      source: { kind: 'user', rpcId: 'only-rpc' as never },
    })
    inbox.append('next-turn', mixed)
    inbox.append('next-turn', onlyAttachments)

    expect(await controller.updateQueue({
      sessionId: agent.id,
      itemId: mixed.id,
      action: { kind: 'edit', content: [{ type: 'text', text: 'new text' }] },
    })).toEqual({ accepted: true })
    const editedMixed = inbox.nextTurn.find(message => message.id === mixed.id)
    expect(editedMixed).toMatchObject({
      id: mixed.id,
      source: mixed.source,
      content: [
        { type: 'text', text: 'new text' },
        { type: 'image', attachment: { attachmentId: 'image-mixed' } },
        { type: 'file', attachment: { attachmentId: 'file-mixed', name: 'mixed.txt', bytes: 9 } },
      ],
    })

    expect(await controller.updateQueue({
      sessionId: agent.id,
      itemId: onlyAttachments.id,
      action: { kind: 'edit', content: [{ type: 'text', text: 'caption' }] },
    })).toEqual({ accepted: true })
    const editedOnly = inbox.nextTurn.find(message => message.id === onlyAttachments.id)
    expect(editedOnly).toMatchObject({
      id: onlyAttachments.id,
      source: onlyAttachments.source,
      content: [
        { type: 'text', text: 'caption' },
        { type: 'file', attachment: { attachmentId: 'file-only', name: 'only.txt', bytes: 4 } },
        { type: 'image', attachment: { attachmentId: 'image-only' } },
      ],
    })

    const surrounding = createUserMessage({
      content: [
        {
          type: 'file',
          attachment: { attachmentId: AttachmentId('file-before'), name: 'before.txt', bytes: 4 },
        },
        { type: 'text', text: 'old middle' },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('image-after'),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      ],
      source: { kind: 'user', rpcId: 'surrounding-rpc' as never },
    })
    inbox.append('next-turn', surrounding)
    expect(await controller.updateQueue({
      sessionId: agent.id,
      itemId: surrounding.id,
      action: { kind: 'edit', content: [{ type: 'text', text: 'new middle' }] },
    })).toEqual({ accepted: true })
    const editedSurrounding = inbox.nextTurn.find(message => message.id === surrounding.id)
    expect(editedSurrounding).toMatchObject({
      id: surrounding.id,
      source: surrounding.source,
      content: [
        { type: 'file', attachment: { attachmentId: 'file-before' } },
        { type: 'text', text: 'new middle' },
        { type: 'image', attachment: { attachmentId: 'image-after' } },
      ],
    })

    await expectFailure(controller.cancel({
      sessionId: SessionId('missing'),
    }), 'session/not-found')
    expect(await controller.cancel({ sessionId: agent.id })).toEqual({ accepted: true })
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    await ctx.fiber.dispose()
  })

  it('raises a queued item within its own pending list', async () => {
    const { ctx, controller, agent, inbox } = await commandHarness()
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const step = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    inbox.append('next-step', step)

    await expectFailure(Promise.resolve().then(() => controller.updateQueue({
      sessionId: agent.id, itemId: MessageId('missing'), action: { kind: 'raise' },
    })), 'session/queue-item-not-found')
    // The leading item has nothing to yield to, so the request still lands.
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: first.id, action: { kind: 'raise' },
    })).toEqual({ accepted: true })
    expect(inbox.nextTurn.map(entry => entry.id)).toEqual([first.id, second.id])

    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: second.id, action: { kind: 'raise' },
    })).toEqual({ accepted: true })
    expect(inbox.nextTurn.map(entry => entry.id)).toEqual([second.id, first.id])
    // Raising never crosses the step boundary: the step message keeps its list.
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: step.id, action: { kind: 'raise' },
    })).toEqual({ accepted: true })
    expect(inbox.nextStep.map(entry => entry.id)).toEqual([step.id])
    await ctx.fiber.dispose()
  })

  it.each(['continuable', 'seeded-continuable'] as const)(
    'mutates both inbox destinations of a live %s child while its parent is offline',
    async (childMode) => {
      const { ctx, controller, agent, inbox, steerPending } = await commandHarness(childMode)
      const queued = createUserMessage({
        content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' },
      })
      const context = createUserMessage({
        content: [{ type: 'text', text: 'context' }], source: { kind: 'test' },
      })
      inbox.append('next-turn', queued)
      inbox.append('next-step', context)

      expect(await controller.updateQueue({
        sessionId: agent.id,
        itemId: context.id,
        action: { kind: 'edit', content: [{ type: 'text', text: 'edited context' }] },
      })).toEqual({ accepted: true })
      const editedContext = inbox.nextStep[0]
      expect(editedContext).toMatchObject({
        content: [{ type: 'text', text: 'edited context' }],
        source: context.source,
      })
      expect(editedContext?.id).toBe(context.id)
      if (editedContext === undefined) throw new Error('missing edited context')
      expect(await controller.updateQueue({
        sessionId: agent.id, itemId: editedContext.id, action: { kind: 'remove' },
      })).toEqual({ accepted: true })
      expect(await controller.updateQueue({
        sessionId: agent.id, itemId: queued.id, action: { kind: 'steer' },
      })).toEqual({ accepted: true })
      expect(steerPending).toHaveBeenCalledWith(queued.id)
      await ctx.fiber.dispose()
    },
  )

  it('hands the selected message to atomic Agent steering without discarding it', async () => {
    const { ctx, controller, agent, inbox, steer, steerPending } = await commandHarness('continuable')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }], source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }], source: { kind: 'user' },
    })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: first.id, action: { kind: 'steer' },
    })).toEqual({ accepted: true })
    expect(steerPending).toHaveBeenCalledWith(first.id)
    expect(steer).not.toHaveBeenCalled()
    expect(inbox.nextTurn).toEqual([second])
    expect(inbox.nextStep).toEqual([first])
    await ctx.fiber.dispose()
  })

  it('leaves the selected message pending when atomic Agent steering rejects it', async () => {
    const { ctx, controller, agent, inbox, steerPending } = await commandHarness('continuable')
    const queued = createUserMessage({
      content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' },
    })
    inbox.append('next-turn', queued)
    steerPending.mockImplementation(() => { throw new Error('turn no longer accepts steering') })
    await expect(controller.updateQueue({
      sessionId: agent.id, itemId: queued.id, action: { kind: 'steer' },
    })).rejects.toThrow('turn no longer accepts steering')
    expect(inbox.nextTurn).toEqual([queued])
    expect(inbox.nextStep).toEqual([])
    await ctx.fiber.dispose()
  })

  it('steers a whole queue in one FIFO batch before waking the Agent', async () => {
    const { ctx, controller, agent, inbox, steerPendingBatch } = await commandHarness('continuable')
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    expect(await controller.steerQueue({ sessionId: agent.id, itemIds: [first.id, second.id] })).toEqual({ accepted: true })
    expect(steerPendingBatch).toHaveBeenCalledExactlyOnceWith([first.id, second.id])
    expect(inbox.nextStep.map(message => message.id)).toEqual([first.id, second.id])
    expect(inbox.nextTurn).toEqual([])
    await ctx.fiber.dispose()
  })

  it('steers queued messages while the current turn is paused', async () => {
    const { ctx, controller, agent, inbox, steerPending, steerPendingBatch } = await commandHarness('continuable')
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)
    Object.assign(agent, { status: 'paused' })

    expect(await controller.updateQueue({
      sessionId: agent.id, itemId: first.id, action: { kind: 'steer' },
    })).toEqual({ accepted: true })
    expect(await controller.steerQueue({
      sessionId: agent.id, itemIds: [second.id],
    })).toEqual({ accepted: true })
    expect(steerPending).toHaveBeenCalledWith(first.id)
    expect(steerPendingBatch).toHaveBeenCalledWith([second.id])
    await ctx.fiber.dispose()
  })

  it('rejects duplicate batch ids before reading queue state', async () => {
    const { ctx, controller, agent, inbox, steerPendingBatch } = await commandHarness('continuable')
    const queued = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    inbox.append('next-turn', queued)
    await expect(controller.steerQueue({
      sessionId: agent.id, itemIds: [queued.id, queued.id],
    })).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(steerPendingBatch).not.toHaveBeenCalled()
    expect(inbox.nextTurn).toEqual([queued])
    await ctx.fiber.dispose()
  })

  it('rejects an empty steering batch', async () => {
    const { ctx, controller, agent, steerPendingBatch } = await commandHarness('continuable')
    await expect(controller.steerQueue({
      sessionId: agent.id, itemIds: [],
    })).rejects.toMatchObject({ code: 'session/queue-item-not-found' })
    expect(steerPendingBatch).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('rejects steering when the Agent is not running', async () => {
    const { ctx, controller, agent, inbox, steerPendingBatch } = await commandHarness('continuable')
    const queued = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    inbox.append('next-turn', queued)
    Object.assign(agent, { status: 'idle' })
    await expect(controller.steerQueue({
      sessionId: agent.id, itemIds: [queued.id],
    })).rejects.toMatchObject({ code: 'session/steer-unavailable' })
    expect(steerPendingBatch).not.toHaveBeenCalled()
    expect(inbox.nextTurn).toEqual([queued])
    await ctx.fiber.dispose()
  })

  it('rejects steering when the Agent is cold', async () => {
    const { ctx, controller, agent, inbox, steerPendingBatch, unregister } = await commandHarness('continuable')
    const queued = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    inbox.append('next-turn', queued)
    await unregister()
    await expect(controller.steerQueue({
      sessionId: agent.id, itemIds: [queued.id],
    })).rejects.toMatchObject({ code: 'session/steer-unavailable' })
    expect(steerPendingBatch).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('rejects a batch containing a message that is no longer queued', async () => {
    const { ctx, controller, agent, inbox, steerPendingBatch } = await commandHarness('continuable')
    inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }))
    await expect(controller.steerQueue({
      sessionId: agent.id, itemIds: [inbox.nextTurn[0]!.id, 'missing' as never],
    })).rejects.toMatchObject({ code: 'session/queue-item-not-found' })
    expect(steerPendingBatch).not.toHaveBeenCalled()
    expect(inbox.nextTurn).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('keeps one-shot, seed-only, missing, and malformed child descriptors behind the ownership fence', async () => {
    for (const mode of ['one-shot', 'seed-only', 'unknown', 'corrupt'] as const) {
      const { ctx, controller, agent, inbox } = await commandHarness(mode)
      const queued = createUserMessage({
        content: [{ type: 'text', text: mode }], source: { kind: 'user' },
      })
      inbox.append('next-turn', queued)
      await expectFailure(Promise.resolve().then(() => controller.updateQueue({
        sessionId: agent.id, itemId: queued.id, action: { kind: 'remove' },
      })), 'session/agent-busy')
      expect(inbox.nextTurn).toEqual([queued])
      await ctx.fiber.dispose()
    }
  })
})

function imageRef(id: string): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(id),
    mediaType: 'image/png',
    bytes: 1,
    width: 1,
    height: 1,
  }
}

function event(type: string, seq: SessionSeq, data: unknown): SessionEvent {
  return { type, seq, time: seq + 1, data } as SessionEvent
}

async function persistedController(
  events: SessionEvent[],
  readImage: (ref: ImageAttachmentRef) => Promise<{ ref: ImageAttachmentRef; data: Uint8Array }>,
): Promise<{ ctx: Context; controller: SessionCommandController; sessionId: SessionId }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const sessionId = SessionId('cold-attachment')
  const meta: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: 1,
    cwd: '/workspace',
    isSeeded: false,
  }
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    list: () => Promise.resolve([meta]),
    inspect: () => Promise.resolve({
      meta,
      inheritedEventCount: SessionLogOffset(0),
      events,
    }),
  }) as never)
  installSessionReadTestServices(ctx)
  ctx.provide('attachments', { readImage } as never)
  const agents = { resolveAgent: vi.fn() } as unknown as ApiSessionAgentController
  return { ctx, controller: new SessionCommandController(ctx, agents, '/workspace'), sessionId }
}

describe('Session attachment authorization', () => {
  it('finds references in direct, message, inserted, nested, and streamed content', async () => {
    const nested = imageRef('nested')
    const message = imageRef('message')
    const inserted = imageRef('inserted')
    const streamed = imageRef('streamed')
    const events: SessionEvent[] = [
      { ...event('fixture/direct', SessionSeq(0), {
        content: [null, [], { type: 'tool-result', content: [{ type: 'text', text: 'none' }] }, {
          type: 'tool-result', content: [{ type: 'image', attachment: nested }],
        }],
      }), ignorable: true as const },
      {
        type: 'assistant/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'image', attachment: message }],
            source: { provider: 'fixture', model: 'fixture' },
          }),
        },
      },
      event('agent/inbox/spliced', SessionSeq(2), {
        target: 'next-turn',
        start: 0,
        inserted: [createUserMessage({
          content: [{ type: 'image', attachment: inserted }],
          source: { kind: 'user' },
        })],
      }),
      event('assistant/attempt', SessionSeq(3), {
        turn: 1,
        step: 1,
        stream: [
          {
            type: 'chunk',
            time: 3,
            chunk: { type: 'block-start', index: 0, blockType: 'text' },
          },
          {
            type: 'chunk',
            time: 3,
            chunk: { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
          },
        ],
      }),
      event('assistant/attempt', SessionSeq(4), {
        turn: 1,
        step: 1,
        stream: [{
          type: 'chunk',
          time: 4,
          chunk: { type: 'block-end', index: 0, block: { type: 'image', attachment: streamed } },
        }],
      }),
    ]
    const readImage = vi.fn((ref: ImageAttachmentRef) => Promise.resolve({ ref, data: Uint8Array.of(1) }))
    const { ctx, controller, sessionId } = await persistedController(events, readImage)

    for (const ref of [nested, message, inserted, streamed]) {
      await expect(controller.attachment({ sessionId, attachmentId: ref.attachmentId }))
        .resolves.toEqual({ attachment: ref, data: 'AQ==' })
    }
    expect(readImage).toHaveBeenCalledTimes(4)
    await ctx.fiber.dispose()
  })

  it('maps missing persistence identities and attachment backend failures', async () => {
    const noPersistence = new Context()
    await noPersistence.plugin(SessionStore)
    installSessionReadTestServices(noPersistence)
    const noPersistenceController = new SessionCommandController(
      noPersistence,
      { resolveAgent: vi.fn() } as unknown as ApiSessionAgentController,
      '/workspace',
    )
    await expectFailure(noPersistenceController.attachment({
      sessionId: SessionId('missing'), attachmentId: AttachmentId('att'),
    }), 'session/not-found')

    const missing = new Context()
    await missing.plugin(SessionStore)
    missing.provide('sessionPersistence', testSessionPersistence(missing, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    }) as never)
    installSessionReadTestServices(missing)
    const missingController = new SessionCommandController(
      missing,
      { resolveAgent: vi.fn() } as unknown as ApiSessionAgentController,
      '/workspace',
    )
    await expectFailure(missingController.attachment({
      sessionId: SessionId('missing'), attachmentId: 'att' as never,
    }), 'session/not-found')

    for (const thrown of [
      new AttachmentError('stored image is unavailable', 'ATTACHMENT_NOT_FOUND'),
      new Error('backend offline'),
    ]) {
      const ref = imageRef(`failure-${thrown.name}`)
      const fixture = await persistedController(
        [event('fixture/content', SessionSeq(0), { content: [{ type: 'image', attachment: ref }] })],
        () => Promise.reject(thrown),
      )
      await expectFailure(fixture.controller.attachment({
        sessionId: fixture.sessionId,
        attachmentId: ref.attachmentId,
      }), thrown instanceof AttachmentError ? 'session/attachment-invalid' : 'gateway/internal')
      await fixture.ctx.fiber.dispose()
    }
  })

  it('maps a cold observation failure to an internal authorization error', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    installSessionReadTestServices(ctx)
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(new Error('storage offline'))
    const controller = new SessionCommandController(
      ctx,
      { resolveAgent: vi.fn() } as unknown as ApiSessionAgentController,
      '/workspace',
    )

    await expectFailure(controller.attachment({
      sessionId: SessionId('unreadable'), attachmentId: AttachmentId('att'),
    }), 'gateway/internal')
    await ctx.fiber.dispose()
  })
})
