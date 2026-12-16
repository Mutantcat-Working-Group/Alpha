/** Local display metadata read from foreign Session stores without model access. */

import { asObject, parseJsonlRecord } from './json-records.ts'
import { compactTitle, foreignPrefixRecords, readForeignPrefix } from './foreign-session-read.ts'
import type { ForeignSessionFile } from './foreign-format-adapters.ts'
import { readOpencodeMetadata } from './opencode-sessions.ts'
import { readGeminiMetadata } from './gemini-sessions.ts'

/** Compact, single-line title derived from an explicit title or first prompt. */
function displayTitle(text: string | undefined): string | undefined {
  return compactTitle(text).title
}

/** Explicit text from a foreign content list, excluding tool and image parts. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((item: unknown) => contentPartText(item)).join(' ')
}

/** One textual content block from a foreign message. */
function contentPartText(item: unknown): string[] {
  if (typeof item === 'string') return [item]
  if (item === null || typeof item !== 'object') return []
  const part = asObject(item)
  if ((part['type'] === 'text' || part['type'] === 'input_text' || part['type'] === 'content')
    && typeof part['text'] === 'string') return [part['text']]
  if ((part['type'] === 'content' || part['type'] === 'thought')
    && typeof part['content'] === 'string') return [part['content']]
  return []
}

/** Parse a foreign JSONL file, tolerating a torn final record. */
async function readJsonlRecords(path: string, signal: AbortSignal): Promise<Record<string, unknown>[]> {
  return foreignPrefixRecords(await readForeignPrefix(path, signal))
}

/** Codex title from the first real human prompt, excluding injected context. */
async function codexMetadata(path: string, signal: AbortSignal): Promise<{ title?: string }> {
  const records = await readJsonlRecords(path, signal)
  for (const record of records) {
    signal.throwIfAborted()
    if (record['type'] !== 'response_item') continue
    const payload = asObject(record['payload'])
    if (payload['role'] !== 'user') continue
    const sources = asObject(payload['content_item_metadata'])['pro' + 'venance']
    const kind = Array.isArray(sources) ? asObject(sources[0])['kind'] : undefined
    if (kind === 'agents_md.instructions' || kind === 'environments.environment_context') continue
    const title = displayTitle(contentText(payload['content']))
    if (title !== undefined) return { title }
  }
  return {}
}

/** Claude title from a summary record or the first user message. */
async function claudeMetadata(path: string, signal: AbortSignal): Promise<{ title?: string }> {
  const records = await readJsonlRecords(path, signal)
  let explicitTitle: string | undefined
  let prompt: string | undefined
  for (const record of records) {
    signal.throwIfAborted()
    if (record['type'] === 'summary') {
      explicitTitle = displayTitle(typeof record['summary'] === 'string' ? record['summary'] : undefined)
    }
    if (record['type'] !== 'user') continue
    const title = displayTitle(contentText(asObject(record['message'])['content']))
    prompt ??= title
  }
  const title = explicitTitle ?? prompt
  return title === undefined ? {} : { title }
}

/** Metadata for a ZCode SQLite row or legacy snapshot. */
async function zcodeMetadata(file: ForeignSessionFile, signal: AbortSignal): Promise<{ title?: string }> {
  if (file.sessionId !== undefined) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file.path, { readOnly: true })
    try {
      const row = db.prepare('SELECT title FROM session WHERE id = ?').get(file.sessionId) as { title: unknown } | undefined
      const title = displayTitle(typeof row?.title === 'string' ? row.title : undefined)
      return title === undefined ? {} : { title }
    } finally {
      db.close()
    }
  }
  const content = parseJsonlRecord((await readForeignPrefix(file.path, signal)).toString('utf8'))
  const meta = asObject(content?.['meta'])
  const title = displayTitle(typeof meta['title'] === 'string' ? meta['title'] : undefined)
  if (title !== undefined) return { title }
  const messages = Array.isArray(content?.['messages']) ? content['messages'] as unknown[] : []
  for (const item of messages) {
    signal.throwIfAborted()
    const message = asObject(item)
    if (message['role'] !== 'user') continue
    const first = displayTitle(contentText(message['parts']) || contentText(message['content']))
    if (first !== undefined) return { title: first }
  }
  return {}
}

/**
 * Best-effort metadata for one enumerated file, never changing its identity.
 * @param file Enumerated source Session artifact.
 * @param signal Cancels file reads.
 * @returns A readable title when the source format provides one.
 */
export async function readForeignSessionMetadata(
  file: ForeignSessionFile,
  signal: AbortSignal,
): Promise<{ title?: string }> {
  signal.throwIfAborted()
  try {
    if (file.format === 'codex') return await codexMetadata(file.path, signal)
    if (file.format === 'claude') return await claudeMetadata(file.path, signal)
    if (file.format === 'gemini') return await readGeminiMetadata(file.path, signal)
    if (file.format === 'opencode') return await readOpencodeMetadata(file, signal)
    if (file.format === 'zcode') return await zcodeMetadata(file, signal)
    return {}
  } catch {
    // Unreadable or unsupported metadata leaves the source identity unchanged.
    signal.throwIfAborted()
    return {}
  }
}
