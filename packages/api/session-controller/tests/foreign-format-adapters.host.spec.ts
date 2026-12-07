/**
 * Foreign session import for the two JSONL writers Alpha reads: Codex rollout
 * files and Claude Code project logs. Both carry one JSON object per line, so
 * these specs cover what each writer's records contribute to the converted
 * header and events, and what a writer leaves out.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@mutantcat/cordis'
import InvariantRegistry from '@mutantcat/dsh-invariants'
import SessionStore, { type SessionHeader } from '@mutantcat/dsh-session'
import * as SessionInvariant from '@mutantcat/dsh-session/invariant'
import { sessionFormatCatalog } from '@mutantcat/dsh-session-format-catalog'
import type { ForeignSessionContent } from '../src/foreign-format-adapters.ts'
import { readForeignSession } from '../src/foreign-format-adapters.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Write `lines` as one foreign JSONL session file and return its path. */
async function jsonlFile(
  format: 'codex' | 'claude',
  lines: readonly string[],
  name = 'session.jsonl',
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `foreign-${format}-`))
  roots.push(root)
  const path = join(root, name)
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
  return path
}

/** The message events of one imported Session, without lifecycle markers. */
function messagesOf(content: ForeignSessionContent): Record<string, unknown>[] {
  return content.events.filter(event => event.type === 'user/message' || event.type === 'assistant/message')
}

/** Assert the shared complete execution envelope around a non-empty import. */
function expectCompleteExecution(content: ForeignSessionContent, createdAt: number): void {
  expect(content.events.map(event => event.type)).toEqual([
    'turn/start',
    'step/start',
    ...messagesOf(content).map(event => event['type']),
    'step/end',
    'turn/end',
  ])
  expect(content.events.map(event => event.seq)).toEqual(content.events.map((_, index) => index))
  expect(content.events.map(event => event.time)).toEqual(content.events.map((_, index) => createdAt + index))
  expect(content.events[0]).toMatchObject({ data: { turn: 1 } })
  expect(content.events[1]).toMatchObject({ data: { turn: 1, step: 1 } })
  expect(content.events.at(-2)).toMatchObject({ data: { turn: 1, step: 1 } })
  expect(content.events.at(-1)).toMatchObject({
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  for (const event of [content.events[0], content.events[1], content.events.at(-2), content.events.at(-1)]) {
    expect(event).not.toHaveProperty('surfaceOp')
  }
}

/** The version an imported session header is expected to carry. */
function currentVersion(): SessionHeader['version'] {
  return sessionFormatCatalog.currentVersion as SessionHeader['version']
}

describe('codex session import', () => {
  it('converts session metadata and both message roles from a rollout file', async () => {
    const path = await jsonlFile('codex', [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-01-02T03:04:05.000Z',
        payload: { session_id: 'sess-codex', cwd: '/work/project' },
      }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'fix the build' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'text', text: 'reading logs' }] } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'system', content: 'ignored' } }),
      'not json',
    ])

    const content = await readForeignSession({ path, format: 'codex' })
    expect(content.header).toEqual({
      version: currentVersion(),
      id: 'sess-codex',
      createdAt: Date.parse('2026-01-02T03:04:05.000Z'),
      cwd: '/work/project',
      isSeeded: false,
      delegationDepth: 0,
    })
    expect(content.inheritedEventCount).toBe(0)
    const createdAt = Date.parse('2026-01-02T03:04:05.000Z')
    expectCompleteExecution(content, createdAt)
    expect(messagesOf(content)).toEqual([
      { type: 'user/message', seq: 2, time: createdAt + 2, surfaceOp: 'append', data: { id: 'imported-2', role: 'user', content: [{ type: 'text', text: 'fix the build' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 3, time: createdAt + 3, surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'imported-3', role: 'assistant', content: [{ type: 'text', text: 'reading logs' }], source: { kind: 'model', provider: 'import', model: 'foreign' } } } },
    ])
  })

  it('restores imported events through the core Session invariant companion', async () => {
    const path = await jsonlFile('codex', [
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'hello' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: 'answer' } }),
    ])
    const content = await readForeignSession({ path, format: 'codex' })
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(InvariantRegistry)
      await ctx.plugin(SessionInvariant)
      expect(() => ctx.sessions.create(content.header.id, {
        seed: content.events,
        meta: content.header,
      })).not.toThrow()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back to the rollout UUID, then to the file name, when no record carries an id', async () => {
    const uuid = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
    const lines = [JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'hello' } })]

    const fromUuid = await readForeignSession({
      path: await jsonlFile('codex', lines, `rollout-2026-01-02T03-04-05-${uuid}.jsonl`),
      format: 'codex',
    })
    expect(fromUuid.header.id).toBe(uuid)

    const fromName = await readForeignSession({
      path: await jsonlFile('codex', lines, 'rollout-no-uuid.jsonl'),
      format: 'codex',
    })
    expect(fromName.header.id).toBe('rollout-no-uuid')
  })

  it('ignores metadata the writer typed as something other than a string', async () => {
    const path = await jsonlFile('codex', [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 42, id: 'from-id', cwd: 7 } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'hello' } }),
    ])

    const content = await readForeignSession({ path, format: 'codex' })
    expect(content.header.id).toBe('from-id')
    expect(content.header.cwd).toBeUndefined()
  })

  it('stops converting a session once the signal aborts part-way through', async () => {
    const path = await jsonlFile('codex', [
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'first' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'second' } }),
    ])
    // Tolerates the entry check and the first record, then aborts.
    let checks = 0
    const signal = {
      throwIfAborted: () => {
        if (checks++ >= 2) throw new Error('aborted')
      },
    } as unknown as AbortSignal

    await expect(readForeignSession({ path, format: 'codex' }, signal)).rejects.toThrow('aborted')
  })
})

describe('claude session import', () => {
  it('converts both roles and takes the header from the first record that carries one', async () => {
    const path = await jsonlFile('claude', [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude',
        timestamp: '2026-02-03T04:05:06.000Z',
        cwd: '/work/other',
        message: { role: 'user', content: 'first' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'later-id',
        cwd: '/work/changed',
        message: { role: 'assistant', content: [{ type: 'text', text: 'second' }, { type: 'tool_use', name: 'Bash' }] },
      }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: '' } }),
    ])

    const content = await readForeignSession({ path, format: 'claude' })
    expect(content.header).toEqual({
      version: currentVersion(),
      id: 'sess-claude',
      createdAt: Date.parse('2026-02-03T04:05:06.000Z'),
      cwd: '/work/other',
      isSeeded: false,
      delegationDepth: 0,
    })
    const createdAt = Date.parse('2026-02-03T04:05:06.000Z')
    expectCompleteExecution(content, createdAt)
    expect(messagesOf(content)).toEqual([
      { type: 'user/message', seq: 2, time: createdAt + 2, surfaceOp: 'append', data: { id: 'imported-2', role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 3, time: createdAt + 3, surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'imported-3', role: 'assistant', content: [{ type: 'text', text: 'second' }], source: { kind: 'model', provider: 'import', model: 'foreign' } } } },
    ])
  })

  it('falls back to the file name and skips records without a message', async () => {
    const path = await jsonlFile('claude', [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
      JSON.stringify({ type: 'assistant' }),
      JSON.stringify({ type: 'summary', message: { role: 'user', content: 'ignored' } }),
    ], 'claude-session.jsonl')

    const content = await readForeignSession({ path, format: 'claude' })
    expect(content.header.id).toBe('claude-session')
    expect(content.header.cwd).toBeUndefined()
    expect(messagesOf(content)).toHaveLength(1)
    expectCompleteExecution(content, content.header.createdAt)
  })
})
