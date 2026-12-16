/** Bounded, cancellation-aware reads for foreign Session metadata. */

import { open } from 'node:fs/promises'
import { normalizeSessionTitle, truncateTitleUtf8 } from '@mutantcat/dsh-session-title'
import { parseJsonlRecord } from './json-records.ts'

/** Maximum physical prefix read for one title lookup. */
export const FOREIGN_METADATA_MAX_BYTES = 1024 * 1024

/**
 * Bound untrusted text before terminal-safe title normalization.
 * @param text Raw source title or prompt.
 * @returns A terminal-safe compact title, or no title for empty input.
 */
export function compactTitle(text: string | undefined): { title?: string } {
  if (text === undefined) return {}
  const title = normalizeSessionTitle(truncateTitleUtf8(text, 2048), 180)
  return title === '' ? {} : { title }
}

/**
 * Read at most one bounded prefix, closing the file on every outcome.
 * @param path Source artifact to read.
 * @param signal Cancels the read before or between chunks.
 * @returns At most the configured physical prefix.
 */
export async function readForeignPrefix(path: string, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const handle = await open(path, 'r')
  const chunk = Buffer.alloc(64 * 1024)
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (size < FOREIGN_METADATA_MAX_BYTES) {
      signal.throwIfAborted()
      const remaining = FOREIGN_METADATA_MAX_BYTES - size
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, remaining), null)
      signal.throwIfAborted()
      if (bytesRead === 0) break
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
      size += bytesRead
    }
    return Buffer.concat(chunks, size)
  } finally {
    await handle.close()
  }
}

/**
 * Iterate complete object records in a bounded JSONL prefix.
 * @param bytes Bounded source bytes.
 * @returns Every complete JSON object line in source order.
 */
export function foreignPrefixRecords(bytes: Buffer): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  for (const line of bytes.toString('utf8').split('\n')) {
    if (records.length >= 4096) break
    const record = parseJsonlRecord(line)
    if (record !== undefined) records.push(record)
  }
  return records
}
