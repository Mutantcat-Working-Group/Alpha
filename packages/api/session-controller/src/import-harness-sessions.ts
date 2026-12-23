/**
 * Explicit, single-Session import of foreign Agent chat history into Alpha's
 * own Session store.
 *
 * The operation is read-only over its source root, idempotent, and isolated
 * per Session: enumeration lists the available Sessions, then one explicit
 * selection restores that Session through the build-static format catalog (so
 * an older generation is migrated, never rewritten), validates the restored
 * log against the storage contract, and only then copies it into Alpha's store
 * through the mounted persistence backend. Nothing here watches, polls, or
 * synchronizes; one user-triggered call imports exactly one selection.
 * @module @mutantcat/dsh-api-session-controller/import-harness-sessions
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@mutantcat/cordis'
import { expandHomePath } from '@mutantcat/dsh-home-paths'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@mutantcat/dsh-session'
import type { SessionPersistence } from '@mutantcat/dsh-session-persistence'
import {
  readForeignSessionDisplayMetadata,
  listForeignSessionGenerations,
  readForeignSessionContent,
  readForeignSessionHeader,
  type ForeignSessionGeneration,
  type ForeignSessionHeader,
} from '@mutantcat/dsh-session-persistence-jsonl/foreign'
import {
  detectForeignFormat,
  listForeignSessionFiles,
  readForeignSession,
  type ForeignFormat,
} from './foreign-format-adapters.ts'
import { listAgentSessionSources } from './agent-session-sources.ts'
import { readForeignSessionMetadata } from './foreign-session-metadata.ts'
import { RemoteError } from '@mutantcat/dsh-typert-protocol'
import type {
  SessionImportHarnessRequest,
  SessionImportHarnessSession,
  SessionImportHarnessResult,
  SessionImportHarnessSessionsRequest,
  SessionImportHarnessSessionsValue,
  SessionImportHarnessValue,
  SessionImportHarnessSourcesValue,
} from './types.ts'

/** Official DeepSeek Harness home directory name; Alpha's own home is `.alpha`. */
const HARNESS_HOME_DIR_NAME = '.dsh'

/**
 * Default source sessions root: the official DeepSeek Harness home's
 * `sessions` directory. Adoption-varying choice, so the plugin exposes it as a
 * validated `Config` field rather than a fixed constant.
 * @returns the absolute default foreign sessions root.
 */
export function defaultHarnessSessionsRoot(): string {
  return join(homedir(), HARNESS_HOME_DIR_NAME, 'sessions')
}

/**
 * Normalize the deployment-configured source root: expand a supported tilde
 * prefix and resolve it against the working directory. A blank value uses
 * {@link defaultHarnessSessionsRoot}, so a blank config never resolves to the
 * working directory.
 * @param configured - configured `harnessSessionsRoot`, if any.
 * @returns the absolute configured source root.
 */
export function configuredHarnessSessionsRoot(configured?: string): string {
  const selected = configured?.trim()
  return resolve(expandHomePath(
    selected === undefined || selected === '' ? defaultHarnessSessionsRoot() : selected,
  ))
}

/** One scan outcome: the Sessions whose headers were read, plus their refusals. */
interface HarnessScan {
  readonly headers: readonly ForeignSessionHeader[]
  readonly results: readonly SessionImportHarnessResult[]
}

/**
 * Owns the official-Harness chat-history import against Alpha's Session store.
 *
 * Steps, in order: **enumerate** the foreign root's selectable Sessions;
 * **scan** the selected Session's generation and restore its header;
 * **validate** the restored log with the storage contract; **migrate** an older
 * generation through the format catalog; and **copy** the validated
 * current-format log into Alpha's store through `ctx.sessionPersistence`, which
 * owns Alpha's own root and physical encoding.
 */
export class HarnessSessionImport {
  /**
   * @param ctx - Host context carrying the persistence backend Alpha stores through.
   * @param configuredSourceRoot - deployment-configured default foreign sessions root.
   */
  constructor(
    private readonly ctx: Context,
    private readonly configuredSourceRoot: string,
  ) {}

  /** Configured default foreign sessions root, without any per-request override. */
  get sourceRoot(): string {
    return this.configuredSourceRoot
  }

  /**
   * Resolve the root one request addresses, applying the configured default
   * explicitly. The operation never defaults internally, and a blank override
   * is treated as an omission rather than as the current directory.
   * @param request - import request whose optional root overrides the configuration.
   * @returns the absolute, tilde-expanded source sessions root.
   */
  resolve(request: Pick<SessionImportHarnessRequest, 'sourceRoot'>): string {
    const requested = request.sourceRoot?.trim()
    if (requested === undefined || requested === '') return this.configuredSourceRoot
    return resolve(expandHomePath(requested))
  }

  /**
   * List the Agent session stores installed on this machine, so a picker offers
   * only what exists. Discovery reads directory presence only; no Session is
   * opened.
   * @returns one entry per installed Agent, with Alpha's own store first.
   */
  listSources(): Promise<SessionImportHarnessSourcesValue> {
    return listAgentSessionSources(this.configuredSourceRoot)
  }

  /**
   * Enumerate the Sessions available under one resolved source root.
   * @param request - source root returned by installed-source discovery.
   * @param signal - caller cancellation for directory and header reads.
   * @returns the effective source root and its selectable Sessions.
   */
  async list(
    request: SessionImportHarnessSessionsRequest,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessSessionsValue> {
    const sourceRoot = this.resolve(request)
    const format = await detectForeignFormat(sourceRoot)
    const sessions: SessionImportHarnessSession[] = format === 'dsh'
      ? await this.listDshSessions(sourceRoot, signal)
      : await this.listForeignSessions(sourceRoot, format, signal)
    return { sourceRoot, sessions }
  }

  /** Enumerate foreign files while keeping title reads to eight concurrent files. */
  private async listForeignSessions(
    sourceRoot: string,
    format: ForeignFormat,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessSession[]> {
    const files = await listForeignSessionFiles(sourceRoot, format, signal)
    const sessions: SessionImportHarnessSession[] = []
    for (let start = 0; start < files.length; start += 8) {
      signal.throwIfAborted()
      const batch = await Promise.all(files.slice(start, start + 8).map(async file => ({
        sourcePath: file.path,
        ...file.sessionId === undefined ? {} : { sourceSessionId: file.sessionId },
        ...await readForeignSessionMetadata(file, signal),
      })))
      sessions.push(...batch)
    }
    return sessions
  }

  /**
   * Import only the selected Session under the resolved source root.
   * @param request - source root and exact Session selection returned by {@link list}.
   * @param signal - caller cancellation for reads, migration, and publication.
   * @returns the effective source root and zero or one result for the selection.
   * @throws {RemoteError} when the deployment mounts no persistence backend.
   */
  async run(
    request: SessionImportHarnessRequest,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessValue> {
    const sourceRoot = this.resolve(request)
    if (request.sourcePath.trim() === '') {
      throw new RemoteError(
        'gateway/bad-request',
        'session.importHarnessSessions requires a selected source path',
        {},
      )
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'the Harness chat-history import needs a mounted session-persistence backend to store what it adopts',
        {},
      )
    }
    const format = await detectForeignFormat(sourceRoot)
    if (format === 'dsh') {
      return this.runDshImport(sourceRoot, request, persistence, signal)
    }
    return this.runForeignImport(sourceRoot, request, format, persistence, signal)
  }

  /** Import one selected Session from a DSH-format root. */
  private async runDshImport(
    sourceRoot: string,
    request: SessionImportHarnessRequest,
    persistence: SessionPersistence,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessValue> {
    const scan = await this.scan(sourceRoot, signal)
    const selected = scan.headers.find(header => header.generation.path === request.sourcePath)
    if (selected === undefined) {
      const refusal = scan.results.find(result => result.sourcePath === request.sourcePath)
      if (refusal !== undefined) return { sourceRoot, results: [refusal] }
      throw selectedSessionNotFound(sourceRoot, request)
    }
    if (request.sourceSessionId !== undefined && request.sourceSessionId !== String(selected.header.id)) {
      throw selectedSessionNotFound(sourceRoot, request)
    }
    const result = await this.adopt(persistence, selected, scan.headers, signal)
    return { sourceRoot, results: [result] }
  }

  /** Import one selected Session from a non-DSH foreign format. */
  private async runForeignImport(
    sourceRoot: string,
    request: SessionImportHarnessRequest,
    format: ForeignFormat,
    persistence: SessionPersistence,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessValue> {
    const files = await listForeignSessionFiles(sourceRoot, format, signal)
    const file = files.find(candidate =>
      candidate.path === request.sourcePath && candidate.sessionId === request.sourceSessionId)
    if (file === undefined) throw selectedSessionNotFound(sourceRoot, request)
    signal.throwIfAborted()
    try {
      const content = await readForeignSession(file, signal)
      await validateStoredLog(content.header, content.events, {
        root: sourceRoot,
        path: file.path,
        version: content.header.version,
        compression: 'none',
      })
      const existing = await this.completeExisting(
        persistence,
        content.header,
        content.events,
        content.inheritedEventCount,
        signal,
      )
      if (existing !== 'absent') {
        return {
          sourceRoot,
          results: [{
            sourcePath: file.path,
            sessionId: content.header.id,
            status: existing === 'resumed' ? 'imported' : 'already-present',
          }],
        }
      }
      await this.publish(persistence, content.header, content.events, content.inheritedEventCount, signal)
      return { sourceRoot, results: [{ sourcePath: file.path, sessionId: content.header.id, status: 'imported' }] }
    } catch (error: unknown) {
      if (isAlreadyPresent(error)) {
        return { sourceRoot, results: [{ sourcePath: file.path, status: 'already-present' }] }
      }
      signal.throwIfAborted()
      return {
        sourceRoot,
        results: [refused({ root: sourceRoot, path: file.path, version: 0, compression: 'none' }, error)],
      }
    }
  }

  /** List DSH Session selections, retaining unreadable generations as selectable refusals. */
  private async listDshSessions(
    sourceRoot: string,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessSession[]> {
    const generations = await listForeignSessionGenerations(sourceRoot, signal)
    const sessions: SessionImportHarnessSession[] = []
    for (const generation of generations) {
      signal.throwIfAborted()
      try {
        const restored = await readForeignSessionHeader(generation, signal)
        const metadata = await readForeignSessionDisplayMetadata(generation.path, signal).catch(() => ({}))
        sessions.push({
          sourcePath: generation.path,
          sourceSessionId: String(restored.header.id),
          ...metadata,
        })
      } catch {
        signal.throwIfAborted()
        sessions.push({ sourcePath: generation.path })
      }
    }
    return sessions
  }

  /**
   * Discover the authoritative generation of every Session under one foreign
   * root and restore each header through the format catalog. A Session whose
   * header cannot be restored is refused on its own; its siblings still scan.
   * @param sourceRoot - foreign sessions root, never written.
   * @param signal - caller cancellation for directory and header reads.
   * @returns restorable headers plus one refusal per unreadable generation.
   */
  private async scan(sourceRoot: string, signal: AbortSignal): Promise<HarnessScan> {
    const generations = await listForeignSessionGenerations(sourceRoot, signal)
    const headers: ForeignSessionHeader[] = []
    const results: SessionImportHarnessResult[] = []
    for (const generation of generations) {
      signal.throwIfAborted()
      try {
        headers.push(await readForeignSessionHeader(generation, signal))
      } catch (error: unknown) {
        results.push(refused(generation, error))
      }
    }
    return { headers, results }
  }

  /**
   * Migrate, validate, and copy one scanned Session into Alpha's store.
   *
   * Migration runs through the build-static catalog chain, so an older source
   * generation is published in the installed current format without touching
   * the source. Validation runs the storage contract before any write, so a
   * corrupt source never reaches Alpha's data. A complete Session already in
   * Alpha is left untouched. An identical prefix left by an interrupted copy
   * is completed, while conflicting existing data is never overwritten.
   * @param persistence - Alpha's mounted persistence backend.
   * @param header - scanned Session header, already restored to the current format.
   * @param corpus - every scanned header, supplying child evidence to a V3 migration.
   * @param signal - caller cancellation for reads and publication.
   * @returns this Session's outcome; a failure is reported, never thrown.
   */
  private async adopt(
    persistence: SessionPersistence,
    header: ForeignSessionHeader,
    corpus: readonly ForeignSessionHeader[],
    signal: AbortSignal,
  ): Promise<SessionImportHarnessResult> {
    const generation = header.generation
    try {
      const content = await readForeignSessionContent(header, corpus, signal)
      const events = [...content.events]
      await validateStoredLog(content.header, events, generation)
      const existing = await this.completeExisting(persistence, content.header, events, content.inheritedEventCount, signal)
      if (existing !== 'absent') {
        return {
          sourcePath: generation.path,
          sessionId: header.header.id,
          status: existing === 'resumed' ? 'imported' : 'already-present',
        }
      }
      await this.publish(persistence, content.header, events, content.inheritedEventCount, signal)
      return { sourcePath: generation.path, sessionId: content.header.id, status: 'imported' }
    } catch (error: unknown) {
      if (isAlreadyPresent(error)) {
        return { sourcePath: generation.path, sessionId: header.header.id, status: 'already-present' }
      }
      signal.throwIfAborted()
      return refused(generation, error, header.header.id)
    }
  }

  /**
   * Complete an interrupted copy only when its stored events are an exact
   * prefix of the validated source. Conflicting and longer logs are refused.
   * @param persistence - Alpha's mounted persistence backend.
   * @param header - validated source header.
   * @param events - complete validated source events.
   * @param inheritedEventCount - exact source fork-prefix length.
   * @param signal - caller cancellation for reads and publication.
   * @returns whether the Session was absent, already complete, or resumed.
   */
  private async completeExisting(
    persistence: SessionPersistence,
    header: SessionHeader,
    events: readonly SessionEvent[],
    inheritedEventCount: SessionLogOffset,
    signal: AbortSignal,
  ): Promise<'absent' | 'complete' | 'resumed'> {
    if (await persistence.stat(header.id, { signal }) === undefined) return 'absent'
    const reader = await persistence.open(header.id, 'read', { signal })
    let existing: readonly SessionEvent[]
    try {
      existing = (await reader.read(0, undefined, { signal })).events
    }
    finally {
      await reader.close()
    }
    if (!isDeepStrictEqual(existing.slice(0, Math.min(existing.length, events.length)), events.slice(0, existing.length))) {
      throw new Error(`session ${header.id} already exists with different events`)
    }
    if (existing.length === events.length) {
      if (reader.inheritedEventCount !== inheritedEventCount || !isDeepStrictEqual(reader.header, header)) {
        throw new Error(`session ${header.id} already exists with different metadata`)
      }
      return 'complete'
    }
    if (existing.length > events.length) {
      throw new Error(`session ${header.id} already exists with a longer event log`)
    }
    const writer = await persistence.open(header.id, 'write', { signal })
    try {
      const current = (await writer.read(0, undefined, { signal })).events
      if (!isDeepStrictEqual(current, existing)) {
        throw new Error(`session ${header.id} changed while the import was being resumed`)
      }
      if (writer.inheritedEventCount !== inheritedEventCount
        || !isDeepStrictEqual(writer.header, header)) {
        throw new Error(`session ${header.id} already exists with different metadata`)
      }
      await writer.append(events.slice(existing.length))
      await writer.flush()
    }
    finally {
      await writer.close()
    }
    return 'resumed'
  }

  /**
   * Copy one validated current-format log into Alpha's store through the
   * mounted backend, which owns the store's root and physical encoding.
   * @param persistence - Alpha's mounted persistence backend.
   * @param header - validated current-format Session header.
   * @param events - validated contiguous current-format events.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @param signal - caller cancellation, observed only before the write starts.
   */
  private async publish(
    persistence: SessionPersistence,
    header: SessionHeader,
    events: SessionEvent[],
    inheritedEventCount: SessionLogOffset,
    signal: AbortSignal,
  ): Promise<void> {
    // One adopted Session is one commit: cancellation is refused here rather
    // than inside the create/append/flush sequence, because a write torn by a
    // caller abort would leave a partial log under the source id, and the next
    // run reports that id as already present instead of finishing the copy.
    signal.throwIfAborted()
    const handle = await persistence.create(header, { inheritedEventCount })
    try {
      await handle.append(events)
      await handle.flush()
    } finally {
      await handle.close()
    }
  }
}

/** Whether a failed create means another writer published the same Session first. */
function isAlreadyPresent(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'SessionAlreadyExistsError'
}

/**
 * Check one restored log against the storage contract before anything is
 * written. The contract package is optional in compositions that mount no
 * persistence backend, so it loads here, after a mounted backend is known.
 * @param header - restored current-format header.
 * @param events - restored contiguous events.
 * @param generation - source generation named in a refusal.
 */
async function validateStoredLog(
  header: SessionHeader,
  events: readonly SessionEvent[],
  generation: ForeignSessionGeneration,
): Promise<void> {
  const { assertContiguous, assertVersion, validateStoredEvents } = await import('@mutantcat/dsh-session-persistence')
  const where = { kind: 'jsonl', path: generation.path } as const
  const stored = [...events]
  assertVersion(header, where)
  validateStoredEvents(header, stored, where)
  assertContiguous(header.id, stored, 0)
}

/** Build one refusal result without exposing a hostile non-Error rejection. */
function refused(
  generation: ForeignSessionGeneration,
  error: unknown,
  sessionId?: SessionId,
): SessionImportHarnessResult {
  const reason = error instanceof Error ? error.message : String(error)
  return {
    sourcePath: generation.path,
    ...sessionId === undefined ? {} : { sessionId },
    status: 'refused',
    reason,
  }
}

/**
 * Reject an import selection that no longer matches one enumerated Session.
 * @param sourceRoot - resolved source root the caller selected.
 * @param request - exact source selection the caller supplied.
 * @returns the stable invalid-selection Remote failure.
 */
function selectedSessionNotFound(
  sourceRoot: string,
  request: SessionImportHarnessRequest,
): RemoteError {
  const nativeId = request.sourceSessionId === undefined ? '' : ` (${request.sourceSessionId})`
  return new RemoteError(
    'gateway/bad-request',
    `the selected Session is not available under "${sourceRoot}": ${request.sourcePath}${nativeId}`,
    {},
  )
}
