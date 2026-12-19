/** Current-session AGENTS.md reads and guarded writes. */
import type { RemoteResult } from '@mutantcat/dsh-api-remotes/client'
import type { SessionId } from '@mutantcat/dsh-session/types'
import type { WorkspaceFileBytes, WorkspaceFileWriteIntent, WorkspaceFileWriteOutcome } from '@mutantcat/dsh-api-workspace-files/types'
import type { SessionSectionInjected } from './SessionSection.tsx'

/** The workspace-file operations used by the current-session page. */
export interface SessionFilesRemote {
  readonly workspaceFiles: {
    /** @returns complete file bytes or a declared failure. */
    readAll(sessionId: SessionId, path: string, signal?: AbortSignal): Promise<RemoteResult<WorkspaceFileBytes>>
    /** @returns the guarded write outcome or a declared failure. */
    write(
      sessionId: SessionId,
      path: string,
      content: string,
      intent: WorkspaceFileWriteIntent,
      signal?: AbortSignal,
    ): Promise<RemoteResult<WorkspaceFileWriteOutcome>>
  }
}

/** Bind complete reads to one Client Remote.
 * @param remote - Client Remote exposing workspace-file operations.
 * @returns a complete AGENTS.md reader bound to one session.
 */
export function createReadAll(remote: SessionFilesRemote): SessionSectionInjected['readAll'] {
  return (sessionId: SessionId, signal: AbortSignal) => remote.workspaceFiles.readAll(sessionId, 'AGENTS.md', signal)
}

/** Bind guarded writes to one Client Remote.
 * @param remote - Client Remote exposing workspace-file operations.
 * @returns an AGENTS.md writer bound to one session.
 */
export function createWrite(remote: SessionFilesRemote): SessionSectionInjected['write'] {
  return (
    sessionId: SessionId,
    content: string,
    intent: WorkspaceFileWriteIntent,
    signal: AbortSignal,
  ) => remote.workspaceFiles.write(sessionId, 'AGENTS.md', content, intent, signal)
}
