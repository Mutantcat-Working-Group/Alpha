/**
 * ui-model-selection browser half on a real cordis Context with fake command/slots/
 * connection faces and real session scopes: the plugin mounts ModelDirectoryResolver
 * as `models`, the /model contribution and the conversation.input.model
 * seat both register, and BOTH entries resolve the SAME per-session
 * directory through the service — a selection submitted through the seat's
 * inject face is the current the popup's next options pass marks active
 * (and the reverse), the one-shared-state contract of the dual entry.
 * Scope disposal drops the directory (HMR safety).
 */
import { Context } from '@mutantcat/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@mutantcat/dsh-api-session-controller/client'
import type { SessionId } from '@mutantcat/dsh-session/types'
import { LocaleRuntime } from '@mutantcat/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@mutantcat/dsh-client-store'
import { RemoteError, TestRemote } from '@mutantcat/dsh-client-test-runtime'
import type { RemoteResult } from '@mutantcat/dsh-typert-protocol'
import type { AdvisorSettings } from '@mutantcat/dsh-advisor-mode/types'
import type { SessionCapabilities } from '@mutantcat/dsh-api-session-controller/types'
import type {
  ModelProviderGroup, ModelSelection, ModelSelectionProjection,
} from '@mutantcat/dsh-api-session-controller/types'
import type { CommandContribution, PopupSelectSpec, SelectOption } from '@mutantcat/dsh-client-ui-commands/client'
import type { ModelSelectInjected } from '../src/client/slots.ts'
import { apply, inject } from '../src/client/index.ts'
import * as host from '../src/index.ts'
import { zh } from '../src/client/locales.ts'

const sid = (k: string): SessionId => k as SessionId

const GROUPS = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash',
      description: 'Fast, efficient, and economical; suited to focused, routine, or parallel tasks.',
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      description: 'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
  ],
}, {
  id: 'external',
  name: 'External Provider',
  models: [{
    id: 'deepseek-v4-flash',
    name: 'External Flash',
    description: 'Provider-authored description.',
  }],
}]

/** Boot the plugin over fake faces + a stateful fake host (current moves on selectModel). */
async function bench(
  locale: 'zh' | 'en' = 'zh',
  options: { catalogGate?: Promise<void>; capabilities?: SessionCapabilities } = {},
) {
  const ctx = new Context()
  const visibleSession = createSnapshotStore<{ key: SessionId | undefined }>({ key: sid('s1') })
  ctx.provide('uiSession', {
    adapter: {
      current: {
        getSnapshot: () => visibleSession.getSnapshot(),
        subscribe: (listener: () => void) => visibleSession.subscribe(listener),
      },
    },
  } as never)
  let defaultSelection: ModelSelection | null = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  let selected = defaultSelection
  let catalogGroups: readonly ModelProviderGroup[] = GROUPS
  const calls = { models: 0, select: 0 }
  const projections = new Map<SessionId, SnapshotStore<ModelSelectionProjection | undefined>>()
  const advisors = new Map<SessionId, SnapshotStore<AdvisorSettings>>()
  const presets = new Map<SessionId, SnapshotStore<string | null>>()
  const capabilitiesBySession = new Map<SessionId, SessionCapabilities>()
  // Whether the Host reports an adapter for the current route; the composer
  // block follows this, never catalog membership.
  let routable = true
  let selectionFailure: RemoteError<'session/writer-held'> | undefined
  const subagentRefreshes: Array<{
    parentSessionId: SessionId
    resolve: () => void
    reject: (error: Error) => void
  }> = []
  // The push stream's projection frame can lag or never arrive; the seat must
  // still land the switch the Host accepted over the wire.
  let silentProjection = false
  const sessionRemote = {
    capabilities: async (_payload: { sessionId: SessionId }) => ({
      ok: true as const,
      value: capabilitiesBySession.get(_payload.sessionId)
        ?? options.capabilities ?? { advisor: true, team: true, swarm: true },
    }),
    setAdvisorMode: (
      payload: { sessionId: SessionId; settings: AdvisorSettings },
    ): Promise<RemoteResult<{ settings: AdvisorSettings }>> => {
      advisors.get(payload.sessionId)?.set(payload.settings)
      return Promise.resolve({ ok: true as const, value: { settings: payload.settings } })
    },
    modelCatalog: () => {
      calls.models += 1
      if (options.catalogGate !== undefined) {
        return options.catalogGate.then(() => ({
          ok: true as const,
          value: {
            default: defaultSelection,
            routableProviders: routable ? catalogGroups.map(group => group.id) : [],
            groups: catalogGroups,
            failures: [],
          },
        }))
      }
      return Promise.resolve({
        ok: true as const,
        value: {
          default: defaultSelection,
          routableProviders: routable ? catalogGroups.map(group => group.id) : [],
          groups: catalogGroups,
          failures: [],
        },
      })
    },
    selectModel: (payload: { sessionId: SessionId; provider: string; model: string; reasoningEffort?: string }) => {
      calls.select += 1
      if (selectionFailure !== undefined) return Promise.resolve({ ok: false as const, error: selectionFailure })
      selected = {
        provider: payload.provider,
        model: payload.model,
        ...payload.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: payload.reasoningEffort },
      }
      if (!silentProjection) {
        projections.get(payload.sessionId)?.set({ lastUsed: null, next: selected })
      }
      return Promise.resolve({ ok: true as const, value: { selected } })
    },
  }
  const remote = Object.assign(new TestRemote(ctx), { session: sessionRemote })
  ctx.reflect.provide('remote.session', sessionRemote)
  const blocks = new Map<SessionId, { reason: string } | undefined>()
  ctx.provide('conversation', {
    blocks: {
      set: (id: SessionId, block: { reason: string } | undefined) => { blocks.set(id, block) },
    },
  })
  let contribution: CommandContribution | undefined
  ctx.provide('commandUi', {
    register(c: CommandContribution) {
      contribution = c
      return () => { contribution = undefined }
    },
  })
  const seats = new Map<string, {
    inject: ((sessionId: SessionId) => ModelSelectInjected) | undefined
    locale: string | undefined
  }>()
  let advisorRow: { inject?: () => {
    setAdvisorMode: (enabled: boolean) => void
    fail: (error: string) => void
    dispose?: () => void
  } } | undefined
  const advisorErrors: string[] = []
  const advisorActions = {
    setAdvisorMode: () => {},
    fail: (error: string) => { advisorErrors.push(error) },
    sync: vi.fn(),
  }
  ctx.provide('slots', {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(options: {
      name: string
      locale?: string
      inject?: ((sessionId: SessionId) => ModelSelectInjected) | (() => typeof advisorActions)
    }) {
      if (options.name === 'settings.session.item') {
        advisorRow = {
          inject: () => (options.inject as (actions: typeof advisorActions) => typeof advisorActions)(advisorActions),
        }
        return () => { advisorRow = undefined; advisorErrors.length = 0 }
      }
      seats.set(options.name, {
        inject: options.inject as ((sessionId: SessionId) => ModelSelectInjected) | undefined,
        locale: options.locale,
      })
      return () => { seats.delete(options.name) }
    },
  })
  const localeRuntime = new LocaleRuntime(ctx)
  // There is no jsdom `window` in this lane, so browser-language detection
  // never runs. Each bench states the locale its assertions require.
  localeRuntime.setLocale(locale)
  ctx.provide('locale', localeRuntime)
  const scopes = new Map<SessionId, Context>()
  const bindings = new Map<SessionId, {
    sessionId: SessionId
    session: {
      sessionId: SessionId
      projections: { faceOf: (key: string) => SnapshotStore<unknown> }
      getSnapshot: () => { running: boolean }
      subscribe: () => () => void
    }
    ctx: Context
  }>()
  const addressed = new Set<SessionId>()
  const listStore = createSnapshotStore<{ phase: 'refreshing' | 'ready' }>({ phase: 'ready' })
  ctx.provide('sessions', {
    list: listStore,
    scope: (id: SessionId) => scopes.get(id),
    binding: (id: SessionId) => bindings.get(id),
    subagentAddress: (id: SessionId) => addressed.has(id)
      ? { parentSessionId: sid('parent'), childSessionId: id, mode: 'continuable' as const }
      : undefined,
    refreshSubagents: vi.fn((parentSessionId: SessionId) => new Promise<void>((resolve, reject) => {
      subagentRefreshes.push({ parentSessionId, resolve, reject })
    })),
  })
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  await ctx.plugin(function probe() {}).await()
  const mint = (key: string) => {
    const id = sid(key)
    const handle = createScope(ctx, id)
    scopes.set(id, handle.ctx)
    const projection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    })
    projections.set(id, projection)
    const advisor = createSnapshotStore<AdvisorSettings>({ enabled: false })
    advisors.set(id, advisor)
    const preset = createSnapshotStore<string | null>('standard')
    presets.set(id, preset)
    const binding = {
      sessionId: id,
      // The directory reads the Session's run state to decide whether a
      // durable selection is still waiting for the next step; this bench never
      // runs a turn.
      session: {
        sessionId: id,
        projections: { faceOf: (key: string) => key === 'advisorMode' ? advisor : key === 'agentPreset' ? preset : projection },
        getSnapshot: () => ({ running: false }),
        subscribe: () => () => {},
      },
      ctx: handle.ctx,
    }
    bindings.set(id, binding)
    handle.ctx.effect(() => () => {
      if (bindings.get(id) === binding) bindings.delete(id)
    })
    return handle
  }
  const replaceBinding = (key: string, enabled: boolean): { readonly sessionId: SessionId } => {
    const id = sid(key)
    const handle = createScope(ctx, id)
    scopes.set(id, handle.ctx)
    const projection = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    })
    projections.set(id, projection)
    const advisor = createSnapshotStore<AdvisorSettings>({ enabled })
    advisors.set(id, advisor)
    const binding = {
      sessionId: id,
      session: {
        sessionId: id,
        projections: { faceOf: (key: string) => key === 'advisorMode' ? advisor : projection },
        getSnapshot: () => ({ running: false }),
        subscribe: () => () => {},
      },
      ctx: handle.ctx,
    }
    bindings.set(id, binding)
    return binding
  }
  const refreshVisibleSession = (): void => {
    visibleSession.set({ key: visibleSession.getSnapshot().key })
  }
  const refreshList = (): void => {
    listStore.set({ phase: 'refreshing' })
    listStore.set({ phase: 'ready' })
  }
  return {
    ctx, fiber, mint, calls, remote,
    advisorErrors,
    advisorRow: () => advisorRow,
    advisorSync: advisorActions.sync,
    setVisibleSession: (key: string) => { visibleSession.set({ key: sid(key) }) },
    refreshVisibleSession,
    replaceBinding,
    setAdvisorProjection: (key: string, settings: AdvisorSettings) => { advisors.get(sid(key))?.set(settings) },
    advisorMode: (enabled: boolean) => { advisorRow!.inject!().setAdvisorMode(enabled) },
    setCapabilities: (sessionId: SessionId, value: SessionCapabilities) => {
      capabilitiesBySession.set(sessionId, value)
    },
    setPreset: (key: string, value: string) => { presets.get(sid(key))?.set(value) },
    contribution: () => contribution!,
    popup: (): PopupSelectSpec => {
      const ui = contribution!.ui
      if (ui.kind !== 'popupSelect') throw new Error('expected the popupSelect kind')
      return ui
    },
    seat: () => seats.get('conversation.input.model')!,
    hostCurrent: () => selected,
    rejectSelection: () => {
      selectionFailure = new RemoteError('session/writer-held', 'writer held', { sessionId: sid('owned') })
    },
    setHostCurrent: (selection: ModelSelection | null) => { defaultSelection = selection },
    setCatalogGroups: (groups: readonly ModelProviderGroup[]) => { catalogGroups = groups },
    setProjected: (id: SessionId, value: ModelSelectionProjection) => { projections.get(id)?.set(value) },
    advisorFor: (id: SessionId) => advisors.get(id)!,
    address: (id: SessionId) => {
      addressed.add(id)
      listStore.set({ phase: 'ready' })
    },
    refreshList,
    subagentRefreshes,
    setRoutable: (next: boolean) => { routable = next },
    silenceProjection: () => { silentProjection = true },
    blockOf: (key: string) => blocks.get(sid(key)),
  }
}

const projection = (id: string) => ({ sessionId: sid(id) })

describe('ui-model-selection dual entry', () => {
  it('keeps the host plugin apply face required by the Cordis loader', () => {
    expect(host.apply).toBeTypeOf('function')
  })

  it('enables advisor mode atomically from the executor model and disables without changing it', async () => {
    const b = await bench()
    b.mint('s1')
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('s1')).store.getSnapshot().current)
        .toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    })
    b.advisorMode(true)
    await vi.waitFor(() => {
      expect(b.advisorFor(sid('s1')).getSnapshot()).toEqual({
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })
    })
    b.advisorMode(false)
    await vi.waitFor(() => {
      expect(b.advisorFor(sid('s1')).getSnapshot()).toEqual({
        enabled: false,
        model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })
    })
  })

  it('does not publish a partial enable when the session write fails', async () => {
    const b = await bench()
    b.mint('s1')
    b.remote.session.setAdvisorMode = vi.fn().mockRejectedValueOnce(new Error('write failed'))
    b.advisorMode(true)
    await vi.waitFor(() => { expect(b.advisorErrors).toEqual(['gateway/internal: write failed']) })
    expect(b.advisorFor(sid('s1')).getSnapshot()).toEqual({ enabled: false })
  })

  it('does not surface a write failure on a different session', async () => {
    const b = await bench()
    b.mint('s1')
    b.mint('s2')
    b.setVisibleSession('s1')
    b.advisorRow()!.inject!()
    const pending = Promise.withResolvers<RemoteResult<{ settings: AdvisorSettings }>>()
    b.remote.session.setAdvisorMode = vi.fn(() => pending.promise)

    b.advisorMode(true)
    await vi.waitFor(() => { expect(b.remote.session.setAdvisorMode).toHaveBeenCalledOnce() })
    b.setVisibleSession('s2')
    pending.resolve({
      ok: false,
      error: new RemoteError('gateway/internal', 'late session failure', {}),
    })

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(b.advisorErrors).toEqual([])
  })

  it('isolates advisor configuration between conversations', async () => {
    const b = await bench()
    b.mint('a')
    b.mint('b')
    b.mint('s1')
    const a = b.seat().inject!(sid('a'))
    const c = b.seat().inject!(sid('b'))
    b.advisorFor(sid('a')).set({ enabled: true })
    b.advisorFor(sid('b')).set({ enabled: true })
    await a.setAdvisorModel({ provider: 'magpie', model: 'gpt-6.3-astra' })
    await c.setAdvisorModel({ provider: 'mutantcat', model: 'super' })
    expect(a.directory.getSnapshot().advisor.model?.model).toBe('gpt-6.3-astra')
    expect(c.directory.getSnapshot().advisor.model?.model).toBe('super')
    b.advisorFor(sid('a')).set({ enabled: false, model: { provider: 'magpie', model: 'gpt-6.3-astra' } })
    expect(a.directory.getSnapshot().advisor.enabled).toBe(false)
    expect(c.directory.getSnapshot().advisor.enabled).toBe(true)
  })

  it('refreshes optional controls after an empty Session changes preset', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        advisorAvailable: true, teamAvailable: true, swarmAvailable: true,
      })
    })
    b.setCapabilities(sid('s1'), { advisor: false, team: false, swarm: false })
    b.setPreset('s1', 'minimal')
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        advisorAvailable: false, teamAvailable: false, swarmAvailable: false,
      })
    })
    b.setCapabilities(sid('s1'), { advisor: true, team: true, swarm: true })
    b.setPreset('s1', 'standard')
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        advisorAvailable: true, teamAvailable: true, swarmAvailable: true,
      })
    })
  })

  it('keeps the settings row subscribed to each newly visible conversation', async () => {
    const b = await bench()
    b.mint('s1')
    b.mint('a')
    b.mint('b')
    b.setVisibleSession('a')
    b.advisorFor(sid('a')).set({ enabled: false })
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('a')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorRow()).toBeDefined()
    b.advisorRow()!.inject!()
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))
    const afterInject = b.advisorSync.mock.calls.length

    b.advisorFor(sid('b')).set({ enabled: true })
    // Changing a hidden Session's projection must not disturb the visible row.
    expect(b.advisorSync).toHaveBeenCalledTimes(afterInject)
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))

    b.setVisibleSession('b')
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('b')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorSync).toHaveBeenLastCalledWith(true, true, expect.any(Number))
    expect(b.ctx.modelDirectories.directoryFor(sid('b')).store.getSnapshot().advisor.enabled).toBe(true)
    const afterSwitch = b.advisorSync.mock.calls.length

    b.advisorFor(sid('a')).set({ enabled: true, model: { provider: 'a', model: 'advisor' } })
    expect(b.advisorSync).toHaveBeenCalledTimes(afterSwitch)

    b.advisorFor(sid('b')).set({ enabled: false })
    await vi.waitFor(() => {
      expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))
      expect(b.advisorSync).toHaveBeenCalledTimes(afterSwitch + 1)
    })

    // Switching back re-subscribes the new directory and reflects its latest state.
    b.setVisibleSession('a')
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('a')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorSync).toHaveBeenLastCalledWith(true, true, expect.any(Number))
    b.advisorFor(sid('a')).set({ enabled: false })
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))
  })

  it('syncs the settings row to the initial visible session without waiting for a switch', async () => {
    const b = await bench()
    b.mint('s1')
    b.advisorFor(sid('s1')).set({ enabled: true })
    b.setVisibleSession('s1')
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('s1')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorRow()).toBeDefined()
    b.advisorRow()!.inject!()
    expect(b.advisorSync).toHaveBeenLastCalledWith(true, true, expect.any(Number))
  })

  it('rechecks the visible session when its binding appears later or is replaced', async () => {
    const b = await bench()
    b.setVisibleSession('late')
    expect(b.advisorRow()).toBeDefined()
    b.advisorRow()!.inject!()
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, false, expect.any(Number))

    // The visible id arrives before its SessionBinding exists.
    b.mint('late')
    b.advisorFor(sid('late')).set({ enabled: true })
    b.refreshVisibleSession()
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('late')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorSync).toHaveBeenLastCalledWith(true, true, expect.any(Number))

    // A recreated binding resolves a fresh directory that must be subscribed.
    b.replaceBinding('late', false)
    b.refreshVisibleSession()
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('late')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))
    b.setAdvisorProjection('late', { enabled: true })
    expect(b.advisorSync).toHaveBeenLastCalledWith(true, true, expect.any(Number))
  })

  it('surfaces structured advisor write failures and leaves the stored state unchanged', async () => {
    const b = await bench()
    b.mint('s1')
    b.remote.session.setAdvisorMode = vi.fn().mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('session/model-unavailable', 'advisor route unavailable', {
        provider: 'mutantcat',
        model: 'super',
      }),
    })
    b.advisorMode(true)
    await vi.waitFor(() => {
      expect(b.advisorErrors).toEqual(['session/model-unavailable: advisor route unavailable'])
    })
    expect(b.advisorFor(sid('s1')).getSnapshot()).toEqual({ enabled: false })
  })

  it('disables the advisor row for an addressed subagent without creating a directory', async () => {
    const b = await bench()
    b.mint('child')
    b.address(sid('child'))
    const directoryFor = vi.spyOn(b.ctx.modelDirectories, 'directoryFor')
    b.setVisibleSession('child')
    b.advisorRow()!.inject!()
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, false, expect.any(Number))
    expect(directoryFor).not.toHaveBeenCalled()
  })

  it('retries a failed subagent catalog refresh on the next Session-list refresh', async () => {
    const b = await bench()
    b.mint('child')
    b.address(sid('child'))
    b.setVisibleSession('child')
    expect(b.subagentRefreshes).toHaveLength(1)

    b.subagentRefreshes[0]!.reject(new Error('temporary catalog failure'))
    await Promise.resolve()
    b.refreshList()
    expect(b.subagentRefreshes).toHaveLength(2)

    b.subagentRefreshes[1]!.resolve()
    await Promise.resolve()
    b.refreshList()
    expect(b.subagentRefreshes).toHaveLength(2)
  })

  it('stops following a visible Session when it becomes an addressed subagent', async () => {
    const b = await bench()
    b.mint('s1')
    b.refreshVisibleSession()
    await vi.waitFor(() => {
      expect(b.ctx.modelDirectories.directoryFor(sid('s1')).store.getSnapshot().advisorAvailable).toBe(true)
    })
    b.advisorRow()!.inject!()
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, true, expect.any(Number))

    b.address(sid('s1'))
    expect(b.advisorSync).toHaveBeenLastCalledWith(false, false, expect.any(Number))
    const synced = b.advisorSync.mock.calls.length
    b.setAdvisorProjection('s1', { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } })
    expect(b.advisorSync).toHaveBeenCalledTimes(synced)
  })

  it('rejects an advisor write when the visible Session becomes unavailable before it runs', async () => {
    const b = await bench()
    b.mint('s1')
    b.refreshVisibleSession()
    b.advisorRow()!.inject!()
    const writes = vi.fn(b.remote.session.setAdvisorMode)
    b.remote.session.setAdvisorMode = writes

    b.address(sid('s1'))
    b.advisorMode(true)

    await vi.waitFor(() => {
      expect(b.advisorErrors).toEqual([zh['advisor.unavailable']])
    })
    expect(writes).not.toHaveBeenCalled()
  })

  it('rechecks availability when a queued advisor write reaches execution', async () => {
    const b = await bench()
    b.mint('s1')
    b.refreshVisibleSession()
    b.advisorRow()!.inject!()
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: AdvisorSettings }
    }>()
    const firstSetting: AdvisorSettings = {
      enabled: true,
      model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }
    const writes = vi.fn(() => pending.promise)
    b.remote.session.setAdvisorMode = writes

    b.advisorMode(true)
    await vi.waitFor(() => { expect(writes).toHaveBeenCalledTimes(1) })
    b.advisorMode(false)
    b.address(sid('s1'))
    pending.resolve({ ok: true, value: { settings: firstSetting } })

    await vi.waitFor(() => {
      expect(b.advisorErrors).toEqual([zh['advisor.unavailable']])
    })
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('waits for the catalog before seeding the advisor from the executor', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench('zh', { catalogGate: gate.promise })
    b.mint('s1')
    b.refreshVisibleSession()
    b.advisorRow()!.inject!()
    expect(b.ctx.modelDirectories.directoryFor(sid('s1')).store.getSnapshot().current).toBeNull()

    b.advisorMode(true)
    await expect.poll(() => b.advisorErrors).toEqual([])
    gate.resolve(undefined)

    await vi.waitFor(() => {
      expect(b.advisorFor(sid('s1')).getSnapshot()).toEqual({
        enabled: true,
        model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })
    })
  })

  it('rejects an advisor model write after its Session becomes addressed', async () => {
    const b = await bench()
    b.mint('s1')
    b.refreshVisibleSession()
    const face = b.seat().inject!(sid('s1'))
    const writes = vi.spyOn(b.remote.session, 'setAdvisorMode')

    b.address(sid('s1'))
    await expect(face.setAdvisorModel({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
    })).rejects.toThrow(/unavailable for addressed subagent/)
    expect(writes).not.toHaveBeenCalled()
  })

  it('carries writer contention to the model seat and localizes the command failure', async () => {
    const b = await bench()
    b.mint('owned')
    const input = projection('owned')
    const options = await b.popup().options(input, new AbortController().signal)
    b.rejectSelection()
    await expect(b.popup().onSelect(options[0]!, input)).rejects.toThrow(zh['error.sessionInUse'])
    expect(b.ctx.modelDirectories.directoryFor(sid('owned')).store.getSnapshot()).toMatchObject({
      status: 'error', error: 'session/writer-held: writer held',
    })
  })

  it('registers the /model contribution and the composer model seat', async () => {
    const b = await bench()
    expect(b.contribution().name).toBe('model')
    expect(b.contribution().ui.kind).toBe('popupSelect')
    expect(b.seat().inject).toBeTypeOf('function')
    // Copy rides the standard locale seat.
    expect(b.seat().locale).toBe('model')
  })

  it('localizes built-in descriptions and preserves external provider descriptions', async () => {
    const b = await bench()
    b.mint('s1')
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    expect(options.map((o: SelectOption) => o.label)).toEqual([
      'DeepSeek-V4-Flash', 'DeepSeek-V4-Pro', 'External Flash',
    ])
    expect(options[0]).toMatchObject({
      active: true,
      detail: 'DeepSeek · 快速、高效且经济；适合目标明确、常规或并行任务。',
    })
    expect(options[1]?.detail)
      .toBe('DeepSeek · 更强的自主编码、知识与复杂推理能力；适合复杂或质量优先的任务，但成本更高。')
    expect(options[2]?.detail).toBe('External Provider · Provider-authored description.')
    expect(options[1]?.active).toBeUndefined()
  })

  it('keeps built-in descriptions unchanged in English', async () => {
    const b = await bench('en')
    b.mint('s1')
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    expect(options[0]?.detail)
      .toBe('DeepSeek · Fast, efficient, and economical; suited to focused, routine, or parallel tasks.')
    expect(options[1]?.detail)
      .toBe('DeepSeek · Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.')
  })

  it('a seat selection is the current the popup marks active next — one shared state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    // Switch through the SEAT entry.
    expect(await seatFace.select({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })).toEqual({ ok: true, value: undefined })
    expect(b.hostCurrent()).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    expect(seatFace.directory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    // The POPUP's next options pass reflects it without a seat-side reload.
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    expect(options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')).toMatchObject({ active: true })
  })

  it('a popup selection lands on the seat store — the reverse direction of the same state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    const options = await b.popup().options(projection('s1'), new AbortController().signal)
    const pro = options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')!
    await b.popup().onSelect(pro, projection('s1'))
    expect(seatFace.directory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'high',
    })
  })

  it('both entries share one directory instance per session, isolated across sessions', async () => {
    const b = await bench()
    b.mint('a')
    b.mint('b')
    const faceA = b.seat().inject!(sid('a'))
    const faceA2 = b.seat().inject!(sid('a'))
    const faceB = b.seat().inject!(sid('b'))
    expect(faceA.directory).toBe(faceA2.directory)
    expect(faceA.directory).not.toBe(faceB.directory)
    // The service face resolves the same instance the seat inject handed out.
    expect(b.ctx.modelDirectories.directoryFor(sid('a')).store).toBe(faceA.directory)
    await Promise.all([
      b.popup().options(projection('a'), new AbortController().signal),
      b.popup().options(projection('b'), new AbortController().signal),
    ])
    expect(b.calls.models).toBe(1)
  })

  it('keeps the durable projected selection while the eager catalog reconnects', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    b.setHostCurrent({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })

    b.ctx.emit('connection/reset')
    expect(face.directory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      status: 'ready',
    })
    face.load()
    expect(face.directory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      status: 'ready',
    })
  })

  it('keeps the last complete view while a refreshed catalog catches up with projection', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    face.load()
    expect(face.directory.getSnapshot().current?.model).toBe('deepseek-v4-flash')

    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    b.setProjected(sid('s1'), {
      lastUsed: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      next: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    })
    expect(face.directory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      status: 'ready',
    })

    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
        status: 'ready',
      })
    })
  })

  it('reloads the catalog only when the seat requests explicit refresh', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    face.load()
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({ status: 'ready' })
    })
    const calls = b.calls.models

    face.load()
    await Promise.resolve()
    expect(b.calls.models).toBe(calls)

    face.load(true)
    await vi.waitFor(() => { expect(b.calls.models).toBe(calls + 1) })
  })

  it('scope disposal drops the directory; a reborn scope gets a fresh one', async () => {
    const b = await bench()
    const first = b.mint('s1')
    const face1 = b.seat().inject!(sid('s1'))
    await first.fiber.dispose()
    b.mint('s1')
    const face2 = b.seat().inject!(sid('s1'))
    expect(face2.directory).not.toBe(face1.directory)
  })

  it('blocks the composer only once the Host reports the route unservable', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))

    // Before the first load nothing is known. `null` is not `false`: a slow
    // or unreachable Host must never lock a working composer.
    expect(b.blockOf('s1')).toBeUndefined()
    face.load()
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.models).toBe(1)

    b.setRoutable(false)
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')?.reason).toBe(zh['blocked.composer'])
    expect(b.calls.models).toBe(2)

    // Recovering clears it without a reload of the surface.
    b.setRoutable(true)
    b.remote.emit('llm/adapters-updated', [])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(b.calls.models).toBe(3)
  })

  it('never blocks on catalog membership alone', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    // A model the route serves but no longer advertises: the seat prompts for
    // a selection, the composer stays usable. Blocking here would break a
    // supported configuration (a narrowed `models` list over a live route).
    b.setHostCurrent({ provider: 'deepseek-official', model: 'unlisted' })
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    await vi.waitFor(() => {
      const snapshot = face.directory.getSnapshot()
      expect(snapshot.groups.flatMap(group => group.models.map(model => model.id))).not.toContain('unlisted')
      expect(snapshot.current).toEqual({ provider: 'deepseek-official', model: 'unlisted' })
      expect(snapshot.routable).toBe(true)
    })
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('clears a projected reasoning effort when its model no longer advertises reasoning', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    b.setCatalogGroups([{
      id: 'mutantcat',
      name: 'Mutantcat',
      models: [{ id: 'super', name: 'Super' }],
    }])
    b.setHostCurrent({ provider: 'mutantcat', model: 'super', reasoningEffort: 'high' })
    b.setProjected(sid('s1'), {
      lastUsed: null,
      next: { provider: 'mutantcat', model: 'super', reasoningEffort: 'high' },
    })
    b.setRoutable(true)
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])

    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({
        current: { provider: 'mutantcat', model: 'super' },
        routable: true,
        status: 'ready',
      })
    })
  })

  it('drops a stale projected selection whose provider no adapter serves', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    face.load()
    await vi.waitFor(() => { expect(face.directory.getSnapshot().current).not.toBeNull() })

    // A route left over from an earlier configuration must not render as the
    // current model, yet the session stays unroutable so the composer blocks.
    b.setProjected(sid('s1'), {
      lastUsed: null,
      next: { provider: 'retired-provider', model: 'retired-model' },
    })
    expect(face.directory.getSnapshot()).toMatchObject({ current: null, routable: false })
    expect(b.blockOf('s1')?.reason).toBe(zh['blocked.composer'])
  })

  it('lands a confirmed switch on the seat before the durable projection frame', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    b.setProjected(sid('s1'), {
      lastUsed: null,
      next: { provider: 'retired-provider', model: 'retired-model' },
    })
    face.load()
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({ current: null, routable: false })
    })
    expect(b.blockOf('s1')?.reason).toBe(zh['blocked.composer'])

    // The Host accepts the switch but its projection push never lands. The
    // wire answer alone has to reach the seat and unblock the composer, or a
    // lagging stream leaves the click looking inert.
    b.silenceProjection()
    await expect(face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
      .resolves.toEqual({ ok: true, value: undefined })
    expect(face.directory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      routable: true,
      status: 'ready',
    })
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('drops a stale deployment default whose provider no adapter serves', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    b.setHostCurrent({ provider: 'retired-provider', model: 'retired-model' })
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({ current: null, routable: false })
    })
    expect(b.blockOf('s1')?.reason).toBe(zh['blocked.composer'])
  })

  it('reports no durable selection at all as unknown, not blocked', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    b.setHostCurrent(null)
    b.remote.emit('settings/document-updated', ['llm-deepseek', 1])
    await vi.waitFor(() => {
      expect(face.directory.getSnapshot()).toMatchObject({ current: null, routable: null })
    })
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('clears its block when the session scope goes', async () => {
    const b = await bench()
    const scope = b.mint('s1')
    b.setRoutable(false)
    const face = b.seat().inject!(sid('s1'))
    face.load()
    b.remote.emit('llm/adapters-updated', [])
    await vi.waitFor(() => { expect(b.blockOf('s1')).toBeDefined() })

    await scope.fiber.dispose()
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('an unknown session fails loud at the seat inject', async () => {
    const b = await bench()
    expect(() => b.seat().inject!(sid('ghost'))).toThrow(/resolved no scope/)
  })

  it('withholds both model entries from addressed subagent sessions without Agent-bound RPCs', async () => {
    const b = await bench()
    b.mint('child')
    b.address(sid('child'))

    expect(b.contribution().available(projection('child'))).toBe(false)
    await expect(b.popup().options(
      projection('child'),
      new AbortController().signal,
    )).rejects.toThrow(/unavailable for addressed subagent/)

    const face = b.seat().inject!(sid('child'))
    expect(face.hooks.available.getSnapshot()).toBe(false)
    face.load()
    await expect(face.select({ provider: 'deepseek', model: 'deepseek-v4-pro' })).resolves.toBeUndefined()
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).load())
      .rejects.toThrow(/unavailable for addressed subagent/)
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).select({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })).rejects.toThrow(/unavailable for addressed subagent/)
    b.ctx.emit('connection/reset')
    await Promise.resolve()
    expect(b.calls).toEqual({ models: 2, select: 0 })
  })

  it('revokes seat availability immediately when a session becomes addressed', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    expect(face.hooks.available.getSnapshot()).toBe(true)

    b.address(sid('s1'))
    expect(face.hooks.available.getSnapshot()).toBe(false)
    await expect(face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
      .resolves.toBeUndefined()
    await expect(face.setAdvisorModel({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
      .rejects.toThrow(/unavailable for addressed subagent/)
    expect(b.calls.select).toBe(0)
  })
})
