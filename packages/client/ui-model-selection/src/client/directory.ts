/**
 * Per-session model directory: the ONE state both selection entries share.
 * The /model popup and composer seat combine one shared Host catalog with the
 * Session's durable selection projection, then submit through the same
 * selectModel call. A switch made in either entry updates this shared state.
 */
import type {
  ModelCatalogFailure, ModelProviderGroup, ModelSelection, ModelSelectionProjection,
} from '@mutantcat/dsh-api-session-controller/types'
import type { SessionId } from '@mutantcat/dsh-api-remotes/client'
import { RemoteError, remoteErrorOf, type RemoteResult, type TypertClientRemote } from '@mutantcat/dsh-typert-protocol'
import type { ObservableSnapshot, SnapshotStore } from '@mutantcat/dsh-client-store'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import type { ModelCatalogDirectory } from './catalog.ts'
import type { AdvisorSettings } from '@mutantcat/dsh-advisor-mode/types'
import type { SessionSetAdvisorModeRequest } from '@mutantcat/dsh-api-session-controller/types'
import type { CollaborationMode, CollaborationModeProjection } from '@mutantcat/dsh-collaboration-mode/types'
import type {
  SessionCapabilities, SessionSetCollaborationModeRequest,
} from '@mutantcat/dsh-api-session-controller/types'

const OFF_COLLABORATION: CollaborationModeProjection = { mode: 'off' }

/** Directory snapshot both entries render from. */
export interface ModelDirectoryState {
  /**
   * Effective selection: a selection the Host just accepted over the wire,
   * then the durable next-request projection, then the Host default, accepted
   * only while an adapter still serves its provider. null when none resolves,
   * or when the resolved provider is no longer routable, so a stale route
   * never renders as the current model.
   */
  current: ModelSelection | null
  /**
   * Whether an adapter serves the session's durable route, as the host reports
   * it — null before the first load, which is NOT the same as blocked, and null
   * when the session holds no durable selection at all. Read this rather than
   * "current matches no group": catalog membership is advisory, so a route
   * serving a model it stopped advertising is missing from the groups yet
   * perfectly usable. A durable selection whose provider no adapter serves
   * reports false — the composer blocks — even though `current` falls back to
   * null so the seat shows its neutral label instead of the stale id.
   */
  routable: boolean | null
  /** Successfully loaded provider groups (last good load). */
  groups: readonly ModelProviderGroup[]
  /** Provider-local failures from the last load; usable groups stay usable. */
  failures: readonly ModelCatalogFailure[]
  /** Lifecycle of the in-flight operation. */
  status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  /** Whole-request or selection failure text; null when none. */
  error: string | null
  /** Session-local advisor configuration. */
  advisor: AdvisorSettings
  /** Whether the mounted Agent composition provides advisor mode. */
  advisorAvailable: boolean
  /** Session-local Team/Swarm collaboration mode. */
  collaboration: CollaborationModeProjection
  /** Whether the mounted Agent composition provides the Team tool. */
  teamAvailable: boolean
  /** Whether the mounted Agent composition provides the Swarm tool. */
  swarmAvailable: boolean
  /** Whether a collaboration-mode write is currently in flight. */
  collaborationPending: boolean
}

/** One session's shared directory controller; disposed with the session scope. */
export class ModelDirectory {
  /** The shared snapshot both entries render from (uSES-safe store). */
  readonly store: SnapshotStore<ModelDirectoryState> = createSnapshotStore<ModelDirectoryState>({
    current: null, routable: null, groups: [], failures: [], status: 'idle', error: null,
    advisor: { enabled: false },
    advisorAvailable: false,
    collaboration: { mode: 'off' },
    teamAvailable: false,
    swarmAvailable: false,
    collaborationPending: false,
  })

  /** Latest selection operation wins; an older response never overwrites a newer one. */
  private generation = 0
  private advisorGeneration = 0
  private advisorQueue: Promise<void> = Promise.resolve()
  private advisorSequence = 0
  private advisorEpoch = 0
  private advisorProjectionEpoch = 0
  private collaborationGeneration = 0
  private capabilitiesGeneration = 0
  private collaborationProjectionEpoch = 0
  private selectionProjectionEpoch = 0
  private confirmedCollaboration: CollaborationModeProjection | undefined
  private disposed = false
  private resolved = false
  private lastAdvisorProjection: AdvisorSettings | undefined
  private lastSelectionProjection: ModelSelectionProjection | undefined
  /**
   * Selection the Host accepted over the wire, shown before the durable
   * projection reports it. The frame carrying the same value arrives later
   * and, on a push stream that lags, may not arrive at all; this stands in
   * until the projection catches up, then clears.
   */
  private confirmed: ModelSelection | null = null
  private readonly unsubscribeCatalog: () => void
  private readonly unsubscribeSelection: () => void
  private readonly unsubscribeAdvisor: () => void
  private readonly unsubscribeCollaboration: (() => void) | undefined
  private readonly unsubscribePreset: (() => void) | undefined
  private lastCollaborationProjection: CollaborationModeProjection | undefined

  /**
   * @param sessions - the session wire face (captured from the plugin's root connection).
   * @param sessionId - the owning session.
   * @param available - whether this session may use Agent-bound model RPCs.
   * @param catalog - Host-generation catalog shared by every Session.
   * @param projected - durable model selection projected from Session history.
   * @param advisorProjected - durable advisor configuration projected from Session history.
   * @param collaborationProjected - durable Team/Swarm selection projected from Session history.
   * @param presetProjected - current Agent preset whose composition owns optional controls.
   */
  constructor(
    private readonly sessions: Pick<TypertClientRemote['session'], 'selectModel' | 'setAdvisorMode' | 'setCollaborationMode' | 'capabilities'>,
    private readonly sessionId: SessionId,
    private readonly available: () => boolean,
    private readonly catalog: ModelCatalogDirectory,
    private readonly projected: ObservableSnapshot<unknown>,
    private readonly advisorProjected: ObservableSnapshot<unknown>,
    private readonly collaborationProjected?: ObservableSnapshot<unknown>,
    presetProjected?: ObservableSnapshot<unknown>,
  ) {
    this.unsubscribeCatalog = catalog.store.subscribe(() => { this.syncInputs() })
    this.unsubscribeSelection = projected.subscribe(() => { this.syncInputs() })
    this.lastSelectionProjection = modelSelectionProjection(projected.getSnapshot())
    this.lastAdvisorProjection = advisorProjected.getSnapshot() as AdvisorSettings | undefined
    this.unsubscribeAdvisor = advisorProjected.subscribe(() => { this.syncAdvisor() })
    this.lastCollaborationProjection = collaborationModeProjection(collaborationProjected?.getSnapshot())
      ?? OFF_COLLABORATION
    if (collaborationProjected !== undefined) {
      this.unsubscribeCollaboration = collaborationProjected.subscribe(() => { this.syncCollaboration() })
    }
    if (presetProjected !== undefined) {
      this.unsubscribePreset = presetProjected.subscribe(() => { void this.loadCapabilities() })
    }
    this.syncInputs()
    this.syncAdvisor()
    this.syncCollaboration()
    void this.loadCapabilities()
  }

  /**
   * Ensure the Host generation's shared advisory catalog is loaded.
   * @returns the fresh directory value.
   */
  async load(): Promise<ModelDirectoryState> {
    this.assertAvailable()
    const generation = this.capabilitiesGeneration
    await this.catalog.load()
    if (this.disposed || generation !== this.capabilitiesGeneration) return this.store.getSnapshot()
    await this.loadCapabilities()
    this.syncInputs()
    return this.store.getSnapshot()
  }

  /** Refresh controls from this exact Agent composition. */
  private async loadCapabilities(): Promise<void> {
    const generation = ++this.capabilitiesGeneration
    // A preset can remove a capability while the refreshed RPC is in flight.
    // Never leave the previous preset's controls active in the meantime.
    this.store.update((state) => {
      state.advisorAvailable = false
      state.teamAvailable = false
      state.swarmAvailable = false
    })
    try {
      const result = await this.sessions.capabilities({ sessionId: this.sessionId })
      if (this.disposed || generation !== this.capabilitiesGeneration || !result.ok) return
      const capabilities: SessionCapabilities = result.value
      this.store.update((state) => {
        state.advisorAvailable = capabilities.advisor
        state.teamAvailable = capabilities.team
        state.swarmAvailable = capabilities.swarm
      })
    } catch {
      // An unreachable Host leaves optional controls hidden until the next load.
    }
  }

  /**
   * Select the complete provider/model/reasoning selection. The Host answers
   * with the selection it normalized and installed. That value becomes the
   * shared current immediately and is held until the durable projection
   * reports it, so a switch shows the moment the call resolves rather than
   * when the push stream catches up. Failures surface on the store and return
   * with the operation so each entry can present its own failure.
   * @param selection - provider, provider-owned model id, and optional adapter-owned effort.
   * @returns the selection outcome, including the original Remote failure.
   */
  async select(selection: ModelSelection): Promise<RemoteResult<void>> {
    return this.submit(selection)
  }

  /**
   * Persist the advisor configuration for this Session only.
   * @param settings - the complete advisor switch and model configuration.
   * @returns the call outcome, including the original Remote failure.
   */
  async setAdvisorMode(settings: AdvisorSettings): Promise<RemoteResult<void>> {
    return this.updateAdvisorMode(() => settings)
  }

  /**
   * Persist this Session's Team/Swarm collaboration mode without interrupting work.
   * @param mode - requested mutually exclusive collaboration mode.
   * @returns the call outcome, including the original Remote failure.
   */
  async setCollaborationMode(mode: CollaborationMode): Promise<RemoteResult<void>> {
    this.assertAvailable()
    const generation = ++this.collaborationGeneration
    const projectionEpoch = this.collaborationProjectionEpoch
    this.store.update((state) => { state.collaborationPending = true })
    let result: Awaited<ReturnType<typeof this.sessions.setCollaborationMode>>
    try {
      result = await this.sessions.setCollaborationMode({
        sessionId: this.sessionId,
        mode,
      } satisfies SessionSetCollaborationModeRequest)
    } catch (error) {
      const remote = remoteErrorOf(error)
      result = {
        ok: false,
        error: remote ?? (error instanceof Error
          ? new RemoteError('gateway/internal', error.message, {})
          : new RemoteError('gateway/internal', String(error), {})),
      }
    }
    if (this.disposed || generation !== this.collaborationGeneration) {
      return { ok: true, value: undefined }
    }
    this.store.update((state) => { state.collaborationPending = false })
    if (!this.available()) return { ok: true, value: undefined }
    if (!result.ok) return result
    if (projectionEpoch !== this.collaborationProjectionEpoch) return { ok: true, value: undefined }
    this.confirmedCollaboration = result.value
    this.syncCollaboration()
    return { ok: true, value: undefined }
  }

  /**
   * Update the advisor configuration after earlier advisor writes settle.
   * The callback runs against the effective advisor state at execution time,
   * so a later user action always builds on the latest accepted configuration.
   * A superseded write does not report a stale failure to its caller.
   * @param update - computes the next configuration from the latest effective state.
   * @returns the latest write outcome, or success when a newer action superseded it.
   */
  updateAdvisorMode(
    update: (current: AdvisorSettings) => AdvisorSettings,
  ): Promise<RemoteResult<void>> {
    this.assertAvailable()
    const action = ++this.advisorSequence
    const epoch = this.advisorEpoch
    const operation = this.advisorQueue.then(async (): Promise<RemoteResult<void>> => {
      if (this.disposed || epoch !== this.advisorEpoch) return { ok: true, value: undefined }
      this.assertAvailable()
      const result = await this.writeAdvisorMode(update(this.store.getSnapshot().advisor))
      return action === this.advisorSequence && epoch === this.advisorEpoch
        ? result
        : { ok: true, value: undefined }
    })
    this.advisorQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  private async writeAdvisorMode(settings: AdvisorSettings): Promise<RemoteResult<void>> {
    this.assertAvailable()
    const generation = ++this.advisorGeneration
    const projectionEpoch = this.advisorProjectionEpoch
    let result: Awaited<ReturnType<typeof this.sessions.setAdvisorMode>>
    try {
      result = await this.sessions.setAdvisorMode({
        sessionId: this.sessionId,
        settings,
      } satisfies SessionSetAdvisorModeRequest)
    } catch (error) {
      // Remote methods fold transport failures into RemoteResult, while a
      // missing or disconnected carrier can still reject. Unwrap both here so
      // every caller sees the same RemoteResult contract.
      const remote = remoteErrorOf(error)
      if (remote !== undefined) return { ok: false, error: remote }
      if (error instanceof Error) {
        return {
          ok: false,
          error: new RemoteError('gateway/internal', error.message, {}),
        }
      }
      return {
        ok: false,
        error: new RemoteError('gateway/internal', String(error), {}),
      }
    }
    if (!result.ok) return result
    if (this.disposed
      || !this.available()
      || generation !== this.advisorGeneration) {
      return { ok: true, value: undefined }
    }
    if (projectionEpoch !== this.advisorProjectionEpoch) {
      return { ok: true, value: undefined }
    }
    this.confirmedAdvisor = result.value.settings
    this.syncAdvisor()
    return { ok: true, value: undefined }
  }

  private confirmedAdvisor: AdvisorSettings | undefined

  private async submit(selection: ModelSelection): Promise<RemoteResult<void>> {
    this.assertAvailable()
    const generation = ++this.generation
    const projectionEpoch = this.selectionProjectionEpoch
    this.store.update((s) => { s.status = 'selecting'; s.error = null })
    let result: Awaited<ReturnType<typeof this.sessions.selectModel>>
    try {
      result = await this.sessions.selectModel({
        sessionId: this.sessionId,
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.reasoningEffort },
      })
    } catch (error) {
      const remote = remoteErrorOf(error)
        ?? new RemoteError(
          'gateway/internal',
          error instanceof Error ? error.message : String(error),
          {},
        )
      if (this.disposed || generation !== this.generation) {
        return { ok: true, value: undefined }
      }
      this.store.update((s) => {
        s.status = 'error'
        s.error = `${remote.code}: ${remote.message}`
      })
      return { ok: false, error: remote }
    }
    if (this.disposed || generation !== this.generation) {
      return { ok: true, value: undefined }
    }
    if (!result.ok) {
      this.store.update((s) => {
        s.status = 'error'
        s.error = `${result.error.code}: ${result.error.message}`
      })
      return result
    }
    if (projectionEpoch !== this.selectionProjectionEpoch) {
      this.store.update((s) => { s.status = 'ready'; s.error = null })
      this.syncInputs()
      return { ok: true, value: undefined }
    }
    this.confirmed = { ...result.value.selected }
    this.store.update((s) => { s.status = 'ready'; s.error = null })
    this.syncInputs()
    return { ok: true, value: undefined }
  }

  /**
   * Invalidate an in-flight selection response from the previous Host generation.
   */
  resetConnected(): void {
    if (this.disposed) return
    ++this.capabilitiesGeneration
    ++this.generation
    ++this.selectionProjectionEpoch
    ++this.advisorSequence
    ++this.advisorEpoch
    ++this.advisorGeneration
    ++this.collaborationGeneration
    // Drop the settled-write chain from the previous connection. A write that
    // is still awaiting a disconnected transport must not block newer settings
    // after reconnect; late settlements are ignored by the epochs above.
    this.advisorQueue = Promise.resolve()
    this.confirmed = null
    this.confirmedAdvisor = undefined
    this.confirmedCollaboration = undefined
    this.store.update((state) => {
      state.advisorAvailable = false
      state.teamAvailable = false
      state.swarmAvailable = false
    })
    this.lastCollaborationProjection = collaborationModeProjection(this.collaborationProjected?.getSnapshot())
      ?? OFF_COLLABORATION
    this.lastAdvisorProjection = this.advisorProjected.getSnapshot() as AdvisorSettings | undefined
    this.lastSelectionProjection = modelSelectionProjection(this.projected.getSnapshot())
    this.store.update((state) => {
      if (state.status === 'selecting') state.status = 'idle'
      state.error = null
      state.collaborationPending = false
    })
    this.syncInputs()
    this.syncAdvisor()
    this.syncCollaboration()
    void this.loadCapabilities()
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true
    ++this.capabilitiesGeneration
    ++this.generation
    ++this.selectionProjectionEpoch
    ++this.advisorSequence
    ++this.advisorEpoch
    ++this.advisorGeneration
    ++this.collaborationGeneration
    this.confirmedAdvisor = undefined
    this.confirmedCollaboration = undefined
    this.confirmed = null
    this.store.update((state) => {
      state.collaboration = OFF_COLLABORATION
      state.collaborationPending = false
    })
    this.unsubscribeSelection()
    this.unsubscribeCatalog()
    this.unsubscribeAdvisor()
    this.unsubscribeCollaboration?.()
    this.unsubscribePreset?.()
  }

  private assertAvailable(): void {
    if (!this.available()) {
      throw new Error('model selection is unavailable for addressed subagent sessions')
    }
  }

  private syncInputs(): void {
    if (this.disposed) return
    const catalog = this.catalog.store.getSnapshot()
    const projected = modelSelectionProjection(this.projected.getSnapshot())
    const nextChanged = !sameSelection(
      this.lastSelectionProjection?.next ?? null,
      projected?.next ?? null,
    )
    this.lastSelectionProjection = projected
    // The durable projection is the record of what the Session will request; a
    // wire confirmation stands in only until that record reports the same route.
    if (this.confirmed !== null) {
      const caughtUp = projected !== undefined && sameSelection(projected.next, this.confirmed)
      // Only a different next-request value supersedes a local confirmation.
      // A completed request updates lastUsed while next may still name the
      // route the user just selected.
      if (caughtUp || nextChanged) this.confirmed = null
    }
    if (nextChanged) this.selectionProjectionEpoch += 1
    const confirmed = this.confirmed
    if (catalog.status !== 'ready' || catalog.value === null || projected === undefined) {
      if (confirmed !== null) {
        // The Host resolved the route before it answered, so a confirmation is
        // routable without consulting a catalog that is still loading; it
        // renders over the last good groups instead of waiting for the refresh.
        this.resolved = true
        this.store.update((state) => {
          state.current = confirmed
          state.routable = true
          state.error = null
          if (state.status !== 'selecting') state.status = 'ready'
        })
        return
      }
      if (this.resolved) {
        if (catalog.status === 'error') {
          this.store.update((state) => {
            state.status = 'error'
            state.error = catalog.error
          })
        }
        return
      }
      this.store.set({
        current: null,
        routable: null,
        groups: [],
        failures: [],
        status: catalog.status === 'error' ? 'error' : 'loading',
        error: catalog.error,
        advisor: this.store.getSnapshot().advisor,
        advisorAvailable: this.store.getSnapshot().advisorAvailable,
        collaboration: this.store.getSnapshot().collaboration,
        teamAvailable: this.store.getSnapshot().teamAvailable,
        swarmAvailable: this.store.getSnapshot().swarmAvailable,
        collaborationPending: this.store.getSnapshot().collaborationPending,
      })
      return
    }
    // The durable selection is authoritative only while its provider is still
    // served. A route left over from an earlier configuration must not surface
    // as the current model — the seat would name a provider the user never
    // configured — yet it still marks the session unroutable so the composer
    // keeps its select-a-model block instead of accepting a doomed send.
    const catalogValue = catalog.value
    const routableProviders = new Set(catalogValue.routableProviders)
    const durable = confirmed ?? projected.next ?? catalogValue.default
    const current = durable !== null && routableProviders.has(durable.provider)
      ? currentWithCatalogReasoning(durable, catalogValue.groups)
      : null
    const status = this.store.getSnapshot().status === 'selecting' ? 'selecting' : 'ready'
    this.resolved = true
    this.store.set({
      current,
      routable: durable === null ? null : current !== null,
      groups: catalogValue.groups,
      failures: catalogValue.failures,
      status,
      error: null,
      advisor: this.store.getSnapshot().advisor,
      advisorAvailable: this.store.getSnapshot().advisorAvailable,
      collaboration: this.store.getSnapshot().collaboration,
      teamAvailable: this.store.getSnapshot().teamAvailable,
      swarmAvailable: this.store.getSnapshot().swarmAvailable,
      collaborationPending: this.store.getSnapshot().collaborationPending,
    })
  }

  private syncAdvisor(): void {
    if (this.disposed) return
    const projected = this.advisorProjected.getSnapshot() as AdvisorSettings | undefined
    const changed = !sameAdvisor(this.lastAdvisorProjection, projected)
    this.lastAdvisorProjection = projected
    let caughtUp = false
    if (this.confirmedAdvisor !== undefined) {
      caughtUp = projected !== undefined && sameAdvisor(projected, this.confirmedAdvisor)
      // Either the projection echoes our accepted write, or another writer
      // changed the durable value while our confirmation was pending. Once
      // observed, the projection supersedes the local confirmation.
      if (caughtUp || changed) this.confirmedAdvisor = undefined
    }
    if (changed && !caughtUp) this.advisorProjectionEpoch += 1
    this.store.update((state) => {
      state.advisor = this.confirmedAdvisor ?? projected ?? { enabled: false }
    })
  }

  private syncCollaboration(): void {
    if (this.disposed) return
    const projected = collaborationModeProjection(this.collaborationProjected?.getSnapshot())
      ?? OFF_COLLABORATION
    const changed = !sameCollaboration(this.lastCollaborationProjection, projected)
    this.lastCollaborationProjection = projected
    let caughtUp = false
    if (this.confirmedCollaboration !== undefined) {
      caughtUp = sameCollaboration(projected, this.confirmedCollaboration)
      if (caughtUp || changed) this.confirmedCollaboration = undefined
    }
    if (changed && !caughtUp) this.collaborationProjectionEpoch += 1
    this.store.update((state) => {
      state.collaboration = this.confirmedCollaboration ?? projected
    })
  }
}

function modelSelectionProjection(value: unknown): ModelSelectionProjection | undefined {
  return value === undefined ? undefined : value as ModelSelectionProjection
}

function collaborationModeProjection(value: unknown): CollaborationModeProjection | undefined {
  return value === undefined ? undefined : value as CollaborationModeProjection
}

function sameCollaboration(
  left: CollaborationModeProjection | undefined,
  right: CollaborationModeProjection | undefined,
): boolean {
  return left === right || (left !== undefined && right !== undefined && left.mode === right.mode)
}

/**
 * Whether two selections name the same route and effort.
 * @param left - first selection, or null for none.
 * @param right - second selection, or null for none.
 * @returns true when both are null, or both name the same provider, model, and effort.
 */
function sameSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return left === right || (left !== null && right !== null
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}

/**
 * Whether two advisor configurations carry the same switch and model route.
 * @param left - first advisor configuration, or undefined for no projection.
 * @param right - second advisor configuration, or undefined for no projection.
 * @returns true when both are absent or both name the same switch and route.
 */
function sameAdvisor(left: AdvisorSettings | undefined, right: AdvisorSettings | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.enabled === right.enabled
    && left.model?.provider === right.model?.provider
    && left.model?.model === right.model?.model
    && left.model?.reasoningEffort === right.model?.reasoningEffort
}

/**
 * Drop a saved effort when the advertised model capabilities no longer accept it.
 * @param selection - routable selection from the Host.
 * @param groups - advisory catalog groups from the same Host load.
 * @returns the selection without a stale effort; unlisted routes stay unchanged.
 */
function currentWithCatalogReasoning(
  selection: ModelSelection,
  groups: readonly ModelProviderGroup[],
): ModelSelection {
  const model = groups.find(group => group.id === selection.provider)
    ?.models.find(entry => entry.id === selection.model)
  if (model === undefined || selection.reasoningEffort === undefined
    || model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort) === true) {
    return selection
  }
  return {
    provider: selection.provider,
    model: selection.model,
  }
}
