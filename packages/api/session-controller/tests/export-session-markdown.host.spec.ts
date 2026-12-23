import { Context } from '@mutantcat/cordis'
import { createMessage, createUserMessage } from '@mutantcat/dsh-llm'
import { Session, SessionId, type SessionEvent, type SessionHeader } from '@mutantcat/dsh-session'
import { describe, expect, it } from 'vitest'
import { exportSessionMarkdown } from '../src/export-session-markdown.ts'
import { testSessionPersistence } from './test-remote.ts'

/** Mount one immutable Session export fixture. */
async function mountSession(
  ctx: Context,
  session: Session,
  events = session.snapshotEvents(),
  header: SessionHeader = session.header,
): Promise<void> {
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    list: () => Promise.resolve([header]),
    inspect: () => Promise.resolve({ meta: header, events }),
  }) as never)
}

describe('Session Markdown export', () => {
  it('includes user and assistant messages in transcript order', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('markdown-export'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Please inspect the parser.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'The parser handles both event layouts.' }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture-model' },
      }),
    }, { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    await mountSession(ctx, session, events)

    const markdown = await exportSessionMarkdown(ctx, session.id, new AbortController().signal)

    expect(markdown).toContain('- Messages: 2')
    expect(markdown).toContain('## User\n\nPlease inspect the parser.')
    expect(markdown).toContain('## Assistant\n\nThe parser handles both event layouts.')
    expect(markdown.indexOf('## User')).toBeLessThan(markdown.indexOf('## Assistant'))
    await ctx.fiber.dispose()
  })

  it('omits replaced messages and context injected by other producers', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('markdown-export-origins'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Original question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Injected instructions' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'First answer' }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture-model' },
      }),
    }, { surfaceOp: 'append' })
    const replaced = session.snapshotEvents()[0]!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Replacement checkpoint' }],
      source: { kind: 'runtime-context' },
    }), { surfaceOp: { op: 'replace', startSeq: replaced.seq, endSeq: replaced.seq }, sourceEventSeqs: [replaced.seq] })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Latest question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const events = session.snapshotEvents()
    await mountSession(ctx, session, events)

    const markdown = await exportSessionMarkdown(ctx, session.id, new AbortController().signal)

    expect(markdown).toContain('- Messages: 3')
    expect(markdown).toContain('## User\n\nOriginal question')
    expect(markdown).toContain('## Assistant\n\nFirst answer')
    expect(markdown).toContain('## User\n\nLatest question')
    expect(markdown).not.toContain('Injected instructions')
    expect(markdown).not.toContain('Replacement checkpoint')
    expect(markdown.indexOf('## Assistant')).toBeLessThan(markdown.lastIndexOf('## User'))
    await ctx.fiber.dispose()
  })

  it('reports missing persistence and an unknown Session', async () => {
    const ctx = new Context()
    await expect(exportSessionMarkdown(ctx, SessionId('missing'), new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/internal', message: 'no session-persistence backend is mounted' })
    await mountSession(ctx, Session.create(SessionId('other')))
    await expect(exportSessionMarkdown(ctx, SessionId('missing'), new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/not-found', message: 'session missing not found' })
    await ctx.fiber.dispose()
  })

  it('exports an empty Session with a working directory', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('empty-export'))
    await mountSession(ctx, session, [], { ...session.header, cwd: '/work/export' })

    const markdown = await exportSessionMarkdown(ctx, session.id, new AbortController().signal)

    expect(markdown).toContain('# Session empty-export')
    expect(markdown).toContain('- Messages: 0')
    expect(markdown).toContain('- Working directory: /work/export')
    expect(markdown).not.toContain('## User')
    await ctx.fiber.dispose()
  })

  it('exports an empty Session without a working directory', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('header-only-export'))
    await mountSession(ctx, session)

    const markdown = await exportSessionMarkdown(ctx, session.id, new AbortController().signal)

    expect(markdown).toContain('- Messages: 0')
    expect(markdown).not.toContain('Working directory')
    await ctx.fiber.dispose()
  })

  it('keeps multiple text blocks and omits empty or non-text content', async () => {
    const ctx = new Context()
    const session = Session.create(SessionId('content-export'))
    const user = {
      ...createUserMessage({
        content: [{ type: 'text', text: 'First paragraph' }],
        source: { kind: 'user' },
      }),
      content: [
        { type: 'text', text: 'First paragraph' },
        { type: 'text', text: 'Second paragraph' },
        null,
        'opaque',
        { type: 'image' },
        { type: 'text', text: 42 },
      ],
    }
    const legacy = {
      ...user,
      content: 'Legacy text',
    }
    const empty = createUserMessage({ content: [{ type: 'text', text: '' }], source: { kind: 'user' } })
    const opaque = {
      ...empty,
      content: null,
    }
    const other = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } as SessionEvent
    const events = [
      other,
      { type: 'user/message', data: user, surfaceOp: 'append' },
      { type: 'user/message', data: legacy, surfaceOp: 'append' },
      { type: 'user/message', data: empty, surfaceOp: 'append' },
      { type: 'user/message', data: opaque, surfaceOp: 'append' },
    ] as unknown as SessionEvent[]
    await mountSession(ctx, session, events)

    const markdown = await exportSessionMarkdown(ctx, session.id, new AbortController().signal)

    expect(markdown).toContain('- Messages: 2')
    expect(markdown).toContain('## User\n\nFirst paragraph\n\nSecond paragraph')
    expect(markdown).toContain('## User\n\nLegacy text')
    await ctx.fiber.dispose()
  })
})
