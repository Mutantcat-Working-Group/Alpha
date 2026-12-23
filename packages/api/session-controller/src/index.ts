/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { hostname } from 'node:os'
import { Context } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import { errorChain } from '@mutantcat/dsh-llm'
import type {} from '@mutantcat/dsh-client-file-upload'
import { canOpenNativePath, nativeFileManager, openNativePath, revealNativePath } from '@mutantcat/dsh-native-command'
import type { SessionId } from '@mutantcat/dsh-session'
import type { SessionInspection } from '@mutantcat/dsh-session-persistence'
import { Remote, RemoteError, TypertRemoteService } from '@mutantcat/dsh-typert-protocol'
import {
  ApiSessionAgentController,
  inspectApiSession,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController } from './commands.ts'
import { SessionControlController } from './control.ts'
import { SessionHistoryController } from './history.ts'
import { HarnessSessionImport, configuredHarnessSessionsRoot, defaultHarnessSessionsRoot } from './import-harness-sessions.ts'
import { exportSessionMarkdown } from './export-session-markdown.ts'
import { SessionFileReferences } from './file-references.ts'
import { ApiSessionList } from './list.ts'
import { buildModelCatalog } from './catalog.ts'
import { installModelSelectionProjection } from './model-selection-projection.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  ModelCatalog,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCapabilities,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionImportHarnessRequest,
  SessionImportHarnessSessionsRequest,
  SessionImportHarnessSessionsValue,
  SessionImportHarnessSourceValue,
  SessionImportHarnessValue,
  SessionImportHarnessSourcesValue,
  SessionListRequest,
  SessionListValue,
  SessionOpenWorkspacePathRequest,
  SessionOpenWorkspacePathValue,
  SessionPage,
  SessionPageRequest,
  SessionPauseRequest,
  SessionPauseValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionResumeRequest,
  SessionResumeValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionSetAdvisorModeRequest,
  SessionSetAdvisorModeValue,
  SessionSetCollaborationModeRequest,
  SessionSetCollaborationModeValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionSteerQueueRequest,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionFileReferences } from './file-references.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@mutantcat/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Override platform desktop-opener detection. */
  readonly nativeOpen?: boolean
  /**
   * Source sessions root for the explicit official-Harness chat-history
   * import. Defaults to the official DeepSeek Harness home's `sessions`
   * directory; it is never Alpha's own store, which the mounted persistence
   * backend owns.
   */
  readonly harnessSessionsRoot?: string
}

/** Host integrations replaceable by direct unit tests. */
export interface SessionControllerInternals {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'llm',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'workspaceRegistry',
  ]

  static Config: z<Config> = z.object({
    nativeOpen: z.boolean(),
    harnessSessionsRoot: z.string().default(defaultHarnessSessionsRoot()),
  })

  private readonly agents: ApiSessionAgentController
  private readonly commands: SessionCommandController
  private readonly controlState: SessionControlController
  private readonly history: SessionHistoryController
  private readonly harnessImport: HarnessSessionImport
  private readonly listState: ApiSessionList
  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - native-opener deployment policy.
   * @param internals - host integrations replaceable by direct unit tests.
   */
  constructor(ctx: Context, config: Config, internals: SessionControllerInternals = {}) {
    super(ctx, 'sessionController', { namespace: 'session' })
    installModelSelectionProjection(ctx)
    this.agents = new ApiSessionAgentController(ctx)
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    this.history = new SessionHistoryController(ctx)
    this.harnessImport = new HarnessSessionImport(
      ctx,
      configuredHarnessSessionsRoot(config.harnessSessionsRoot),
    )
    this.listState = new ApiSessionList(ctx)
    this.openPath = internals.openPath ?? openNativePath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
    ctx.plugin(SessionFileReferences)
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      ctx.emit('api-session/removed', session.id)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status)
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'request/header') {
        const agent = ctx.agents.get(session.id)
        if (agent?.session === session) this.agents.consumeSelection(
          agent,
          event.data.header.config.provider,
          event.data.header.config.model,
          event.data.header.config.reasoningEffort,
        )
      }
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      ctx.emit('api-session/activity', session.id, event.time)
    })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Inspect one attached or persisted Session without activating its Agent.
   * @param sessionId - durable Session identity.
   * @param signal - optional caller cancellation for persistence reads.
   * @returns the current attached state or persisted header and event prefix.
   */
  inspect(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionInspection> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      return Promise.resolve({
        meta: attached.header,
        inheritedEventCount: attached.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: attached.snapshotEvents(),
      })
    }
    return inspectApiSession(this.ctx, sessionId, signal)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    return { items: await this.listState.list(signal) }
  }

  /**
   * Search visible Session content without resuming an Agent.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    return this.listState.search(request.query, signal)
  }

  /**
   * Create or idempotently adopt one ordinary Session.
   * @param request - requested identity, location, and Agent preset.
   * @returns the Session identity and resolved preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session.
   * @param request - Session identity and requested selection; active requests are never interrupted.
   * @returns the normalized selection installed for the Session.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request)
  }

  /**
   * Validate and persist the advisor configuration for one Session.
   * @param request - Session identity and complete advisor configuration.
   * @returns the normalized advisor configuration.
   */
  @Remote('setAdvisorMode')
  setAdvisorMode(request: SessionSetAdvisorModeRequest): Promise<SessionSetAdvisorModeValue> {
    return this.commands.setAdvisorMode(request)
  }

  /**
   * Persist the Session-local Team/Swarm collaboration mode without interrupting work.
   * @param request - Session identity and requested collaboration mode.
   * @returns the accepted collaboration mode.
   */
  @Remote('setCollaborationMode')
  setCollaborationMode(
    request: SessionSetCollaborationModeRequest,
  ): Promise<SessionSetCollaborationModeValue> {
    return this.commands.setCollaborationMode(request)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Report optional model-menu controls mounted for one exact Session.
   * @param request - Session whose mounted Agent composition is inspected.
   * @returns the optional controls provided to that Session.
   */
  @Remote
  capabilities(request: { readonly sessionId: SessionId }): Promise<SessionCapabilities> {
    return this.commands.capabilities(request)
  }

  /**
   * Report whether this deployment can hand a Session workspace path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpenWorkspacePath(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Open one path prepared by a Session-aware caller on the Host desktop.
   * @param request - path after best-effort Session workspace resolution.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, cancelled, or the opener fails.
   */
  @Remote('openWorkspacePath')
  async openWorkspacePath(
    request: SessionOpenWorkspacePathRequest,
    signal: AbortSignal,
  ): Promise<SessionOpenWorkspacePathValue> {
    if (request.path.length === 0) {
      throw new RemoteError(
        'gateway/bad-request',
        'session.openWorkspacePath requires a non-empty path',
        {},
      )
    }
    signal.throwIfAborted()
    try {
      if (request.action === 'reveal') await this.revealPath(request.path, signal)
      else await this.openPath(request.path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      throw new RemoteError(
        'gateway/internal',
        `path open failed: ${error instanceof Error ? error.message : String(error)}`,
        {},
      )
    }
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable completed-turn prefix into a new Session.
   * @param request - source Session and optional event anchor.
   * @returns the new Session identity.
   */
  @Remote('fork')
  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    return this.commands.fork(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    return this.commands.prompt(request)
  }

  /**
   * Read one image proven reachable from the addressed Session log.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Atomically steer a FIFO batch of queued turns.
   * @param request - Session and queued turn identities in FIFO order.
   * @returns acknowledgement that the complete batch moved.
   */
  @Remote('steerQueue')
  steerQueue(request: SessionSteerQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.steerQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    return this.commands.cancel(request)
  }

  /**
   * Park one running Agent turn between steps; {@link resume} continues it from
   * the pause point.
   * @param request - Session whose running Agent turn is parked.
   * @returns acknowledgement that pausing was requested.
   */
  @Remote('pause')
  pause(request: SessionPauseRequest): SessionPauseValue {
    return this.commands.pause(request)
  }

  /**
   * Continue one paused Agent turn from the pause point.
   * @param request - Session whose paused Agent turn is resumed.
   * @returns acknowledgement that resuming was requested.
   */
  @Remote('resume')
  resume(request: SessionResumeRequest): SessionResumeValue {
    return this.commands.resume(request)
  }

  /**
   * Read the deployment's configured default source root for the official
   * DeepSeek Harness chat-history import.
   * @returns the configured foreign sessions root.
   */
  @Remote('harnessSessionsRoot')
  harnessSessionsRoot(): SessionImportHarnessSourceValue {
    return { sourceRoot: this.harnessImport.sourceRoot }
  }

  /**
   * List the Agent session stores installed on the Host machine, so a picker
   * offers only what exists. Discovery reads directory presence only; no
   * Session is opened.
   * @returns one entry per installed Agent, plus the configured root.
   */
  @Remote('harnessSessionSources')
  harnessSessionSources(): Promise<SessionImportHarnessSourcesValue> {
    return this.harnessImport.listSources()
  }

  /**
   * Enumerate the Sessions available under one installed Agent store.
   * @param request - source root returned by installed-source discovery.
   * @param signal - caller cancellation for directory and header reads.
   * @returns the effective source root and its selectable Sessions.
   */
  @Remote('harnessSessionList')
  harnessSessionList(
    request: SessionImportHarnessSessionsRequest,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessSessionsValue> {
    return this.harnessImport.list(request, signal)
  }

  /**
   * Import one selected foreign Session into Alpha's own store.
   * Read-only over the source root, idempotent, and isolated per Session; it
   * never watches or synchronizes on its own.
   * @param request - source root and exact Session selection returned by {@link harnessSessionList}.
   * @param signal - caller cancellation for reads, migration, and publication.
   * @returns the effective source root and zero or one result for the selection.
   */
  @Remote('importHarnessSessions')
  importHarnessSessions(
    request: SessionImportHarnessRequest,
    signal: AbortSignal,
  ): Promise<SessionImportHarnessValue> {
    return this.harnessImport.run(request, signal)
  }

  /**
   * Export one local session as a Markdown transcript.
   * @param request - session id to export.
   * @param signal - caller cancellation for persistence reads.
   * @returns the Markdown transcript string.
   */
  @Remote('exportSessionMarkdown')
  exportSessionMarkdown(
    request: { sessionId: string },
    signal: AbortSignal,
  ): Promise<{ markdown: string }> {
    return exportSessionMarkdown(this.ctx, request.sessionId as SessionId, signal)
      .then(markdown => ({ markdown }))
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionPage> {
    return this.history.page(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.history.follow(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    return this.controlState.control(signal)
  }

}

export { buildModelCatalog }
export default SessionController
