/** Read-only Gemini CLI Session import for its project chat JSONL recordings. */

import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { SessionId, SessionLogOffset } from '@mutantcat/dsh-session'
import type { SessionHeader } from '@mutantcat/dsh-session'
import { sessionFormatCatalog } from '@mutantcat/dsh-session-format-catalog'
import { asObject, parseJsonlRecord } from './json-records.ts'
import { compactTitle, foreignPrefixRecords, readForeignPrefix } from './foreign-session-read.ts'
import { importedSessionEvents } from './imported-session-events.ts'
import type { ImportedMessage } from './imported-session-events.ts'
import type { ForeignSessionContent, ForeignSessionFile } from './foreign-format-adapters.ts'

/**
 * Report whether a root contains Gemini project chat recordings.
 * @param root Candidate Gemini runtime directory.
 * @returns Whether at least one project chat recording exists.
 */
export async function isGeminiRoot(root: string): Promise<boolean> {
  try {
    const projects = await readdir(root, { withFileTypes: true })
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const chats = await readdir(join(root, project.name, 'chats')).catch(() => [])
      if (chats.some(name => name.startsWith('session-') && (name.endsWith('.json') || name.endsWith('.jsonl')))) return true
    }
  } catch { /* not a Gemini runtime root */ }
  return false
}

/**
 * Discover Gemini Session files under each project's `chats` directory.
 * @param root Gemini runtime directory.
 * @param signal Cancels directory discovery.
 * @returns Source artifacts eligible for import.
 */
export async function listGeminiSessions(root: string, signal?: AbortSignal): Promise<ForeignSessionFile[]> {
  const files: ForeignSessionFile[] = []
  signal?.throwIfAborted()
  const projects = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const project of projects) {
    signal?.throwIfAborted()
    if (!project.isDirectory()) continue
    const chatsDir = join(root, project.name, 'chats')
    const chats = await readdir(chatsDir, { withFileTypes: true }).catch(() => [])
    for (const chat of chats) {
      signal?.throwIfAborted()
      if (!chat.isFile() || !chat.name.startsWith('session-')
        || (!chat.name.endsWith('.json') && !chat.name.endsWith('.jsonl'))) continue
      files.push({ path: join(chatsDir, chat.name), format: 'gemini' })
    }
  }
  return files
}

/**
 * Convert one Gemini Session file into Alpha's complete Session content.
 * @param file Source Gemini recording.
 * @param signal Cancels reading and replay.
 * @returns A new Alpha Session header and imported message events.
 */
export async function readGeminiSession(file: ForeignSessionFile, signal?: AbortSignal): Promise<ForeignSessionContent> {
  signal?.throwIfAborted()
  const raw = await readFile(file.path, 'utf8')
  const records: Record<string, unknown>[] = []
  if (file.path.endsWith('.json')) {
    const record = parseJsonlRecord(raw)
    if (record !== undefined) records.push(record)
  } else {
    for (const line of raw.split('\n')) {
      signal?.throwIfAborted()
      const record = parseJsonlRecord(line)
      if (record !== undefined) records.push(record)
    }
  }
  const state = replayGeminiRecords(records, signal)
  const id = state.sessionId || basename(file.path).replace(/\.jsonl?$/, '')
  const header: SessionHeader = {
    version: sessionFormatCatalog.currentVersion as SessionHeader['version'],
    id: SessionId(id),
    createdAt: state.createdAt,
    ...(state.cwd === '' ? {} : { cwd: state.cwd }),
    isSeeded: false,
    delegationDepth: 0,
  }
  return {
    header,
    events: importedSessionEvents(state.createdAt, state.messages),
    inheritedEventCount: SessionLogOffset(0),
  }
}

interface GeminiState {
  sessionId: string
  createdAt: number
  cwd: string
  messages: ImportedMessage[]
}

/**
 * Read a compact title from Gemini summary metadata or its first human prompt.
 * @param path Source Gemini recording.
 * @param signal Cancels metadata reads.
 * @returns A readable title when summary or prompt text is available.
 */
export async function readGeminiMetadata(path: string, signal?: AbortSignal): Promise<{ title?: string }> {
  signal?.throwIfAborted()
  const bytes = await readForeignPrefix(path, signal ?? new AbortController().signal)
  const records = path.endsWith('.json')
    ? [parseJsonlRecord(bytes.toString('utf8'))].filter((record): record is Record<string, unknown> => record !== undefined)
    : foreignPrefixRecords(bytes)
  let summary: string | undefined
  for (const record of records) {
    signal?.throwIfAborted()
    const metadata = { ...record, ...asObject(record['$set']) }
    if (typeof metadata['summary'] === 'string') summary = metadata['summary']
  }
  const prompt = replayGeminiRecords(records, signal).messages.find(message => message.role === 'user')?.text
  return compactTitle(summary ?? prompt)
}

/** Replay the append-only Gemini recorder into ordered messages. */
function replayGeminiRecords(records: readonly Record<string, unknown>[], signal?: AbortSignal): GeminiState {
  const state: GeminiState = { sessionId: '', createdAt: Date.now(), cwd: '', messages: [] }
  const messages = new Map<string, Record<string, unknown>>()
  let order = new Set<string>()
  for (const record of records) {
    signal?.throwIfAborted()
    if (typeof record['$rewindTo'] === 'string') {
      const currentOrder = [...order]
      const at = currentOrder.indexOf(record['$rewindTo'])
      if (at < 0) continue
      const removed = currentOrder.slice(at)
      for (const id of removed) messages.delete(id)
      order = new Set(currentOrder.slice(0, at))
      continue
    }
    const patch = asObject(record['$patch'])
    if (Object.keys(patch).length > 0) {
      const updates = Array.isArray(patch['updates']) ? patch['updates'] : [patch]
      for (const update of updates) {
        const item = asObject(update)
        if (typeof item['id'] === 'string') {
          const existing = messages.get(item['id'])
          if (existing === undefined) continue
          if (item['content'] !== undefined) messages.set(item['id'], { ...existing, content: item['content'] })
        }
      }
      const removedIds = Array.isArray(patch['removeIds']) ? patch['removeIds'] : []
      const orderIds = Array.isArray(patch['orderIds']) ? patch['orderIds'] : []
      for (const id of removedIds) if (typeof id === 'string') messages.delete(id)
      if (orderIds.length > 0) {
        const ordered = new Set(orderIds.filter((id): id is string => typeof id === 'string' && messages.has(id)))
        order = new Set([...[...order].filter(id => !ordered.has(id)), ...ordered])
      } else order = new Set([...order].filter(id => messages.has(id)))
      continue
    }
    const metadata = { ...record, ...asObject(record['$set']) }
    if (typeof metadata['sessionId'] === 'string') {
      state.sessionId = metadata['sessionId']
      const start = typeof metadata['startTime'] === 'string' ? Date.parse(metadata['startTime']) : Number.NaN
      if (Number.isFinite(start)) state.createdAt = start
      const directories = metadata['directories']
      if (Array.isArray(directories) && typeof directories[0] === 'string') state.cwd = directories[0]
    }
    const checkpoint = Array.isArray(metadata['messages']) ? metadata['messages'] : []
    if (Array.isArray(asObject(record['$set'])['messages'])) {
      messages.clear()
      order = new Set()
    }
    for (const item of checkpoint) {
      const message = asObject(item)
      if (typeof message['id'] !== 'string') continue
      messages.set(message['id'], message)
      order.add(message['id'])
    }
    if (typeof record['id'] === 'string' && typeof record['type'] === 'string') {
      messages.set(record['id'], record)
      order.add(record['id'])
    }
  }
  for (const id of order) {
    const message = messages.get(id)
    if (message === undefined) continue
    const role = message['type'] === 'user' ? 'user' : message['type'] === 'gemini' ? 'assistant' : undefined
    if (role === undefined) continue
    const text = contentText(message['content'])
    if (role === 'user' && isInjectedUserText(text)) continue
    if (text !== '') state.messages.push({ role, text })
  }
  return state
}

/** Extract only textual Gemini content parts. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((item: unknown) => {
    if (typeof item === 'string') return [item]
    if (item === null || typeof item !== 'object') return []
    const part = asObject(item)
    return typeof part['text'] === 'string' && part['thought'] !== true ? [part['text']] : []
  }).join('\n')
}

/** Exclude Gemini's injected context and command records from imported user messages. */
function isInjectedUserText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === '' || trimmed.startsWith('/') || trimmed.startsWith('?')
    || trimmed.startsWith('<session_context>') || trimmed.startsWith('<hook_context>')
}
