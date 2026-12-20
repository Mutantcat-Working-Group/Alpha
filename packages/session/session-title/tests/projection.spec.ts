import { describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import { createUserMessage } from '@mutantcat/dsh-llm'
import SessionStore, { SessionId, SessionLogOffset, SessionSeq } from '@mutantcat/dsh-session'
import type { Session, SessionSeq as SessionSeqType } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import SessionTitleService, { SessionTitleProviderId } from '@mutantcat/dsh-session-title'

const CONFIG = { fallbackMaxWords: 8, fallbackMaxBytes: 64, maxTitleBytes: 256 }

async function harness(withTitleService: boolean): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  if (withTitleService) await ctx.plugin(SessionTitleService, CONFIG)
  return { ctx, session: ctx.sessions.create(SessionId('titled')) }
}

function appendTitle(session: Session, title: string): SessionSeqType {
  const messageSeq = session.snapshotEvents().find(event =>
    event.type === 'user/message' && event.data.source.kind === 'user')?.seq
    ?? session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Title source' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
  return session.append('session/title', {
    title, messageSeqs: [messageSeq], source: { kind: 'fallback' },
  }).seq
}

describe('title projection unit', () => {
  it('serves null before the first title event', async () => {
    const { ctx, session } = await harness(true)
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values.title).toBeNull()
    expect(ctx.sessionProjections.checkpoint(session).title).toEqual({ ver: 1, seq: -1, val: null })
  })

  it('serves the latest title last-wins and notifies the change feed with the causing seq', async () => {
    const { ctx, session } = await harness(true)
    const changes: { key: string; value: unknown; seq: SessionSeqType }[] = []
    ctx.sessionProjections.onChanged((_session, key, value, seq) => {
      changes.push({ key, value, seq })
    })
    const firstSeq = appendTitle(session, 'First title')
    const secondSeq = appendTitle(session, 'Second title')
    session.append('turn/start', { turn: 1 })
    expect(changes).toEqual([
      { key: 'title', value: 'First title', seq: firstSeq },
      { key: 'title', value: 'Second title', seq: secondSeq },
    ])
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values.title).toBe('Second title')
    expect(snapshot.asOfSeq).toBe(session.seq - 1)
  })

  it('reads the version-1 string checkpoint format used by existing title caches', async () => {
    const { ctx } = await harness(true)

    expect(ctx.sessionProjections.viewCheckpoint({
      title: { ver: 1, seq: SessionSeq(8), val: 'Cached title' },
    })).toEqual({ title: 'Cached title' })
  })

  it('folds titles already in the log when the service mounts late (lazy cell build)', async () => {
    const { ctx, session } = await harness(false)
    appendTitle(session, 'Pre-mount title')
    await ctx.plugin(SessionTitleService, CONFIG)
    expect(ctx.sessionProjections.snapshot(session).values.title).toBe('Pre-mount title')
  })

  it('has no title key without the title service, and drops it when the service unloads (HMR safety)', async () => {
    const { ctx, session } = await harness(false)
    expect('title' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    const fiber = await ctx.plugin(SessionTitleService, CONFIG)
    appendTitle(session, 'Ephemeral')
    expect(ctx.sessionProjections.snapshot(session).values.title).toBe('Ephemeral')
    await fiber.dispose()
    expect('title' in ctx.sessionProjections.snapshot(session).values).toBe(false)
  })

  it('keeps thousands of title inputs as a bounded aggregate and checkpoints it', async () => {
    const { ctx, session } = await harness(false)
    session.append('turn/start', { turn: 1 })
    for (let index = 0; index < 5_000; index++) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `message ${String(index)}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    await ctx.plugin(SessionTitleService, CONFIG)

    const state = ctx.sessionProjections.stateOf(session, 'titleInput')
    expect(state?.count).toBe(5_000)
    expect(state?.first?.text).toBe('message 0')
    expect(state?.lastSeq).toBe(session.seq - 1)
    expect(ctx.sessionProjections.checkpoint(session).titleInput).toBeDefined()
  })

  it('rejects a version-matching checkpoint with inconsistent title input counters', async () => {
    const { ctx, session } = await harness(true)
    const checkpoint = ctx.sessionProjections.checkpoint(session)
    const row = checkpoint.titleInput
    expect(row).toBeDefined()
    const invalidStates = [
      { first: null, count: 1, lastSeq: null },
      { first: { seq: 1, text: 'first' }, count: 1, lastSeq: null },
      { first: { seq: 1, text: 'first' }, count: 0, lastSeq: 1 },
      { first: { seq: 2, text: 'first' }, count: 1, lastSeq: 1 },
    ]
    for (const state of invalidStates) {
      const malformed = {
        ...checkpoint,
        titleInput: { ...row!, val: state },
      }
      expect(() => ctx.sessionProjections.restore(
        malformed, [], SessionLogOffset(0), session.header, session.inheritedEventCount,
      ))
        .toThrow(/title input state must pair its count with first and last message seqs/)
    }

    expect(() => ctx.sessionProjections.restore({
      ...checkpoint,
      titleInput: {
        ...row!,
        val: { first: { seq: 1, text: 'first' }, count: 1, lastSeq: 1 },
      },
    }, [], SessionLogOffset(0), session.header, session.inheritedEventCount)).not.toThrow()
  })
})

describe('host-only title snapshot projection', () => {
  it('does not read or copy full session history for get() or user-message handling', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Initial prompt' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    ctx.sessionTitle.rename(session, 'Long history title')
    for (let turn = 2; turn <= 2_000; turn++) session.append('turn/start', { turn })
    await new Promise(resolve => setTimeout(resolve, 0))

    const original = session.snapshotEvents.bind(session)
    const copiedLengths: number[] = []
    const spy = vi.spyOn(session, 'snapshotEvents').mockImplementation(() => {
      const events = original()
      copiedLengths.push(events.length)
      return events
    })
    try {
      expect(ctx.sessionTitle.get(session)?.title).toBe('Long history title')
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Later prompt' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(copiedLengths).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps one snapshot reference across unrelated events and replaces it on a title event', async () => {
    const { ctx, session } = await harness(true)
    session.append('turn/start', { turn: 1 })
    expect(ctx.sessionTitle.get(session)).toBeUndefined()
    const message = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Title source' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const firstSeq = session.append('session/title', {
      title: 'First snapshot',
      messageSeqs: [message.seq],
      source: { kind: 'fallback' },
    }).seq
    const first = ctx.sessionTitle.get(session)
    expect(first).toMatchObject({
      title: 'First snapshot',
      messageSeqs: [message.seq],
      source: { kind: 'fallback' },
      eventSeq: firstSeq,
    })
    expect(Object.isFrozen(first)).toBe(true)
    expect(ctx.sessionProjections.snapshot(session).values).not.toHaveProperty('titleSnapshot')

    session.append('turn/start', { turn: 2 })
    expect(ctx.sessionTitle.get(session)).toBe(first)

    const secondSeq = session.append('session/title', {
      title: 'Second snapshot',
      messageSeqs: [message.seq],
      source: {
        kind: 'provider',
        provider: SessionTitleProviderId('title-snapshot-provider'),
        model: { provider: 'aux', model: 'title-model' },
      },
    }).seq
    const second = ctx.sessionTitle.get(session)
    expect(second).not.toBe(first)
    expect(second).toMatchObject({
      title: 'Second snapshot',
      eventSeq: secondSeq,
      source: {
        kind: 'provider',
        provider: SessionTitleProviderId('title-snapshot-provider'),
      },
    })
  })

  it('checkpoints, restores, and validates the host-only snapshot', async () => {
    const { ctx, session } = await harness(true)
    expect(ctx.sessionTitle.get(session)).toBeUndefined()
    expect(ctx.sessionProjections.checkpoint(session).titleSnapshot).toEqual({ ver: 1, seq: -1, val: null })

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Logged title source' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const titleEvent = session.append('session/title', {
      title: 'Log title',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const row = ctx.sessionProjections.checkpoint(session).titleSnapshot
    expect(row?.val).toMatchObject({
      title: 'Log title',
      messageSeqs: [],
      source: { kind: 'user' },
    })

    const events = session.snapshotEvents()
    const checkpoint = ctx.sessionProjections.checkpoint(session)
    const restored = ctx.sessionProjections.restore(
      checkpoint, events.slice(titleEvent.seq), SessionLogOffset(titleEvent.seq), session.header, session.inheritedEventCount,
    )
    expect(restored.checkpoint.titleSnapshot?.val).toEqual(row?.val)

    const cached = ctx.sessionTitle.get(session)!
    expect(ctx.sessionProjections.restore(
      checkpoint, events, SessionLogOffset(0), session.header, session.inheritedEventCount,
    ).checkpoint.titleSnapshot?.val).toEqual(cached)

    expect(() => ctx.sessionProjections.restore({
      ...checkpoint,
      titleSnapshot: { ver: 1, seq: titleEvent.seq, val: { ...cached, title: '' } },
    }, events, SessionLogOffset(0), session.header, session.inheritedEventCount)).toThrow()
  })
})
