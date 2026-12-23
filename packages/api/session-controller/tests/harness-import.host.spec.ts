/**
 * Explicit foreign-Agent chat-history import: discovery, single-Session copy,
 * idempotence, older-generation migration, and per-Session refusal isolation.
 * The source root is produced by the real backend or foreign-writer fixture and
 * is never written by the import.
 */

import { Context } from '@mutantcat/cordis'
import { DatabaseSync } from 'node:sqlite'
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, type SessionHeader } from '@mutantcat/dsh-session'
import { createSessionFormatCatalogWithChildren } from '@mutantcat/dsh-session-format-catalog'
import JsonlSessionPersistence, { type JsonlCompression } from '@mutantcat/dsh-session-persistence-jsonl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  HarnessSessionImport,
  configuredHarnessSessionsRoot,
  defaultHarnessSessionsRoot,
} from '../src/import-harness-sessions.ts'
import type { SessionImportHarnessRequest } from '../src/types.ts'
import { createSessionTestRemote } from './test-remote.ts'

const CWD = '/work/project'

/** One raw current-format event row, before the catalog stamps its envelope. */
interface RawRow {
  readonly type: string
  readonly surfaceOp?: unknown
  readonly data: unknown
}

/** A minimal complete turn the current format accepts. */
const TURN: readonly RawRow[] = [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'step/start', data: { turn: 1, step: 1 } },
  { type: 'user/message', surfaceOp: 'append', data: {
    id: 'ask', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Import me.' }],
  } },
  { type: 'request/header', data: { header: { config: { provider: 'mock', model: 'mock' } }, reason: 'initial' } },
  { type: 'step/end', data: { turn: 1, step: 1 } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
]

const NEXT_TURN: readonly RawRow[] = [
  { type: 'turn/start', data: { turn: 2 } },
  { type: 'step/start', data: { turn: 2, step: 1 } },
  { type: 'step/end', data: { turn: 2, step: 1 } },
  { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
]

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  try {
    for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  } finally {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  }
})

/** One temporary root this spec owns and removes. */
async function directory(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** Mount the production JSONL backend on one root. */
async function mount(root: string, compression: JsonlCompression = 'zstd'): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return ctx
}

/**
 * The production backend with one hook at Session creation, so a spec can
 * cancel an import exactly at its per-Session commit point.
 */
class CancellingCreatePersistence extends JsonlSessionPersistence {
  /** Fired inside `create`, before the adopted Session is materialized. */
  beforeCreate: (() => void) | undefined

  override async create(
    header: SessionHeader,
    options?: Parameters<JsonlSessionPersistence['create']>[1],
  ): ReturnType<JsonlSessionPersistence['create']> {
    this.beforeCreate?.()
    return super.create(header, options)
  }
}

/** Decode raw rows into stored current-format events through the format catalog. */
function currentEvents(id: string, rows: readonly RawRow[]): SessionEvent[] {
  const restore = createSessionFormatCatalogWithChildren([]).createRestore(
    { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1000, isSeeded: false, delegationDepth: 0 },
    { recovery: 'strict', validation: 'current' },
  )
  rows.forEach((row, seq) => { restore.decodeRow({ ...row, seq, time: 1001 + seq }) })
  return restore.finish().events as unknown as SessionEvent[]
}

/** Reissue validated events at the continuation sequence of an existing log. */
function continuedEvents(events: readonly SessionEvent[], start: number): SessionEvent[] {
  return events.map((event, index) => ({
    ...event,
    seq: (start + index) as SessionEvent['seq'],
  }))
}

/** Header the production backend writes for a top-level Session. */
function headerOf(id: string, cwd: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt: 1000, cwd,
    isSeeded: false, delegationDepth: 0,
  }
}

/** Publish one current-format Session into a root through the production writer. */
async function seed(root: string, id: string, cwd: string): Promise<void> {
  const ctx = await mount(root)
  const handle = await ctx.sessionPersistence.create(headerOf(id, cwd), {})
  try {
    await handle.append(currentEvents(id, TURN))
    await handle.flush()
  } finally {
    await handle.close()
  }
}

/** The one Session directory of a Session this spec just seeded. */
async function sessionDirectory(root: string, id: string): Promise<string> {
  const found: string[] = []
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectPath = join(root, project.name)
    for (const session of await readdir(projectPath, { withFileTypes: true })) {
      if (session.isDirectory() && session.name === id) found.push(join(projectPath, session.name))
    }
  }
  expect(found).toHaveLength(1)
  return found[0]!
}

/** Replace a seeded Session with a hand-written generation of the same identity. */
async function replaceGeneration(
  root: string,
  id: string,
  filename: string,
  header: Record<string, unknown>,
  rows: readonly unknown[],
): Promise<string> {
  const directoryPath = await sessionDirectory(root, id)
  for (const entry of await readdir(directoryPath)) {
    if (entry.startsWith('session.v')) await rm(join(directoryPath, entry), { force: true })
  }
  const path = join(directoryPath, filename)
  await writeFile(path, [JSON.stringify(header), ...rows.map(row => JSON.stringify(row))].join('\n') + '\n')
  return path
}

/** Content digest of every file under one root, keyed by relative path. */
async function fingerprint(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {}
  async function walk(directoryPath: string): Promise<void> {
    const entries = (await readdir(directoryPath, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(directoryPath, entry.name)
      if (entry.isDirectory()) await walk(path)
      else snapshot[path.slice(root.length + 1)] = createHash('sha256').update(await readFile(path)).digest('hex')
    }
  }
  await walk(root)
  return snapshot
}

/** Read one Session back through a mounted backend, or undefined when absent. */
async function readStored(ctx: Context, id: string) {
  if (await ctx.sessionPersistence.stat(SessionId(id)) === undefined) return undefined
  const handle = await ctx.sessionPersistence.open(SessionId(id), 'read')
  try {
    const restored = await handle.read()
    return { header: handle.header, events: restored.events }
  } finally {
    await handle.close()
  }
}

/** Write a ZCode-shaped SQLite store with two distinct Sessions. */
function writeZcodeStore(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
  `)
  const insertSession = db.prepare('INSERT INTO session (id, title, directory, time_created, time_updated, time_deleted) VALUES (?, ?, ?, ?, ?, ?)')
  const insertMessage = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)')
  const insertPart = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const [index, id] of ['zcode-first', 'zcode-second'].entries()) {
    const messageId = `message-${id}`
    insertSession.run(id, id, CWD, 1000 + index, 1000 + index, null)
    insertMessage.run(messageId, id, 1001 + index, 1001 + index, JSON.stringify({ role: 'user' }), 0)
    insertPart.run(`part-${id}`, messageId, id, 1001 + index, 1001 + index, JSON.stringify({ type: 'text', text: id }), 0)
  }
  db.close()
}

/** One source root plus the operation that imports it into a fresh target root. */
async function bench(): Promise<{
  source: string
  target: Context
  targetRoot: string
  operation: HarnessSessionImport
}> {
  const source = await directory('dsh-explore-import-source-')
  const targetRoot = await directory('dsh-explore-import-target-')
  const target = await mount(targetRoot)
  return { source, target, targetRoot, operation: new HarnessSessionImport(target, source) }
}

/** Enumerate one root and select an exact Session for a single import. */
async function selection(
  operation: HarnessSessionImport,
  sessionId?: string,
): Promise<SessionImportHarnessRequest> {
  const signal = new AbortController().signal
  const listed = await operation.list({ sourceRoot: operation.sourceRoot }, signal)
  const session = sessionId === undefined
    ? listed.sessions[0]
    : listed.sessions.find(candidate => candidate.sourceSessionId === sessionId)
  expect(session).toBeDefined()
  return {
    sourceRoot: listed.sourceRoot,
    sourcePath: session!.sourcePath,
    ...session!.sourceSessionId === undefined ? {} : { sourceSessionId: session!.sourceSessionId },
  }
}

describe('Harness import gateway', () => {
  it('reports the configured source root and installed sources, and imports an explicit root on request', async () => {
    const targetRoot = await directory('dsh-explore-import-gateway-')
    const target = await mount(targetRoot)
    const remote = createSessionTestRemote(target, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: CWD,
    })

    const configured = await remote.harnessSessionsRoot()
    expect(configured.ok).toBe(true)
    if (!configured.ok) throw new Error('expected a configured source root')
    expect(configured.value.sourceRoot).toBe(configuredHarnessSessionsRoot())

    // Which Agents the picker offers depends on the Host machine, so only each
    // entry's shape is checked here; the catalog itself is pinned by
    // agent-session-sources.host.spec.ts.
    const installed = await remote.harnessSessionSources()
    expect(installed.ok).toBe(true)
    if (!installed.ok) throw new Error('expected an installed-source list')
    expect(installed.value.sources.every(source => source.sourceRoot.length > 0)).toBe(true)

    const missing = join(targetRoot, 'absent-source')
    const listed = await remote.harnessSessionList({ sourceRoot: missing })
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('expected a successful Session list')
    expect(listed.value).toEqual({ sourceRoot: missing, sessions: [] })

    const imported = await remote.importHarnessSessions({
      sourceRoot: missing,
      sourcePath: join(missing, 'selected'),
    })
    expect(imported.ok).toBe(false)
    if (imported.ok) throw new Error('expected an invalid-selection failure')
    expect(imported.error.code).toBe('gateway/bad-request')
  })
})

describe('HarnessSessionImport', () => {
  it('imports only the selected Session, copies its events, and leaves the source untouched', async () => {
    const b = await bench()
    await seed(b.source, 'first', CWD)
    await seed(b.source, 'second', '/work/other')
    const before = await fingerprint(b.source)
    const request = await selection(b.operation, 'first')

    const value = await b.operation.run(request, new AbortController().signal)

    expect(value.sourceRoot).toBe(b.source)
    expect(value.results).toMatchObject([{ sessionId: 'first', status: 'imported' }])
    expect(value.results).toHaveLength(1)
    const stored = await readStored(b.target, 'first')
    expect(stored?.header.version).toBe(SESSION_FORMAT_VERSION)
    expect(stored?.header.cwd).toBe(CWD)
    expect(stored?.events.map(event => event.type)).toEqual(TURN.map(row => row.type))
    expect(await readStored(b.target, 'second')).toBeUndefined()
    expect(await fingerprint(b.source)).toEqual(before)
  })

  it('imports only the selected Codex rollout from a foreign store', async () => {
    const b = await bench()
    const sessions = join(b.source, 'sessions', '2026', '01', '01')
    await mkdir(sessions, { recursive: true })
    const firstPath = join(sessions, 'rollout-first.jsonl')
    const secondPath = join(sessions, 'rollout-second.jsonl')
    for (const [path, id] of [[firstPath, 'codex-first'], [secondPath, 'codex-second']] as const) {
      await writeFile(path, [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-01-02T03:04:05.000Z', payload: { session_id: id, cwd: CWD } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: id } }),
      ].join('\n') + '\n')
    }
    const before = await fingerprint(b.source)
    const signal = new AbortController().signal
    const listed = await b.operation.list({ sourceRoot: b.source }, signal)

    expect(listed.sessions.map(session => session.sourcePath).sort()).toEqual([firstPath, secondPath].sort())
    expect(listed.sessions.find(session => session.sourcePath === secondPath)?.title).toBe('codex-second')
    const value = await b.operation.run({
      sourceRoot: listed.sourceRoot,
      sourcePath: secondPath,
    }, signal)

    expect(value.results).toMatchObject([{ sourcePath: secondPath, sessionId: 'codex-second', status: 'imported' }])
    expect(await readStored(b.target, 'codex-first')).toBeUndefined()
    expect(await readStored(b.target, 'codex-second')).toBeDefined()
    expect(await fingerprint(b.source)).toEqual(before)
  })

  it('imports only the selected row from a shared ZCode SQLite store', async () => {
    const b = await bench()
    const dbPath = join(b.source, 'cli', 'db', 'db.sqlite')
    await mkdir(join(b.source, 'cli', 'db'), { recursive: true })
    writeZcodeStore(dbPath)
    const before = await fingerprint(b.source)
    const signal = new AbortController().signal
    const listed = await b.operation.list({ sourceRoot: b.source }, signal)

    expect(listed.sessions).toEqual([
      { sourcePath: dbPath, sourceSessionId: 'zcode-first', title: 'zcode-first' },
      { sourcePath: dbPath, sourceSessionId: 'zcode-second', title: 'zcode-second' },
    ])
    const value = await b.operation.run({
      sourceRoot: listed.sourceRoot,
      sourcePath: dbPath,
      sourceSessionId: 'zcode-second',
    }, signal)

    expect(value.results).toMatchObject([{ sourcePath: dbPath, sessionId: 'zcode-second', status: 'imported' }])
    expect(await readStored(b.target, 'zcode-first')).toBeUndefined()
    expect(await readStored(b.target, 'zcode-second')).toBeDefined()
    expect(await fingerprint(b.source)).toEqual(before)
  })

  it('reports a second run as already present and writes nothing new', async () => {
    const b = await bench()
    await seed(b.source, 'repeat', CWD)
    const request = await selection(b.operation, 'repeat')

    const first = await b.operation.run(request, new AbortController().signal)
    const sourceAfter = await fingerprint(b.source)
    const targetAfter = await fingerprint(b.targetRoot)
    const second = await b.operation.run(request, new AbortController().signal)

    expect(first.results).toMatchObject([{ sessionId: 'repeat', status: 'imported' }])
    expect(second.results).toMatchObject([{ sessionId: 'repeat', status: 'already-present' }])
    expect(await fingerprint(b.source)).toEqual(sourceAfter)
    expect(await fingerprint(b.targetRoot)).toEqual(targetAfter)
    expect(await readStored(b.target, 'repeat')).toBeDefined()
  })

  it('reports a create race as already present and a hostile rejection as a refusal', async () => {
    const b = await bench()
    await seed(b.source, 'raced', CWD)
    await seed(b.source, 'hostile', CWD)
    const racedRequest = await selection(b.operation, 'raced')
    const hostileRequest = await selection(b.operation, 'hostile')
    const persistence = b.target.sessionPersistence
    const create = persistence.create.bind(persistence)
    persistence.create = (async (header, options) => {
      if (header.id === SessionId('raced')) {
        throw Object.assign(new Error('already there'), { name: 'SessionAlreadyExistsError' })
      }
      if (header.id === SessionId('hostile')) throw 'gateway offline'
      return create(header, options)
    })

    const raced = await b.operation.run(racedRequest, new AbortController().signal)
    const hostile = await b.operation.run(hostileRequest, new AbortController().signal)

    expect(raced.results).toMatchObject([{ sessionId: 'raced', status: 'already-present' }])
    expect(hostile.results).toMatchObject([{ sessionId: 'hostile', status: 'refused', reason: 'gateway offline' }])
  })

  it('resumes a partial import and refuses to overwrite conflicting history', async () => {
    const b = await bench()
    await seed(b.source, 'partial', CWD)
    await seed(b.source, 'conflict', CWD)
    const partialRequest = await selection(b.operation, 'partial')
    const conflictRequest = await selection(b.operation, 'conflict')
    const source = await readStored(await mount(b.source), 'partial')
    expect(source).toBeDefined()
    const partialHandle = await b.target.sessionPersistence.create(headerOf('partial', CWD))
    try {
      await partialHandle.append(source!.events.slice(0, 2))
      await partialHandle.flush()
    }
    finally {
      await partialHandle.close()
    }
    expect((await readStored(b.target, 'partial'))?.events).toHaveLength(2)
    const conflicting = currentEvents('conflict', TURN)
    const conflictHandle = await b.target.sessionPersistence.create(headerOf('conflict', CWD))
    try {
      const original = conflicting[2]!
      const changed = {
        ...original,
        seq: 0 as SessionEvent['seq'],
      }
      await conflictHandle.append([changed])
      await conflictHandle.flush()
    }
    finally {
      await conflictHandle.close()
    }

    const resumed = await b.operation.run(partialRequest, new AbortController().signal)
    const refused = await b.operation.run(conflictRequest, new AbortController().signal)

    expect(resumed.results).toMatchObject([{ sessionId: 'partial', status: 'imported' }])
    expect((await readStored(b.target, 'partial'))?.events).toEqual(source!.events)
    expect(refused.results).toMatchObject([{ sessionId: 'conflict', status: 'refused' }])
    expect((await readStored(b.target, 'conflict'))?.events).toHaveLength(1)
  })

  it('refuses longer history, mismatched metadata, and a log changed before resume', async () => {
    const b = await bench()
    await seed(b.source, 'longer', CWD)
    await seed(b.source, 'metadata', CWD)
    await seed(b.source, 'racing', CWD)
    const source = await readStored(await mount(b.source), 'longer')
    const longerRequest = await selection(b.operation, 'longer')
    const longerHandle = await b.target.sessionPersistence.create(headerOf('longer', CWD))
    try {
      await longerHandle.append([
        ...source!.events,
        ...continuedEvents(currentEvents('longer', [...TURN, ...NEXT_TURN]).slice(TURN.length), source!.events.length),
      ])
      await longerHandle.flush()
    }
    finally {
      await longerHandle.close()
    }
    const metadataRequest = await selection(b.operation, 'metadata')
    const metadataHandle = await b.target.sessionPersistence.create(headerOf('metadata', '/different'))
    try {
      await metadataHandle.append((await readStored(await mount(b.source), 'metadata'))!.events)
      await metadataHandle.flush()
    }
    finally {
      await metadataHandle.close()
    }
    const racingRequest = await selection(b.operation, 'racing')
    const racingHandle = await b.target.sessionPersistence.create(headerOf('racing', CWD))
    try {
      await racingHandle.append((await readStored(await mount(b.source), 'racing'))!.events.slice(0, 2))
      await racingHandle.flush()
    }
    finally {
      await racingHandle.close()
    }
    const originalOpen = b.target.sessionPersistence.open.bind(b.target.sessionPersistence)
    let changed = false
    const open = vi.spyOn(b.target.sessionPersistence, 'open').mockImplementation(async (id, mode, options) => {
      const handle = await originalOpen(id, mode, options)
      if (mode !== 'write') return handle
      const read = handle.read.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation(async (...args) => {
        const result = await read(...args)
        if (!changed) {
          changed = true
          return {
            ...result,
            events: result.events.map((event, index) => index === 0 ? { ...event, time: event.time + 1 } : event),
          }
        }
        return result
      })
      return handle
    })

    const longer = await b.operation.run(longerRequest, new AbortController().signal)
    const metadata = await b.operation.run(metadataRequest, new AbortController().signal)
    const racing = await b.operation.run(racingRequest, new AbortController().signal)

    expect(longer.results).toMatchObject([{ sessionId: 'longer', status: 'refused', reason: /longer event log/ }])
    expect(metadata.results).toMatchObject([{ sessionId: 'metadata', status: 'refused', reason: /different metadata/ }])
    expect(racing.results).toMatchObject([{ sessionId: 'racing', status: 'refused', reason: /changed while/ }])
    expect((await readStored(b.target, 'racing'))?.events).toHaveLength(2)
    open.mockRestore()
  })

  it('publishes an older generation as a current-format successor without rewriting the source', async () => {
    const b = await bench()
    await seed(b.source, 'historical', CWD)
    const historical = await replaceGeneration(b.source, 'historical', 'session.v3.jsonl', {
      type: 'session', version: 3, id: 'historical', createdAt: 1000, cwd: CWD,
      isSeeded: false, delegationDepth: 0,
    }, [])
    const before = await fingerprint(b.source)
    const request = await selection(b.operation, 'historical')

    const value = await b.operation.run(request, new AbortController().signal)

    expect(value.results).toMatchObject([{ sessionId: 'historical', status: 'imported' }])
    const stored = await readStored(b.target, 'historical')
    expect(stored?.header.version).toBe(SESSION_FORMAT_VERSION)
    expect(stored?.events).toEqual([])
    expect(await fingerprint(b.source)).toEqual(before)
    expect(await readdir(await sessionDirectory(b.source, 'historical'))).toContain('session.v3.jsonl')
    expect(await readFile(historical, 'utf8')).toContain('"version":3')
  })

  it('refuses only the selected corrupt Session and leaves its siblings unimported', async () => {
    const b = await bench()
    await seed(b.source, 'good', CWD)
    await seed(b.source, 'broken', CWD)
    const goodRequest = await selection(b.operation, 'good')
    await replaceGeneration(b.source, 'broken', 'session.v4.jsonl', {
      type: 'session', version: SESSION_FORMAT_VERSION, id: 'broken', createdAt: 1000, cwd: CWD,
      isSeeded: false, delegationDepth: 0,
    }, [{ type: 'harness/unknown-row', seq: 0, time: 1, data: {} }])
    const brokenRequest = await selection(b.operation, 'broken')
    const before = await fingerprint(b.source)

    const good = await b.operation.run(goodRequest, new AbortController().signal)
    const broken = await b.operation.run(brokenRequest, new AbortController().signal)

    expect(good.results).toMatchObject([{ sessionId: 'good', status: 'imported' }])
    expect(broken.results).toMatchObject([{ sessionId: 'broken', status: 'refused' }])
    expect(broken.results[0]?.reason).toMatch(/unknown-row/)
    expect(await readStored(b.target, 'good')).toBeDefined()
    expect(await readStored(b.target, 'broken')).toBeUndefined()
    expect(await fingerprint(b.source)).toEqual(before)
  })

  it('lists a Session whose header cannot be read and refuses only that selection', async () => {
    const b = await bench()
    await seed(b.source, 'healthy', CWD)
    await mkdir(join(b.source, '--work-broken--', 'unreadable'), { recursive: true })
    await writeFile(join(b.source, '--work-broken--', 'unreadable', 'session.v4.jsonl'), '{not json\n')
    const signal = new AbortController().signal
    const listed = await b.operation.list({ sourceRoot: b.source }, signal)
    const unreadable = listed.sessions.find(session => session.sourceSessionId === undefined)

    expect(listed.sessions).toHaveLength(2)
    expect(unreadable).toBeDefined()
    const value = await b.operation.run({
      sourceRoot: listed.sourceRoot,
      sourcePath: unreadable!.sourcePath,
    }, signal)

    expect(value.results).toMatchObject([{ sourcePath: unreadable!.sourcePath, status: 'refused' }])
    expect(await readStored(b.target, 'healthy')).toBeUndefined()
  })

  it('lists no Sessions for an absent root and rejects a stale selection', async () => {
    const b = await bench()
    const missing = new HarnessSessionImport(b.target, join(b.source, 'missing'))
    const signal = new AbortController().signal

    await expect(missing.list({ sourceRoot: missing.sourceRoot }, signal))
      .resolves.toEqual({ sourceRoot: missing.sourceRoot, sessions: [] })
    await expect(missing.run({
      sourceRoot: missing.sourceRoot,
      sourcePath: join(missing.sourceRoot, 'selected'),
    }, signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('resolves an override against the configured default and never defaults internally', async () => {
    const configured = configuredHarnessSessionsRoot('/configured/sessions')
    const operation = new HarnessSessionImport(new Context(), configured)

    expect(defaultHarnessSessionsRoot()).toBe(join(homedir(), '.dsh', 'sessions'))
    expect(operation.sourceRoot).toBe(configured)
    expect(operation.resolve({})).toBe(configured)
    expect(operation.resolve({ sourceRoot: '   ' })).toBe(configured)
    expect(operation.resolve({ sourceRoot: '/elsewhere/sessions' })).toBe(resolve('/elsewhere/sessions'))
    expect(operation.resolve({ sourceRoot: '~' })).not.toBe('~')
    expect(operation.resolve({ sourceRoot: 'relative/sessions' })).toBe(join(process.cwd(), 'relative/sessions'))
    expect(configuredHarnessSessionsRoot('')).toBe(defaultHarnessSessionsRoot())
    expect(configuredHarnessSessionsRoot('~/dsh-sessions')).toBe(join(homedir(), 'dsh-sessions'))
  })

  it('completes an adopted Session that the caller cancels at its commit point', async () => {
    const source = await directory('dsh-explore-import-source-')
    const targetRoot = await directory('dsh-explore-import-target-')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(CancellingCreatePersistence, { root: targetRoot, compression: 'zstd' })
    const persistence = ctx.sessionPersistence as CancellingCreatePersistence
    await seed(source, 'atomic', CWD)
    const controller = new AbortController()
    persistence.beforeCreate = () => { controller.abort() }
    const operation = new HarnessSessionImport(ctx, source)
    const request = await selection(operation, 'atomic')

    const value = await operation.run(request, controller.signal)

    // One adopted Session is one commit: the abort lands before the write, so
    // the copy is whole instead of a torn log that a later run would report as
    // already present.
    expect(value.results).toMatchObject([{ sessionId: 'atomic', status: 'imported' }])
    const stored = await readStored(ctx, 'atomic')
    expect(stored?.events.map(event => event.type)).toEqual(TURN.map(row => row.type))
  })

  it('refuses to run without a mounted persistence backend', async () => {
    const source = await directory('dsh-explore-import-source-')
    await seed(source, 'orphan', CWD)
    const operation = new HarnessSessionImport(new Context(), source)
    const request = await selection(operation, 'orphan')

    await expect(operation.run(request, new AbortController().signal))
      .rejects.toThrow(/needs a mounted session-persistence backend/)
  })
})
