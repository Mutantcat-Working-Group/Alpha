/** Read-only import fixtures for Gemini CLI and both OpenCode storage generations. */

import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  detectForeignFormat,
  listForeignSessionFiles,
  readForeignSession,
} from '../src/foreign-format-adapters.ts'
import { readForeignSessionMetadata } from '../src/foreign-session-metadata.ts'
import { compactTitle, FOREIGN_METADATA_MAX_BYTES, readForeignPrefix } from '../src/foreign-session-read.ts'

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** One temporary source root owned by this spec. */
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'alpha-foreign-import-'))
  roots.push(root)
  return root
}

/** One complete Gemini recorder file under a project chats directory. */
async function geminiFile(root: string, records: readonly unknown[], name = 'session-one.jsonl'): Promise<string> {
  const chats = join(root, 'project', 'chats')
  await mkdir(chats, { recursive: true })
  const path = join(chats, name)
  await writeFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n')
  return path
}

/** Message events from one converted Session. */
function messages(content: Awaited<ReturnType<typeof readForeignSession>>) {
  return content.events.filter(event => event.type === 'user/message' || event.type === 'assistant/message')
}

/** One current-layout OpenCode Session with its message and part files. */
async function opencodeFile(root: string, id = 'ses_one'): Promise<string> {
  const project = join(root, 'session', 'project')
  await mkdir(project, { recursive: true })
  const path = join(project, `${id}.json`)
  await writeFile(path, JSON.stringify({ id, title: '', directory: '/work/project', time: { created: 1000 } }))
  const userDir = join(root, 'message', id)
  const userPartDir = join(root, 'part', 'msg_user')
  await mkdir(userDir, { recursive: true })
  await mkdir(userPartDir, { recursive: true })
  await writeFile(join(userDir, 'msg_user.json'), JSON.stringify({ id: 'msg_user', role: 'user', time: { created: 1001 } }))
  await writeFile(join(userPartDir, 'part_text.json'), JSON.stringify({ type: 'text', text: 'Repair the import dialog.' }))
  return path
}

describe('Gemini CLI import', () => {
  it('replays messages, legacy checkpoints, patches, and rewinds', async () => {
    const root = await directory()
    const path = await geminiFile(root, [
      { sessionId: 'gemini-one', projectHash: 'project', startTime: '2026-01-02T03:04:05.000Z', directories: ['/work/gemini'] },
      { id: 'injected', type: 'user', content: '<session_context>hidden</session_context>' },
      { id: 'first', type: 'user', content: [{ text: 'Before checkpoint' }] },
      { id: 'old', type: 'gemini', content: [{ text: 'Old reply' }] },
      { $set: { messages: [
        { id: 'first', type: 'user', content: [{ text: 'After checkpoint' }] },
        { id: 'old', type: 'gemini', content: [{ text: 'Old reply' }] },
      ] } },
      { $patch: { id: 'first', content: [{ text: 'Patched prompt' }] } },
      { id: 'reply', type: 'gemini', content: [{ text: 'Patched answer' }] },
      { $rewindTo: 'reply' },
    ])
    const before = await readFile(path, 'utf8')

    expect(await detectForeignFormat(root)).toBe('gemini')
    const [file] = await listForeignSessionFiles(root, 'gemini')
    expect(file?.path).toBe(path)
    expect(await readForeignSessionMetadata(file!, new AbortController().signal)).toEqual({ title: 'Patched prompt' })
    const content = await readForeignSession(file!)
    expect(content.header).toMatchObject({ id: 'gemini-one', cwd: '/work/gemini' })
    expect(messages(content)).toMatchObject([
      { data: { content: [{ text: 'Patched prompt' }] } },
      { data: { message: { content: [{ text: 'Old reply' }] } } },
    ])
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('reads legacy JSON snapshots and prefers their explicit summary', async () => {
    const root = await directory()
    const path = await geminiFile(root, [{
      sessionId: 'gemini-legacy', projectHash: 'project', startTime: '2026-01-02T03:04:05.000Z',
      summary: 'Legacy Gemini session', messages: [{ id: 'one', type: 'user', content: 'Hello' }],
    }], 'session-legacy.json')

    expect(await detectForeignFormat(root)).toBe('gemini')
    const [file] = await listForeignSessionFiles(root, 'gemini')
    expect(await readForeignSessionMetadata(file!, new AbortController().signal)).toEqual({ title: 'Legacy Gemini session' })
    expect(messages(await readForeignSession(file!))).toHaveLength(1)
    expect(await readFile(path, 'utf8')).toContain('Legacy Gemini session')
  })

  it('ignores a rewind whose target disappeared from the recording', async () => {
    const root = await directory()
    await geminiFile(root, [
      { id: 'first', type: 'user', content: 'Keep this prompt' },
      { id: 'reply', type: 'gemini', content: 'Old reply' },
      { $rewindTo: 'reply' },
      { $rewindTo: 'missing-target' },
    ])
    const [file] = await listForeignSessionFiles(root, 'gemini')
    expect(await readForeignSessionMetadata(file!, new AbortController().signal))
      .toEqual({ title: 'Keep this prompt' })
  })

  it('keeps metadata reads bounded and cancellation-aware', async () => {
    const root = await directory()
    const path = await geminiFile(root, [
      { id: 'one', type: 'user', content: 'Visible prompt' },
      { id: 'padding', type: 'gemini', content: 'x'.repeat(FOREIGN_METADATA_MAX_BYTES) },
    ])
    expect(await readForeignPrefix(path, new AbortController().signal)).toHaveLength(FOREIGN_METADATA_MAX_BYTES)
    const controller = new AbortController()
    controller.abort()
    await expect(readForeignPrefix(path, controller.signal)).rejects.toThrow(/abort/i)
  })
})

describe('OpenCode import', () => {
  it('reads the current JSON layout under an arbitrary selected root', async () => {
    const root = await directory()
    const elsewhere = await directory()
    vi.stubEnv('XDG_DATA_HOME', elsewhere)
    const path = await opencodeFile(root)
    const before = await readFile(path, 'utf8')

    expect(await detectForeignFormat(root)).toBe('opencode')
    const [file] = await listForeignSessionFiles(root, 'opencode')
    expect(file?.path).toBe(path)
    expect(await readForeignSessionMetadata(file!, new AbortController().signal))
      .toEqual({ title: 'Repair the import dialog.' })
    const content = await readForeignSession(file!)
    expect(content.header).toMatchObject({ id: 'ses_one', cwd: '/work/project' })
    expect(messages(content)).toMatchObject([{ data: { content: [{ text: 'Repair the import dialog.' }] } }])
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('reads the legacy per-message layout', async () => {
    const root = await directory()
    const infoDir = join(root, 'storage', 'session', 'info')
    const messageDir = join(root, 'storage', 'session', 'message', 'ses_old')
    const partDir = join(root, 'storage', 'session', 'part', 'ses_old', 'msg_old')
    await mkdir(infoDir, { recursive: true })
    await mkdir(messageDir, { recursive: true })
    await mkdir(partDir, { recursive: true })
    await writeFile(join(infoDir, 'ses_old.json'), JSON.stringify({ id: 'ses_old', time: { created: 1000 } }))
    await writeFile(join(messageDir, 'msg_old.json'), JSON.stringify({ id: 'msg_old', role: 'assistant', time: { created: 1001 } }))
    await writeFile(join(partDir, 'part_old.json'), JSON.stringify({ type: 'text', text: 'Legacy answer' }))

    expect(await detectForeignFormat(root)).toBe('opencode')
    const [file] = await listForeignSessionFiles(root, 'opencode')
    const content = await readForeignSession(file!)
    expect(content.header.id).toBe('ses_old')
    expect(messages(content)).toMatchObject([{ data: { message: { content: [{ text: 'Legacy answer' }] } } }])
  })

  it('reads current SQLite sessions without importing their siblings', async () => {
    const root = await directory()
    const path = join(root, 'opencode.db')
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
    `)
    const session = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)')
    session.run('ses_one', '/work/project', 1000, 'Stored title')
    session.run('ses_two', '/work/other', 2000, '')
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
      .run('msg_one', 'ses_one', 'user', 0, 1001, JSON.stringify({ text: 'First prompt' }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
      .run('msg_two', 'ses_two', 'user', 0, 2001, JSON.stringify({ text: 'Second prompt' }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
      .run('msg_three', 'ses_one', 'assistant', 1, 1002, '{}')
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)')
      .run('msg_three', 0, 'text', JSON.stringify({ text: 'First answer' }))
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)')
      .run('msg_one', 0, 'text', JSON.stringify({ text: 'First prompt' }))
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)')
      .run('msg_one', 1, 'text', JSON.stringify({ text: 'First prompt' }))
    db.close()

    expect(await detectForeignFormat(root)).toBe('opencode')
    const files = await listForeignSessionFiles(root, 'opencode')
    expect(files.map(file => file.sessionId)).toEqual(['ses_one', 'ses_two'])
    const selected = files.find(file => file.sessionId === 'ses_two')!
    expect(await readForeignSessionMetadata(selected, new AbortController().signal)).toEqual({ title: 'Second prompt' })
    const content = await readForeignSession(selected)
    expect(content.header).toMatchObject({ id: 'ses_two', cwd: '/work/other' })
    expect(messages(content)).toHaveLength(1)
    const multiPart = await readForeignSession(files.find(file => file.sessionId === 'ses_one')!)
    expect(messages(multiPart)).toMatchObject([
      { data: { content: [{ text: 'First prompt' }] } },
      { data: { message: { content: [{ text: 'First answer' }] } } },
    ])
  })

  it('refuses a SQLite session whose stored message JSON is invalid', async () => {
    const root = await directory()
    const path = join(root, 'opencode.db')
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
    `)
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('ses_bad', '/work/project', 1000, '')
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
      .run('msg_bad', 'ses_bad', 'user', 0, 1001, '{broken')
    db.close()

    await expect(readForeignSession({ path, format: 'opencode', sessionId: 'ses_bad' }))
      .rejects.toThrow(/invalid JSON/)
  })

  it('reads inline current-layout message text and normalizes source titles', async () => {
    const root = await directory()
    const path = await opencodeFile(root)
    const info: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (typeof info !== 'object' || info === null || Array.isArray(info)) throw new Error('invalid fixture')
    Object.assign(info, { title: '\u001b[31mUnsafe title\u001b[0m' })
    await writeFile(path, JSON.stringify(info))
    const messagePath = join(root, 'message', 'ses_one', 'msg_user.json')
    const message: unknown = JSON.parse(await readFile(messagePath, 'utf8'))
    if (typeof message !== 'object' || message === null || Array.isArray(message)) throw new Error('invalid fixture')
    Object.assign(message, { text: 'Inline current message' })
    await writeFile(messagePath, JSON.stringify(message))

    expect(await readForeignSessionMetadata({ path, format: 'opencode' }, new AbortController().signal))
      .toEqual({ title: 'Unsafe title' })
    expect(messages(await readForeignSession({ path, format: 'opencode' })))
      .toMatchObject([{ data: { content: [{ text: 'Inline current message' }] } }])
  })

  it('does not truncate a complete message part at the metadata preview limit', async () => {
    const root = await directory()
    const path = await opencodeFile(root)
    const text = `${'x'.repeat(FOREIGN_METADATA_MAX_BYTES)} preserved suffix`
    await writeFile(join(root, 'part', 'msg_user', 'part_text.json'), JSON.stringify({ type: 'text', text }))

    const content = await readForeignSession({ path, format: 'opencode' })
    expect(messages(content)).toMatchObject([{ data: { content: [{ text }] } }])
  })
})

describe('metadata title priority', () => {
  it('prefers a Claude summary recorded after the first user prompt', async () => {
    const path = await geminiFile(await directory(), [])
    await writeFile(path, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'First prompt' } }),
      JSON.stringify({ type: 'summary', summary: 'Recorded summary' }),
    ].join('\n'))

    expect(await readForeignSessionMetadata({ path, format: 'claude' }, new AbortController().signal))
      .toEqual({ title: 'Recorded summary' })
  })
})

describe('foreign title normalization', () => {
  it('bounds and sanitizes untrusted titles without splitting surrogate pairs', () => {
    expect(compactTitle(` ${'😀'.repeat(100)} \u001b[31munsafe\u001b[0m `))
      .toEqual({ title: '😀'.repeat(45) })
    expect(compactTitle('\u001b[31m\u0000 ')).toEqual({})
    expect(compactTitle(undefined)).toEqual({})
  })
})
