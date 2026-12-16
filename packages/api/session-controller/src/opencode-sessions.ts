/** Read-only OpenCode Session import for its per-user JSON storage. */

import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SessionId, SessionLogOffset } from '@mutantcat/dsh-session'
import type { SessionHeader } from '@mutantcat/dsh-session'
import { sessionFormatCatalog } from '@mutantcat/dsh-session-format-catalog'
import { asObject, parseJsonlRecord } from './json-records.ts'
import { compactTitle, readForeignPrefix } from './foreign-session-read.ts'
import { importedSessionEvents } from './imported-session-events.ts'
import type { ForeignSessionContent, ForeignSessionFile } from './foreign-format-adapters.ts'

interface OpenCodeMessage {
  role: 'user' | 'assistant'
  text: string
  created: number
}

/**
 * OpenCode's default per-user data root, following XDG when set.
 * @returns The configured or default OpenCode data directory.
 */
export function opencodeDataRoot(): string {
  const data = process.env['XDG_DATA_HOME']
  if (data !== undefined && data.trim() !== '') return join(data, 'opencode')
  const home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? ''
  return join(home, '.local', 'share', 'opencode')
}

/**
 * Report whether a root contains an OpenCode Session store.
 * @param root Candidate OpenCode data directory.
 * @returns Whether a current or legacy Session store marker exists.
 */
export async function isOpencodeRoot(root: string): Promise<boolean> {
  for (const name of ['opencode.db', 'opencode-next.db']) {
    try {
      await stat(join(root, name))
      return true
    } catch { /* not the SQLite generation */ }
  }
  for (const marker of [join('session'), join('storage', 'session', 'info')]) {
    try {
      await readdir(join(root, marker))
      return true
    } catch { /* try the other generation */ }
  }
  return false
}

/**
 * Discover Session info files in both OpenCode storage generations.
 * @param root OpenCode data directory.
 * @param signal Cancels directory and database discovery.
 * @returns Source artifacts eligible for import.
 */
export async function listOpencodeSessions(root: string, signal?: AbortSignal): Promise<ForeignSessionFile[]> {
  const files: ForeignSessionFile[] = []
  for (const pattern of ['current', 'legacy'] as const) {
    signal?.throwIfAborted()
    const directory = pattern === 'current' ? join(root, 'session') : join(root, 'storage', 'session', 'info')
    const projects = pattern === 'current'
      ? (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory())
      : [{ name: '' }]
    for (const project of projects) {
      signal?.throwIfAborted()
      const infoDir = pattern === 'current' ? join(directory, project.name) : directory
      const entries = await readdir(infoDir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        signal?.throwIfAborted()
        if (entry.isFile() && entry.name.startsWith('ses_') && entry.name.endsWith('.json')) {
          files.push({ path: join(infoDir, entry.name), format: 'opencode' })
        }
      }
    }
  }
  for (const name of ['opencode.db', 'opencode-next.db']) {
    files.push(...await listSqliteSessions(join(root, name), signal))
  }
  return files
}

/** List Sessions in OpenCode's current SQLite generation, opened read-only. */
async function listSqliteSessions(path: string, signal?: AbortSignal): Promise<ForeignSessionFile[]> {
  signal?.throwIfAborted()
  const { DatabaseSync } = await import('node:sqlite')
  let db: InstanceType<typeof DatabaseSync>
  try {
    db = new DatabaseSync(path, { readOnly: true })
  } catch { return [] }
  try {
    const rows = db.prepare('SELECT id FROM session_v2 ORDER BY time_created, id').all() as { id: string }[]
    return rows.map(row => ({ path, format: 'opencode', sessionId: row.id }))
  } catch { return [] } finally {
    db.close()
  }
}

/** Derive the selected store root from one discovered Session artifact. */
function rootForFile(file: ForeignSessionFile): string {
  if (file.path.endsWith('.db')) return dirname(file.path)
  const parent = dirname(file.path)
  if (parent.endsWith(join('session', 'info'))) return dirname(dirname(dirname(parent)))
  if (dirname(parent).endsWith(join('session'))) return dirname(dirname(parent))
  return opencodeDataRoot()
}

/**
 * Read the Session info and its ordered messages and text parts.
 * @param file Source OpenCode Session artifact.
 * @param signal Cancels message reads.
 * @returns A new Alpha Session header and imported message events.
 */
export async function readOpencodeSession(file: ForeignSessionFile, signal?: AbortSignal): Promise<ForeignSessionContent> {
  signal?.throwIfAborted()
  if (file.sessionId !== undefined) return readSqliteSession(file, signal)
  const root = rootForFile(file)
  const info = parseJsonlRecord((await readForeignPrefix(file.path, signal ?? new AbortController().signal)).toString('utf8'))
  const id = typeof info?.['id'] === 'string' ? info['id'] : ''
  if (id === '') throw new Error(`OpenCode session info at "${file.path}" has no id`)
  const messages = await readMessages(root, id, signal)
  const created = typeof asObject(info?.['time'])['created'] === 'number'
    ? asObject(info?.['time'])['created'] as number : Date.now()
  const directory = typeof info?.['directory'] === 'string' ? info['directory'] : ''
  const header: SessionHeader = {
    version: sessionFormatCatalog.currentVersion as SessionHeader['version'],
    id: SessionId(id),
    createdAt: created,
    ...(directory === '' ? {} : { cwd: directory }),
    isSeeded: false,
    delegationDepth: 0,
  }
  return {
    header,
    events: importedSessionEvents(created, messages.map(({ role, text }) => ({ role, text }))),
    inheritedEventCount: SessionLogOffset(0),
  }
}

/** Convert one row from OpenCode's current SQLite generation. */
async function readSqliteSession(file: ForeignSessionFile, signal?: AbortSignal): Promise<ForeignSessionContent> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file.path, { readOnly: true })
  let reading = false
  try {
    db.exec('BEGIN')
    reading = true
    const session = db.prepare('SELECT id, directory, time_created FROM session_v2 WHERE id = ?')
      .get(file.sessionId ?? '') as { id: string; directory: string; time_created: number } | undefined
    if (session === undefined) throw new Error(`OpenCode session "${file.sessionId ?? ''}" is not present in ${file.path}`)
    const rows = db.prepare(`
      SELECT m.id, m.type, m.data, p.type AS part_type, p.data AS part_data
      FROM session_message m LEFT JOIN session_part p ON p.message_id = m.id
      WHERE m.session_id = ? ORDER BY m.seq, m.id, p.ordinal
    `).all(file.sessionId ?? '') as { id: string; type: string; data: string; part_type: string | null; part_data: string | null }[]
    const messages = new Map<string, { role: 'user' | 'assistant'; parts: string[]; messageText?: string }>()
    for (const row of rows) {
      signal?.throwIfAborted()
      const role = row.type === 'user' ? 'user' : row.type === 'assistant' ? 'assistant' : undefined
      if (role === undefined) continue
      let message = messages.get(row.id)
      if (message === undefined) {
        message = { role, parts: [] }
        messages.set(row.id, message)
        const data = parseJsonlRecord(row.data)
        if (data === undefined) throw new Error(`OpenCode message "${row.id}" contains invalid JSON`)
        if (role === 'user' && typeof data['text'] === 'string') message.messageText = data['text']
      }
      if (row.part_type !== null && message.messageText === undefined
        && (row.part_type === 'text' || row.part_type === 'reasoning')) {
        const part = parseJsonlRecord(row.part_data ?? '') ?? {}
        if (typeof part['text'] === 'string') message.parts.push(part['text'])
      }
    }
    const content = [...messages.values()].map(message => ({
      role: message.role,
      text: message.messageText ?? message.parts.join('\n'),
    }))
      .filter(message => message.text !== '')
    return {
      header: {
        version: sessionFormatCatalog.currentVersion as SessionHeader['version'],
        id: SessionId(session.id), createdAt: session.time_created,
        ...(session.directory === '' ? {} : { cwd: session.directory }),
        isSeeded: false, delegationDepth: 0,
      },
      events: importedSessionEvents(session.time_created, content),
      inheritedEventCount: SessionLogOffset(0),
    }
  } finally {
    try {
      if (reading) db.exec('ROLLBACK')
    } finally {
      db.close()
    }
  }
}

/** Read messages from the current layout, falling back to the older storage tree. */
async function readMessages(root: string, sessionId: string, signal?: AbortSignal): Promise<OpenCodeMessage[]> {
  if (signal?.aborted) signal.throwIfAborted()
  for (const messageDir of [join(root, 'message', sessionId), join(root, 'storage', 'session', 'message', sessionId)]) {
    const entries = await readdir(messageDir, { withFileTypes: true }).catch(() => [])
    const messages: OpenCodeMessage[] = []
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const message = parseJsonlRecord(await readFile(join(messageDir, entry.name), 'utf8'))
      const role = message?.['role']
      if (message === undefined || (role !== 'user' && role !== 'assistant')) continue
      const messageId = typeof message['id'] === 'string' ? message['id'] : ''
      const text = currentMessageText(message, messageId)
        || await readParts(root, sessionId, messageId, signal)
      if (text === '') continue
      const created = typeof asObject(message['time'])['created'] === 'number' ? asObject(message['time'])['created'] as number : 0
      messages.push({ role, text, created })
    }
    if (messages.length > 0) return messages.sort((a, b) => a.created - b.created)
  }
  return []
}

/** Read only the first user message needed for a JSON-layout picker title. */
async function readFirstUserMessage(root: string, sessionId: string, signal?: AbortSignal): Promise<OpenCodeMessage | undefined> {
  for (const messageDir of [join(root, 'message', sessionId), join(root, 'storage', 'session', 'message', sessionId)]) {
    signal?.throwIfAborted()
    const entries = await readdir(messageDir, { withFileTypes: true }).catch(() => [])
    const candidates: Array<{ name: string; created: number }> = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      signal?.throwIfAborted()
      const message = parseJsonlRecord((await readForeignPrefix(join(messageDir, entry.name), signal ?? new AbortController().signal)).toString('utf8'))
      if (message?.['role'] !== 'user') continue
      candidates.push({
        name: entry.name,
        created: typeof asObject(message['time'])['created'] === 'number' ? asObject(message['time'])['created'] as number : 0,
      })
    }
    candidates.sort((left, right) => left.created - right.created || left.name.localeCompare(right.name))
    const first = candidates[0]
    if (first === undefined) continue
    const message = parseJsonlRecord(await readBoundedJson(join(messageDir, first.name), signal))
    const id = typeof message?.['id'] === 'string' ? message['id'] : ''
    const text = currentMessageText(message, id) || await readParts(root, sessionId, id, signal)
    if (text !== '') return { role: 'user', text, created: first.created }
  }
  return undefined
}

/** Read textual parts from either storage generation in filename order. */
async function readParts(root: string, sessionId: string, messageId: string, signal?: AbortSignal): Promise<string> {
  for (const partDir of [
    join(root, 'part', messageId),
    join(root, 'storage', 'session', 'part', sessionId, messageId),
  ]) {
    const entries = await readdir(partDir, { withFileTypes: true }).catch(() => [])
    const parts: string[] = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted()
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const part = parseJsonlRecord(await readFile(join(partDir, entry.name), 'utf8'))
      if (part === undefined || (part['type'] !== 'text' && part['type'] !== 'reasoning')) continue
      if (typeof part['text'] === 'string') parts.push(part['text'])
    }
    if (parts.length > 0) return parts.join('\n')
  }
  return ''
}

/**
 * Metadata for the source-session picker.
 * @param file Source OpenCode Session artifact.
 * @param signal Cancels metadata reads.
 * @returns A readable title when title or first user text is available.
 */
export async function readOpencodeMetadata(file: ForeignSessionFile, signal?: AbortSignal): Promise<{ title?: string }> {
  signal?.throwIfAborted()
  if (file.sessionId !== undefined) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file.path, { readOnly: true })
    try {
      const row = db.prepare('SELECT title FROM session_v2 WHERE id = ?').get(file.sessionId) as { title: unknown } | undefined
      const compact = compactTitle(typeof row?.title === 'string' ? row.title : undefined)
      if (compact.title !== undefined) return compact
    } finally {
      db.close()
    }
    const messages = await readSqliteMessages(file, signal)
    const title = messages.find(message => message.role === 'user')?.text
    return compactTitle(title)
  }
  const info = parseJsonlRecord((await readForeignPrefix(file.path, signal ?? new AbortController().signal)).toString('utf8'))
  const explicit = compactTitle(typeof info?.['title'] === 'string' ? info['title'] : undefined)
  if (explicit.title !== undefined) return explicit
  const id = typeof info?.['id'] === 'string' ? info['id'] : ''
  const first = await readFirstUserMessage(rootForFile(file), id, signal)
  const title = first?.text
  return compactTitle(title)
}

/** Current messages carry their text in the message record itself. */
function currentMessageText(message: Record<string, unknown> | undefined, id: string): string | undefined {
  const text = message?.['text']
  return message?.['id'] === id && typeof text === 'string' && text !== '' ? text : undefined
}

/** Read only user text needed for the SQLite picker title. */
async function readSqliteMessages(file: ForeignSessionFile, signal?: AbortSignal): Promise<OpenCodeMessage[]> {
  signal?.throwIfAborted()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file.path, { readOnly: true })
  let reading = false
  try {
    db.exec('BEGIN')
    reading = true
    const row = db.prepare('SELECT data FROM session_message WHERE session_id = ? AND type = ? ORDER BY seq, id LIMIT 1')
      .get(file.sessionId ?? '', 'user') as { data: string } | undefined
    const data = parseJsonlRecord(row?.data ?? '') ?? {}
    return [{ role: 'user', text: typeof data['text'] === 'string' ? data['text'] : '', created: 0 }]
  } finally {
    try {
      if (reading) db.exec('ROLLBACK')
    } finally {
      db.close()
    }
  }
}

/** Read one bounded JSON artifact used while deriving picker metadata. */
async function readBoundedJson(path: string, signal?: AbortSignal): Promise<string> {
  return (await readForeignPrefix(path, signal ?? new AbortController().signal)).toString('utf8')
}
