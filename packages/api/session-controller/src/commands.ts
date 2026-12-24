/** Session commands whose activation policy is explicit at each Remote method. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@mutantcat/cordis'
import { brandString } from '@mutantcat/dsh-brand'
import type { Agent, ModelSelection as AgentModelSelection } from '@mutantcat/dsh-agent'
import {
  AttachmentAdmissionPart, AttachmentError, FileAttachmentRef, ImageAttachmentRef,
} from '@mutantcat/dsh-attachment'
import type { AdvisorSettings } from '@mutantcat/dsh-advisor-mode'
import { writeAdvisorMode } from '@mutantcat/dsh-advisor-mode/write'
import type { FileUploadReceiptId } from '@mutantcat/dsh-client-file-upload/types'
import type {} from '@mutantcat/dsh-client-file-upload'
import type {} from '@mutantcat/dsh-agent-presets'
import type { JobRegistry } from '@mutantcat/dsh-jobs'
import { writeCollaborationMode } from '@mutantcat/dsh-collaboration-mode/write'
import {
  assistantStreamChunks, createUserMessage, freezeMessage, sanitizeModelSelection,
} from '@mutantcat/dsh-llm'
import type { LlmCallConfig, MessageId, MessageSource } from '@mutantcat/dsh-llm'
import { SessionLogOffset, SessionSeq } from '@mutantcat/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, UserMessage } from '@mutantcat/dsh-session'
import { SessionQueryError, type SessionObservation } from '@mutantcat/dsh-session-query'
import { SessionTitleInvalidError } from '@mutantcat/dsh-session-title'
import type {} from '@mutantcat/dsh-subagent'
import { canonicalClientTimeZone } from '@mutantcat/dsh-util-time'
import { assertNever, deepFreeze, snapshotJsonValue } from '@mutantcat/dsh-util-values'
import { RemoteError, remoteErrorOf } from '@mutantcat/dsh-typert-protocol'
import type { Workspace } from '@mutantcat/dsh-workspace'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionNotFound,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  inspectApiSession,
} from './agent.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCapabilities,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionPauseRequest,
  SessionPauseValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionResumeRequest,
  SessionResumeValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionSetAdvisorModeRequest,
  SessionSetAdvisorModeValue,
  SessionSetCollaborationModeRequest,
  SessionSetCollaborationModeValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionSteerQueueRequest,
  SessionRequestId,
} from './types.ts'

interface SessionReadState {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

type PromptContentCandidate =
  | SessionPromptRequest['content'][number]
  | Extract<SessionUpdateQueueRequest['action'], { readonly kind: 'edit' }>['content'][number]

function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Session-local model selection.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
  ) {}

  /**
   * Read optional controls from the exact Agent composition, not a global projection.
   * @param request - Session whose Agent composition is inspected.
   * @returns availability of Advisor, Team, and Swarm controls.
   */
  async capabilities(request: { readonly sessionId: SessionId }): Promise<SessionCapabilities> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.capabilitiesOf(agent)
  }

  /** Read optional controls from the exact mounted Agent composition. */
  private capabilitiesOf(agent: Agent): SessionCapabilities {
    const presets = this.ctx.get('agentPresets')
    if (presets !== undefined) {
      return {
        advisor: presets.serviceFor(agent, 'advisorModeCapability') === true,
        team: presets.serviceFor(agent, 'teamModeCapability') === true,
        swarm: presets.serviceFor(agent, 'swarmModeCapability') === true,
      }
    }
    return {
      advisor: agent.ctx.get('advisorModeCapability') === true,
      team: agent.ctx.get('teamModeCapability') === true,
      swarm: agent.ctx.get('swarmModeCapability') === true,
    }
  }

  /** Reject a mode that this Agent composition cannot execute. */
  private requireCapability(agent: Agent, mode: 'advisor' | 'team' | 'swarm'): void {
    if (!this.capabilitiesOf(agent)[mode]) {
      throw new RemoteError(
        'gateway/bad-request',
        `session "${agent.id}" does not provide ${mode} mode`,
        { issues: [{ sessionId: agent.id, mode }] },
      )
    }
  }

  /**
   * Create or idempotently adopt one ordinary Session.
   * @param request - requested identity, location, and Agent preset.
   * @returns the Session identity and resolved preset when configured.
   */
  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    const sessionId = request.sessionId ?? brandString<SessionId>(`session-${randomUUID()}`)
    let workspace: Workspace | undefined
    if (request.workspaceId !== undefined) {
      workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) {
        throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
          workspaceId: request.workspaceId,
        })
      }
    }
    const cwd = workspace?.path ?? request.cwd ?? this.defaultCwd
    let adopted: Agent
    try {
      adopted = await this.agents.ensureSession(
        sessionId,
        cwd,
        request.sessionId !== undefined,
        request.agentPreset,
      )
    } catch (error) {
      this.rejectCreation(sessionId, error)
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
    }
    const agentPreset = this.agents.presetForSession(adopted.session)
    return { sessionId, ...(agentPreset === undefined ? {} : { agentPreset }) }
  }

  /**
   * Resolve one model route, discarding a saved reasoning effort the exact
   * model no longer advertises. Other resolution failures remain fatal.
   * @param route - provider and provider-owned model identity.
   * @param reasoningEffort - optional saved effort from a previous selection.
   * @returns the route normalized against the current model capabilities.
   */
  private async resolveModelRoute(
    route: { readonly provider: string; readonly model: string },
    reasoningEffort: string | undefined,
  ): Promise<LlmCallConfig> {
    const sanitized = await sanitizeModelSelection(this.ctx.llm, {
      ...route,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    return this.ctx.llm.resolveCallConfig(sanitized)
  }

  /**
   * Validate and install one Session-local model selection.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session.
   */
  async selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      let resolved: LlmCallConfig
      try {
        resolved = await this.resolveModelRoute({
          provider: request.provider,
          model: request.model,
        }, request.reasoningEffort)
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.provider, model: request.model },
        )
      }
      this.requireLiveAgent(agent)
      const selected: AgentModelSelection = {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: resolved.reasoningEffort }),
      }
      this.agents.selectForNextRequest(agent, selected)
      // The active request keeps its assembled route. Later prompt assemblies
      // read this selection without cancelling or resuming work.
      let persisted: boolean
      try {
        persisted = await this.flushSessionDurability(agent.session, false)
      } catch (error) {
        throw new RemoteError(
          'gateway/internal',
          `failed to persist model selection for session "${request.sessionId}": ${String(error)}`,
          { sessionId: request.sessionId },
        )
      }
      if (!persisted) {
        throw new RemoteError(
          'gateway/internal',
          `model selection for session "${request.sessionId}" was not persisted: this deployment mounts no active session durability writer`,
          { sessionId: request.sessionId },
        )
      }
      try {
        await this.ctx.agentDefaultModel.saveSelection(selected)
      } catch (error) {
        this.ctx.logger.warn(
          `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
        )
      }
      return { selected: { ...selected } }
    })
  }

  /**
   * Validate and persist one Session's advisor switch and route.
   * @param request - Session identity and complete advisor configuration.
   * @returns the normalized advisor configuration.
   */
  async setAdvisorMode(request: SessionSetAdvisorModeRequest): Promise<SessionSetAdvisorModeValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      const input = request.settings
      let resolvedSettings: AdvisorSettings | undefined
      try {
        if (input.enabled) this.requireCapability(agent, 'advisor')
        if (input.model !== undefined && (
          input.model.provider.trim().length === 0
          || input.model.model.trim().length === 0
          || (input.model.reasoningEffort !== undefined
            && input.model.reasoningEffort.trim().length === 0)
        )) {
          throw new RemoteError(
            'session/model-unavailable',
            'advisor model route fields must be non-empty',
            {
              provider: input.model.provider,
              model: input.model.model,
            },
          )
        }
        if (input.enabled && input.model === undefined) {
          throw new RemoteError('session/model-unavailable', 'advisor mode requires a model', {
            provider: '',
            model: '',
          })
        }
        if (input.model !== undefined) {
          if (input.enabled) {
            const route = {
              provider: input.model.provider,
              model: input.model.model,
            }
            const resolved = await this.resolveModelRoute(
              route,
              input.model.reasoningEffort,
            )
            resolvedSettings = {
              enabled: true,
              model: {
                provider: resolved.provider,
                model: resolved.model,
                ...(resolved.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: resolved.reasoningEffort }),
              },
            }
          }
          else {
            // Disabling keeps the stored route so re-enabling can restore it,
            // without requiring that retired or unconfigured route to resolve.
            resolvedSettings = {
              enabled: false,
              model: {
                provider: input.model.provider,
                model: input.model.model,
                ...(input.model.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: input.model.reasoningEffort }),
              },
            }
          }
        }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.settings.model?.provider ?? '', model: request.settings.model?.model ?? '' },
        )
      }
      let settings: AdvisorSettings
      try {
        const result = await writeAdvisorMode(
          agent.session,
          {
            flush: session => this.flushSessionDurability(session, true),
          },
          this.ctx.sessionProjections,
          (current) => {
            this.requireLiveAgent(agent)
            if (resolvedSettings !== undefined) return resolvedSettings
            return {
              enabled: false,
              ...(current.model === undefined ? {} : { model: { ...current.model } }),
            }
          },
        )
        if (!result.participated) {
          throw new RemoteError(
            'gateway/internal',
            `advisor mode for session "${request.sessionId}" was not persisted: this deployment mounts no session durability listener`,
            { sessionId: request.sessionId },
          )
        }
        settings = result.settings
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'gateway/internal',
          `failed to persist advisor mode for session "${request.sessionId}": ${String(error)}`,
          { sessionId: request.sessionId },
        )
      }
      return { settings }
    })
  }

  /**
   * Persist one Session-local Team/Swarm collaboration mode. Switching never
   * interrupts an active turn, and an unchanged mode appends no duplicate event
   * while still retrying the durability barrier.
   * @param request - Session identity and requested collaboration mode.
   * @returns the accepted collaboration mode.
   */
  async setCollaborationMode(
    request: SessionSetCollaborationModeRequest,
  ): Promise<SessionSetCollaborationModeValue> {
    const mode: unknown = request.mode
    if (mode !== 'off' && mode !== 'team' && mode !== 'swarm') {
      throw new RemoteError('gateway/bad-request', `invalid collaboration mode ${String(mode)}`, {})
    }
    const agent = await this.resolveAgent(request.sessionId)
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    if (mode !== 'off') this.requireCapability(agent, mode)
    try {
      const result = await writeCollaborationMode(
        agent.session,
        {
          flush: session => this.flushSessionDurability(session, true),
        },
        this.ctx.sessionProjections,
        () => mode,
      )
      if (!result.participated) {
        throw new RemoteError(
          'gateway/internal',
          `collaboration mode for session "${request.sessionId}" was not persisted: this deployment mounts no session durability listener`,
          { sessionId: request.sessionId },
        )
      }
    } catch (error) {
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError(
        'gateway/internal',
        `failed to persist collaboration mode for session "${request.sessionId}": ${String(error)}`,
        { sessionId: request.sessionId },
      )
    }
    return { mode }
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    const agent = await this.resolveAgent(request.sessionId)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Create a new ordinary Session from one completed-turn prefix.
   * @param request - source Session and optional event anchor.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    const stored = source.persistedEventCount === undefined
      ? source.events
      : source.events.slice(0, source.persistedEventCount)
    const lastSeq = source.events.at(-1)?.seq ?? -1
    const lastStoredSeq = stored.at(-1)?.seq ?? -1
    const anchoredBoundary = atSeq === undefined
      ? undefined
      : stored.find(event => event.type === 'turn/end' && event.seq >= atSeq)
    const boundary = anchoredBoundary
      ?? (atSeq === undefined || atSeq > lastSeq
        ? stored.findLast(event => event.type === 'turn/end')
        : undefined)
    if (boundary === undefined) {
      throw new RemoteError(
        'session/fork-unavailable',
        atSeq !== undefined && atSeq > lastStoredSeq && atSeq <= lastSeq
          ? `event ${String(atSeq)} does not exist in session "${request.sessionId}" (last stored seq: ${String(lastStoredSeq)})`
          : atSeq !== undefined && atSeq <= lastSeq
            ? `session "${request.sessionId}" has not completed the turn containing event ${String(atSeq)}`
            : `session "${request.sessionId}" has no completed turn to fork from`,
        { sessionId: request.sessionId },
      )
    }
    const cut = SessionLogOffset(boundary.seq + 1)
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(this.agents.presetForObservation(source))
    try {
      const seed = source.events.slice(0, cut)
      const frozenSeed = source.eventState === 'shared-frozen'
        ? seed
        : deepFreeze(snapshotJsonValue(seed))
      if (frozenSeed === undefined) {
        throw new Error('fork source contains non-JSON event data')
      }
      await this.ctx.agents.create({
        sessionId: childId,
        seed: frozenSeed,
        forkSeedEventState: 'shared-frozen',
        inheritedEventCount: cut,
        meta: {
          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
          parentSession: source.header.id,
          isSeeded: true,
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
        agentOptions: this.agents.agentOptions(),
        setup: composition.setup,
      })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId: childId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId: childId }
  }

  /**
   * Reject empty content, then admit one prompt after Agent and attachment validation.
   * A paused queued turn resumes and receives the new prompt before older queued work;
   * other queued turns stay pending.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(request: SessionPromptRequest): Promise<SessionPromptValue> {
    if (!hasPromptContent(request.content)) {
      throw new RemoteError(
        'gateway/bad-request',
        'prompt content must include non-whitespace text or an attachment',
        {},
      )
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    const agent = await this.resolveAgent(request.sessionId)
    if (hasPromptRequest(agent, request.requestId)) return { accepted: true }
    const selection = this.agents.selectionFor(agent).current
    if (selection === undefined) {
      throw new RemoteError(
        'session/model-unavailable',
        'no model is configured; choose a provider and model in Settings before sending a message',
        { provider: '', model: '' },
      )
    }
    if (!routeServed(this.ctx, selection.provider)) {
      throw new RemoteError(
        'session/model-unavailable',
        `no adapter serves provider "${selection.provider}"; select a model for this session`,
        { provider: selection.provider, model: selection.model },
      )
    }
    const source: MessageSource = {
      kind: 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
    }
    const hasImage = request.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      try {
        if (hasImage) {
          const current = this.agents.selectionFor(agent).current
          if (current === undefined) {
            throw new RemoteError(
              'session/model-unavailable',
              'no model is configured; choose a provider and model in Settings before sending a message',
              { provider: '', model: '' },
            )
          }
          const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
          if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
            throw new RemoteError(
              'session/attachment-invalid',
              `Model "${current.model}" does not support image input.`,
              { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
            )
          }
        }
        const admission = resolvePromptFileReceipts(
          request.content,
          receiptId => this.ctx.fileUploads.resolve(agent, receiptId),
        )
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        const message: UserMessage = createUserMessage({ content, source })
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId)
        const resumePaused = agent.status === 'paused'
        if (resumePaused && request.mode === 'queue') {
          agent.steer(message, { priority: true })
          binding.commit()
          agent.resume()
          return { accepted: true }
        }
        if (request.mode === 'steer') agent.steer(message)
        else agent.followup(message)
        binding.commit()
        if (resumePaused) agent.resume()
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        throw new RemoteError('session/agent-busy', 'prompt rejected', { reason: String(error) })
      }
      return { accepted: true }
    }
    return hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit()
  }

  /**
   * Read one durable image after proving the Session log references it.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    let source: SessionReadState
    try {
      source = await this.readSessionState(request.sessionId)
    } catch (error) {
      if (error instanceof ApiSessionNotFound) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `attachment authorization unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const ref = referencedImage(source.events, String(request.attachmentId))
    if (ref === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'Image is not referenced by this session.',
        { reason: 'ATTACHMENT_NOT_REFERENCED' },
      )
    }
    try {
      const stored = await this.ctx.attachments.readImage(ref)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    if (request.action.kind === 'edit') {
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
      }
      agent = found.agent
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable'
        || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(request.sessionId)
      }
    }
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    if (request.action.kind === 'steer'
      && (target !== 'next-turn' || (agent.status !== 'running' && agent.status !== 'paused'))) {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        if (!message.content.some(block => block.type === 'text')
          && request.action.content.every(block => block.type === 'text')) {
          agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
            ...message,
            content: [...request.action.content, ...message.content],
          }))
          break
        }
        {
          const replacement: UserMessage['content'][number][] = []
          let textInserted = false
          for (const block of message.content) {
            if (block.type === 'text') {
              if (!textInserted) {
                replacement.push(...request.action.content)
                textInserted = true
              }
            } else {
              replacement.push(block)
            }
          }
          if (!textInserted) replacement.push(...request.action.content)
          agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
            ...message,
            content: replacement,
          }))
        }
        break
      case 'remove': {
        agent.inbox.remove(request.itemId)
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source) {
          this.ctx.fileUploads.retirePrompt(agent, source.rpcId)
        }
        break
      }
      case 'raise':
        // Order only moves inside the list the item already sits in: a
        // next-step message raised past the boundary would change what
        // boundary claims it, not when.
        agent.inbox.raise(request.itemId)
        break
      case 'steer':
        agent.steerPending(request.itemId)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Atomically steer all supplied queued turns in FIFO order.
   * @param request - Session and queued turn identities in FIFO order.
   * @returns acknowledgement that the complete batch moved.
   */
  steerQueue(request: SessionSteerQueueRequest): Promise<SessionUpdateQueueValue> {
    const itemId = request.itemIds[0]
    if (itemId === undefined) {
      return Promise.reject(new RemoteError('session/queue-item-not-found', 'no queued item was supplied', {
        itemId: brandString<MessageId>(''),
      }))
    }
    if (new Set(request.itemIds).size !== request.itemIds.length) {
      return Promise.reject(new RemoteError('gateway/bad-request', 'queued item ids must be unique', {}))
    }
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      return Promise.reject(new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId }))
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable' || !agent.session.isOwnSeq(identity.seq)) {
        return Promise.reject(apiSessionSubagentOwnershipError(request.sessionId))
      }
    }
    const pending = new Map(agent.inbox.nextTurn.map(message => [message.id, message]))
    const missing = request.itemIds.find(id => !pending.has(id))
    if (missing !== undefined) {
      return Promise.reject(new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', {
        itemId: missing,
      }))
    }
    if (agent.status !== 'running' && agent.status !== 'paused') {
      return Promise.reject(new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId }))
    }
    agent.steerPendingBatch(request.itemIds)
    return Promise.resolve({ accepted: true })
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  async cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    const descendants = this.collectSubagentDescendants(agent)
    const subagents = this.ctx.get('subagents')
    // Install the temporary stop scope and begin descendant disposal
    // synchronously, before cancel() yields to the root loop or any child's
    // settlement watcher can deliver a notice back into the stopped root.
    const stoppingDescendants = subagents?.stopContinuableDescendants([agent])
      .catch((error: unknown) => {
        this.ctx.logger.warn(
          `session-controller: failed to stop subagent descendants while cancelling "${agent.id}": ${String(error)}`,
        )
      })
    let cancellationError: unknown
    let cancellationFailed = false
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    } catch (error: unknown) {
      cancellationError = error
      cancellationFailed = true
    }
    const jobs = this.ctx.get('jobs')
    if (jobs !== undefined) {
      for (const owner of [agent, ...descendants]) this.cancelOwnedSubagentJobs(jobs, owner)
    }
    if (cancellationFailed) throw cancellationError
    await stoppingDescendants
    return { accepted: true }
  }

  /**
   * Collect live uninterrupted subagent descendants without including ordinary
   * forks or unrelated Sessions.
   * @param root - ordinary Agent whose cancellation owns the descendant snapshot.
   * @returns live subagent Agents in breadth-first parent-before-child order.
   */
  private collectSubagentDescendants(root: Agent): Agent[] {
    const children = new Map<SessionId, Agent[]>()
    for (const candidate of this.ctx.agents.list()) {
      const runtimeParent = this.ctx.agents.ownerOf(candidate.id)
      if (runtimeParent !== undefined) {
        const siblings = children.get(runtimeParent.id)
        if (siblings === undefined) children.set(runtimeParent.id, [candidate])
        else siblings.push(candidate)
      }
      const header = candidate.session.header
      if (header.origin === 'subagent' && header.parentSession !== undefined
        && header.parentSession !== runtimeParent?.id) {
        const siblings = children.get(header.parentSession)
        if (siblings === undefined) children.set(header.parentSession, [candidate])
        else siblings.push(candidate)
      }
    }
    const seen = new Set<SessionId>([root.id])
    const queue: Agent[] = [root]
    const descendants: Agent[] = []
    for (let index = 0; index < queue.length; index += 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- index stays inside queue.length.
      const current = queue[index]!
      for (const child of children.get(current.id) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        descendants.push(child)
        queue.push(child)
      }
    }
    return descendants
  }

  /** Reject a write whose Agent was disposed or replaced while its request awaited. */
  private requireLiveAgent(agent: Agent): void {
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new RemoteError(
        'session/not-found',
        `session "${agent.id}" is no longer attached`,
        { sessionId: agent.id },
      )
    }
  }

  /**
   * Confirm a Session mutation through the mounted persistence writer, then
   * run Session flush listeners. A deployment without a persistence service
   * keeps the listener barrier when the caller permits it; a mounted writer
   * that reports no active handle always fails the durability check.
   * @param session - live Session whose mutation must become durable.
   * @param requireWriter - whether the absence of a persistence writer is fatal.
   * @returns whether the durability barrier succeeded.
   */
  private async flushSessionDurability(session: Session, requireWriter: boolean): Promise<boolean> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      if (requireWriter) return false
      await this.ctx.sessions.flush(session)
      return true
    }
    const durable = await persistence.flushSession(session.id)
    if (!durable) return false
    await this.ctx.sessions.flush(session)
    return true
  }

  /**
   * Stop active subagent jobs owned by one cancelled Agent while leaving bash
   * and already-finished jobs untouched.
   * @param jobs - optional job registry present in the composition.
   * @param owner - cancelled root Agent or one of its live subagent descendants.
   */
  private cancelOwnedSubagentJobs(jobs: JobRegistry, owner: Agent): void {
    try {
      const snapshots = jobs.list(owner)
      for (const job of snapshots) {
        if (job.ownerSession !== owner.id
          || job.kind !== 'subagent'
          || (job.status !== 'running' && job.status !== 'stopping')) continue
        try {
          jobs.kill(job.id, owner, 'session cancelled')
        } catch (error: unknown) {
          this.ctx.logger.warn(
            `session-controller: failed to stop subagent job "${job.id}" while cancelling "${owner.id}": ${String(error)}`,
          )
        }
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `session-controller: failed to list jobs while cancelling "${owner.id}": ${String(error)}`,
      )
    }
  }

  /**
   * Park one live ordinary Agent's running turn between steps.
   * @param request - Session whose running Agent turn is parked.
   * @returns acknowledgement that pausing was requested.
   */
  pause(request: SessionPauseRequest): SessionPauseValue {
    const agent = this.requireOrdinaryAgent(request.sessionId)
    if (agent.status !== 'running') {
      throw new RemoteError(
        'session/not-running',
        `session "${request.sessionId}" has no running turn to pause`,
        { sessionId: request.sessionId },
      )
    }
    agent.pause()
    return { accepted: true }
  }

  /**
   * Continue one live ordinary Agent's paused turn from the pause point.
   * @param request - Session whose paused Agent turn is resumed.
   * @returns acknowledgement that resuming was requested.
   */
  resume(request: SessionResumeRequest): SessionResumeValue {
    const agent = this.requireOrdinaryAgent(request.sessionId)
    if (agent.status !== 'paused') {
      throw new RemoteError(
        'session/not-paused',
        `session "${request.sessionId}" has no paused turn to resume`,
        { sessionId: request.sessionId },
      )
    }
    agent.resume()
    return { accepted: true }
  }

  /** Resolve a live ordinary Agent for a pause/resume operation, rejecting absent or subagent-owned Sessions. */
  private requireOrdinaryAgent(sessionId: SessionId): Agent {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${sessionId}" not found (not attached)`,
        { sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      throw apiSessionSubagentOwnershipError(sessionId)
    }
    return agent
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(sessionId: SessionId, error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
        ...(error.existingPreset === undefined ? {} : { existingPreset: error.existingPreset }),
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session "${sessionId}": ${String(error)}`, {})
  }

  private async readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      return { id: attached.id, header: attached.header, events: attached.snapshotEvents() }
    }
    const inspected = await inspectApiSession(this.ctx, sessionId)
    return { id: inspected.meta.id, header: inspected.meta, events: inspected.events }
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.origin !== 'subagent') return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  stagedFile: (receiptId: FileUploadReceiptId) => FileAttachmentRef | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = stagedFile(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return { type: 'file', attachment }
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}

function hasPromptRequest(agent: Agent, requestId: SessionRequestId): boolean {
  const matches = (message: UserMessage): boolean => {
    const source = message.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  }
  if (agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) return true
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return agent.session.snapshotEvents().some((event) => {
    if (event.type !== 'user/message') return false
    const source = event.data.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  })
}
function imageBlockIn(
  content: unknown,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { readonly type?: unknown; readonly attachment?: unknown; readonly content?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
    if (block.type === 'tool-result') {
      const nested = imageBlockIn(block.content, match)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function imageInEvent(
  event: SessionEvent,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  const data = event.data as {
    readonly content?: unknown
    readonly message?: { readonly content?: unknown }
    readonly inserted?: readonly { readonly content?: unknown }[]
  }
  const direct = imageBlockIn(data.content, match)
  if (direct !== undefined) return direct
  const message = imageBlockIn(data.message?.content, match)
  if (message !== undefined) return message
  for (const inserted of data.inserted ?? []) {
    const found = imageBlockIn(inserted.content, match)
    if (found !== undefined) return found
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    for (const chunk of assistantStreamChunks(event.data.stream, 'block-end')) {
      const found = imageBlockIn([chunk.block], match)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function referencedImage(
  events: readonly SessionEvent[],
  attachmentId: string,
): ImageAttachmentRef | undefined {
  for (const event of events) {
    const found = imageInEvent(event, ref => String(ref.attachmentId) === attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}

function routeServed(ctx: Context, provider: string): boolean {
  return ctx.llm.listProviders().some(entry => entry.id === provider)
}
