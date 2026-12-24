/** Per-session directory state and non-interrupting selection behavior. */
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@mutantcat/dsh-session/types'
import type { ModelCatalog } from '@mutantcat/dsh-api-session-controller/types'
import { RemoteError, type RemoteFailure, type TypertClientRemote } from '@mutantcat/dsh-typert-protocol'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import { ModelCatalogDirectory } from '../src/client/catalog.ts'
import { ModelDirectory } from '../src/client/directory.ts'

type SessionWire = Pick<TypertClientRemote['session'], 'selectModel' | 'setAdvisorMode' | 'capabilities'>
type SessionWireOverrides = Pick<SessionWire, 'selectModel' | 'setAdvisorMode'> & Partial<SessionWire>

const SESSION = SessionId('session-1')
const FLASH = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
const PRO = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
const MINI = { provider: 'deepseek-official', model: 'deepseek-v4-mini' }
const CATALOG: ModelCatalog = {
  default: null,
  routableProviders: ['deepseek-official'],
  groups: [{
    id: 'deepseek-official', name: 'DeepSeek',
    models: [
      { id: FLASH.model, name: 'Flash' },
      { id: PRO.model, name: 'Pro' },
    ],
  }],
  failures: [],
}

function readyCatalog(): ModelCatalogDirectory {
  const catalog = new ModelCatalogDirectory({} as never)
  catalog.store.set({ value: CATALOG, status: 'ready', error: null })
  return catalog
}

function directory(
  projected = createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH }),
  advisor = createSnapshotStore<unknown>({ enabled: false }),
  sessions: SessionWireOverrides = {
    selectModel: vi.fn(async () => ({ ok: true as const, value: { selected: PRO } })),
    setAdvisorMode: vi.fn(async () => ({
      ok: true as const, value: { settings: { enabled: true, model: PRO } },
    })),
  },
): ModelDirectory {
  return new ModelDirectory(
    {
      capabilities: vi.fn(async () => ({
        ok: true as const, value: { advisor: true, team: true, swarm: true },
      })),
      ...sessions,
      setCollaborationMode: vi.fn(async () => ({ ok: true as const, value: { mode: 'off' as const } })),
    },
    SESSION, () => true, readyCatalog(), projected, advisor,
    createSnapshotStore<unknown>('standard'),
  )
}

function failedResult(): { ok: false; error: RemoteFailure } {
  return { ok: false, error: new RemoteError('gateway/internal', 'stale failure', {}) }
}

describe('ModelDirectory', () => {
  it('loads optional controls from the exact Host Session capabilities', async () => {
    const dir = directory()
    await dir.load()
    expect(dir.store.getSnapshot()).toMatchObject({
      advisorAvailable: true,
      teamAvailable: true,
      swarmAvailable: true,
    })
  })

  it('ignores a capability response from before a connection reset', async () => {
    const pending = Promise.withResolvers<{
      ok: true
      value: { advisor: boolean; team: boolean; swarm: boolean }
    }>()
    const capabilities = vi.fn()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue({ ok: true, value: { advisor: false, team: false, swarm: false } })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode: vi.fn(),
      capabilities,
    })
    dir.resetConnected()
    pending.resolve({ ok: true, value: { advisor: true, team: true, swarm: true } })
    await vi.waitFor(() => { expect(capabilities).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().advisorAvailable).toBe(false)
      expect(dir.store.getSnapshot().teamAvailable).toBe(false)
      expect(dir.store.getSnapshot().swarmAvailable).toBe(false)
    })
    expect(dir.store.getSnapshot()).toMatchObject({
      advisorAvailable: false,
      teamAvailable: false,
      swarmAvailable: false,
    })
  })

  it('reloads capabilities for the new connection after a reset', async () => {
    const capabilities = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { advisor: true, team: true, swarm: true } })
      .mockResolvedValueOnce({ ok: true, value: { advisor: false, team: false, swarm: false } })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(), setAdvisorMode: vi.fn(), capabilities,
    })
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().advisorAvailable).toBe(true)
    })
    dir.resetConnected()
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().advisorAvailable).toBe(false)
    })
    expect(capabilities).toHaveBeenCalledTimes(2)
  })

  it('does not start a stale capability request after a reset during catalog loading', async () => {
    const capabilities = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { advisor: false, team: false, swarm: false } })
      .mockResolvedValueOnce({ ok: true, value: { advisor: true, team: true, swarm: true } })
    const catalog = readyCatalog()
    const loading = Promise.withResolvers<ModelCatalog>()
    const load = vi.spyOn(catalog, 'load').mockReturnValueOnce(loading.promise)
    const dir = new ModelDirectory(
      {
        selectModel: vi.fn(), setAdvisorMode: vi.fn(), capabilities,
        setCollaborationMode: vi.fn(),
      },
      SESSION, () => true, catalog,
      createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH }),
      createSnapshotStore<unknown>({ enabled: false }),
    )
    await vi.waitFor(() => { expect(capabilities).toHaveBeenCalledTimes(1) })
    const staleLoad = dir.load()
    dir.resetConnected()
    await vi.waitFor(() => { expect(capabilities).toHaveBeenCalledTimes(2) })
    loading.resolve(CATALOG)
    await staleLoad
    expect(capabilities).toHaveBeenCalledTimes(2)
    expect(dir.store.getSnapshot()).toMatchObject({
      advisorAvailable: true, teamAvailable: true, swarmAvailable: true,
    })
    load.mockRestore()
  })

  it('refreshes independent capabilities when the Session preset changes', async () => {
    const capabilities = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { advisor: true, team: true, swarm: true } })
      .mockResolvedValueOnce({ ok: true, value: { advisor: false, team: true, swarm: false } })
      .mockResolvedValueOnce({ ok: true, value: { advisor: true, team: false, swarm: true } })
    const preset = createSnapshotStore<unknown>('standard')
    const dir = new ModelDirectory(
      {
        selectModel: vi.fn(), setAdvisorMode: vi.fn(), capabilities,
        setCollaborationMode: vi.fn(),
      },
      SESSION, () => true, readyCatalog(),
      createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH }),
      createSnapshotStore<unknown>({ enabled: false }),
      undefined, preset,
    )
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot()).toMatchObject({
        advisorAvailable: true, teamAvailable: true, swarmAvailable: true,
      })
    })
    preset.set('team-only')
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot()).toMatchObject({
        advisorAvailable: false, teamAvailable: true, swarmAvailable: false,
      })
    })
    preset.set('swarm-only')
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot()).toMatchObject({
        advisorAvailable: true, teamAvailable: false, swarmAvailable: true,
      })
    })
    expect(capabilities).toHaveBeenCalledTimes(3)
  })

  it('submits an executor selection immediately without a second action', async () => {
    const selectModel = vi.fn(async () => ({ ok: true as const, value: { selected: PRO } }))
    const dir = directory(undefined, undefined, {
      selectModel, setAdvisorMode: vi.fn(),
    })
    const result = await dir.select(PRO)
    expect(result.ok).toBe(true)
    expect(selectModel).toHaveBeenCalledExactlyOnceWith({ sessionId: SESSION, ...PRO })
    expect(dir.store.getSnapshot().current).toEqual(PRO)
  })

  it('adopts an external model projection that supersedes a pending local confirmation', async () => {
    const projected = createSnapshotStore<unknown>({ lastUsed: PRO, next: PRO })
    const dir = directory(projected, undefined, {
      selectModel: vi.fn(async () => ({ ok: true as const, value: { selected: FLASH } })),
      setAdvisorMode: vi.fn(),
    })
    await dir.select(FLASH)
    expect(dir.store.getSnapshot().current).toEqual(FLASH)

    projected.set({ lastUsed: FLASH, next: MINI })
    expect(dir.store.getSnapshot().current).toEqual(MINI)
  })

  it('does not let a late model response overwrite an external projection update', async () => {
    const projected = createSnapshotStore<unknown>({ lastUsed: PRO, next: PRO })
    const pending = Promise.withResolvers<{ ok: true; value: { selected: typeof FLASH } }>()
    const dir = directory(projected, undefined, {
      selectModel: vi.fn(() => pending.promise),
      setAdvisorMode: vi.fn(),
    })

    const operation = dir.select(FLASH)
    await Promise.resolve()
    projected.set({ lastUsed: FLASH, next: MINI })
    pending.resolve({ ok: true, value: { selected: FLASH } })
    await operation

    expect(dir.store.getSnapshot().current).toEqual(MINI)
  })

  it('keeps a pending local confirmation when only lastUsed advances', async () => {
    const projected = createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH })
    const pending = Promise.withResolvers<{ ok: true; value: { selected: typeof PRO } }>()
    const dir = directory(projected, undefined, {
      selectModel: vi.fn(() => pending.promise),
      setAdvisorMode: vi.fn(),
    })

    const operation = dir.select(PRO)
    await Promise.resolve()
    projected.set({ lastUsed: PRO, next: FLASH })
    pending.resolve({ ok: true, value: { selected: PRO } })
    await operation

    expect(dir.store.getSnapshot().current).toEqual(PRO)
  })

  it('ignores a duplicate model projection notification while a confirmation is pending', async () => {
    const projected = createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH })
    const dir = directory(projected)
    await dir.select(PRO)
    projected.set({ lastUsed: FLASH, next: FLASH })
    expect(dir.store.getSnapshot().current).toEqual(PRO)
  })

  it('clears capability controls when a refreshed capability request fails or is rejected', async () => {
    const capabilities = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { advisor: true, team: true, swarm: true } })
      .mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
      .mockRejectedValueOnce(new Error('disconnected'))
    const preset = createSnapshotStore<unknown>('standard')
    const dir = new ModelDirectory(
      {
        selectModel: vi.fn(), setAdvisorMode: vi.fn(), capabilities,
        setCollaborationMode: vi.fn(),
      },
      SESSION, () => true, readyCatalog(),
      createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH }),
      createSnapshotStore<unknown>({ enabled: false }),
      undefined, preset,
    )
    await vi.waitFor(() => { expect(dir.store.getSnapshot().advisorAvailable).toBe(true) })
    preset.set('next')
    await vi.waitFor(() => {
      expect(capabilities).toHaveBeenCalledTimes(2)
      expect(dir.store.getSnapshot()).toMatchObject({
        advisorAvailable: false, teamAvailable: false, swarmAvailable: false,
      })
    })
    preset.set('last')
    await vi.waitFor(() => { expect(capabilities).toHaveBeenCalledTimes(3) })
    expect(dir.store.getSnapshot()).toMatchObject({
      advisorAvailable: false, teamAvailable: false, swarmAvailable: false,
    })
  })

  it('confirms advisor settings until the session projection catches up', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: false })
    const dir = directory(undefined, advisor)
    await dir.setAdvisorMode({ enabled: true, model: PRO })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
    advisor.set({ enabled: true, model: PRO })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
  })

  it('adopts an external advisor update that supersedes a pending local confirmation', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: false })
    const dir = directory(undefined, advisor)
    await dir.setAdvisorMode({ enabled: true, model: PRO })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
    advisor.set({ enabled: true, model: { ...FLASH, reasoningEffort: 'max' } })
    expect(dir.store.getSnapshot().advisor).toEqual({
      enabled: true,
      model: { ...FLASH, reasoningEffort: 'max' },
    })
  })

  it('does not let a late local response overwrite an external advisor projection update', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: false })
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const dir = directory(undefined, advisor, {
      selectModel: vi.fn(),
      setAdvisorMode: vi.fn(() => pending.promise),
    })
    const operation = dir.setAdvisorMode({ enabled: true, model: PRO })
    await Promise.resolve()
    const external = {
      enabled: true,
      model: { ...FLASH, reasoningEffort: 'max' },
    }
    advisor.set(external)

    pending.resolve({ ok: true, value: { settings: { enabled: true, model: PRO } } })
    await operation

    expect(dir.store.getSnapshot().advisor).toEqual(external)
  })

  it('ignores duplicate projection notifications while a confirmation is pending', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: false })
    const dir = directory(undefined, advisor)
    await dir.setAdvisorMode({ enabled: true, model: PRO })
    advisor.set({ enabled: false })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
    // The same stored value can be re-published without meaning another writer changed it.
    advisor.set({ enabled: false })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
  })

  it('reconciles advisor state from the current projection after a connection reset', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: false })
    const dir = directory(undefined, advisor)
    await dir.setAdvisorMode({ enabled: true, model: PRO })
    advisor.set({ enabled: false, model: FLASH })
    dir.resetConnected()
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: false, model: FLASH })
  })

  it('keeps separate advisor state in separate session directories', async () => {
    const a = directory()
    const b = directory()
    await a.setAdvisorMode({ enabled: true, model: PRO })
    expect(a.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
    expect(b.store.getSnapshot().advisor).toEqual({ enabled: false })
  })

  it('ignores a late advisor response after scope disposal', async () => {
    let resolve!: (value: { ok: true; value: { settings: { enabled: true; model: typeof PRO } } }) => void
    const pending = new Promise<{ ok: true; value: { settings: { enabled: true; model: typeof PRO } } }>((r) => { resolve = r })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(), setAdvisorMode: vi.fn(() => pending),
    })
    const operation = dir.setAdvisorMode({ enabled: true, model: PRO })
    dir.dispose()
    resolve({ ok: true, value: { settings: { enabled: true, model: PRO } } })
    await operation
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: false })
  })

  it('does not send a queued advisor write after scope disposal', async () => {
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => setAdvisorMode.mock.calls.length === 1
      ? pending.promise
      : Promise.resolve({ ok: true as const, value: { settings: payload.settings } }))
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const first = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    await vi.waitFor(() => { expect(setAdvisorMode).toHaveBeenCalledTimes(1) })
    const queued = dir.updateAdvisorMode(() => ({ enabled: true, model: PRO }))
    dir.dispose()
    pending.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })

    await expect(first).resolves.toEqual({ ok: true, value: undefined })
    await expect(queued).resolves.toEqual({ ok: true, value: undefined })
    expect(setAdvisorMode).toHaveBeenCalledTimes(1)
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: false })
  })

  it('suppresses a late advisor failure after scope disposal', async () => {
    const pending = Promise.withResolvers<{ ok: false; error: RemoteFailure }>()
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode: vi.fn(() => pending.promise),
    })

    const operation = dir.setAdvisorMode({ enabled: true, model: PRO })
    dir.dispose()
    pending.resolve(failedResult())

    await expect(operation).resolves.toEqual({ ok: true, value: undefined })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: false })
  })

  it('rejects a queued advisor write when the Session becomes unavailable', async () => {
    let available = true
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => setAdvisorMode.mock.calls.length === 1
      ? pending.promise
      : Promise.resolve({ ok: true as const, value: { settings: payload.settings } }))
    const dir = new ModelDirectory(
      {
        selectModel: vi.fn(), setAdvisorMode,
        setCollaborationMode: vi.fn(async () => ({ ok: true as const, value: { mode: 'team' as const } })),
        capabilities: vi.fn(async () => ({
          ok: true as const, value: { advisor: true, team: true, swarm: true },
        })),
      },
      SESSION,
      () => available,
      readyCatalog(),
      createSnapshotStore<unknown>({ lastUsed: FLASH, next: FLASH }),
      createSnapshotStore<unknown>({ enabled: false }),
    )

    const first = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    await vi.waitFor(() => { expect(setAdvisorMode).toHaveBeenCalledTimes(1) })
    const queued = dir.updateAdvisorMode(() => ({ enabled: true, model: PRO }))
    available = false
    pending.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })

    await expect(first).resolves.toEqual({ ok: true, value: undefined })
    await expect(queued).rejects.toThrow(/unavailable for addressed subagent/)
    expect(setAdvisorMode).toHaveBeenCalledTimes(1)
  })

  it('invalidates queued advisor writes on a connection reset', async () => {
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => setAdvisorMode.mock.calls.length === 1
      ? pending.promise
      : Promise.resolve({ ok: true as const, value: { settings: payload.settings } }))
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const first = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    await vi.waitFor(() => { expect(setAdvisorMode).toHaveBeenCalledTimes(1) })
    const queued = dir.updateAdvisorMode(() => ({ enabled: true, model: PRO }))
    dir.resetConnected()
    pending.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })

    await expect(first).resolves.toEqual({ ok: true, value: undefined })
    await expect(queued).resolves.toEqual({ ok: true, value: undefined })
    expect(setAdvisorMode).toHaveBeenCalledTimes(1)
  })

  it('sends a new advisor write after a connection reset while the previous RPC is still pending', async () => {
    const first = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => setAdvisorMode.mock.calls.length === 1
      ? first.promise
      : Promise.resolve({ ok: true as const, value: { settings: payload.settings } }))
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const stale = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    await vi.waitFor(() => { expect(setAdvisorMode).toHaveBeenCalledTimes(1) })
    dir.resetConnected()
    const fresh = dir.updateAdvisorMode(() => ({ enabled: true, model: PRO }))

    await expect(fresh).resolves.toEqual({ ok: true, value: undefined })
    expect(setAdvisorMode).toHaveBeenCalledTimes(2)
    expect(setAdvisorMode).toHaveBeenLastCalledWith({
      sessionId: SESSION,
      settings: { enabled: true, model: PRO },
    })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })

    first.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })
    await expect(stale).resolves.toEqual({ ok: true, value: undefined })
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
  })

  it('serializes advisor updates and builds each action on the latest state', async () => {
    const calls: Array<{ enabled: boolean; model?: { provider: string; model: string } }> = []
    const pending = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => {
      calls.push(payload.settings)
      return calls.length === 1 ? pending.promise : Promise.resolve({ ok: true as const, value: { settings: payload.settings } })
    })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const first = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    const second = dir.updateAdvisorMode(current => ({
      enabled: true,
      model: { ...current.model!, model: PRO.model },
    }))
    const third = dir.updateAdvisorMode(current => ({ ...current, enabled: false }))

    expect(calls).toEqual([])
    pending.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })
    const results = await Promise.all([first, second, third])

    expect(results.every(result => result.ok)).toBe(true)
    expect(calls).toEqual([
      { enabled: true, model: FLASH },
      { enabled: true, model: PRO },
      { enabled: false, model: PRO },
    ])
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: false, model: PRO })
  })

  it('suppresses a superseded failure after a newer advisor action succeeds', async () => {
    const first = Promise.withResolvers<{ ok: false; error: RemoteFailure }>()
    const setAdvisorMode = vi.fn((payload: { settings: { enabled: boolean; model?: typeof PRO } }) => {
      if (setAdvisorMode.mock.calls.length === 1) return first.promise
      return Promise.resolve({ ok: true as const, value: { settings: payload.settings } })
    })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const failed = dir.updateAdvisorMode(() => ({ enabled: true, model: FLASH }))
    const succeeded = dir.updateAdvisorMode(() => ({ enabled: true, model: PRO }))
    first.resolve(failedResult())

    await expect(failed).resolves.toEqual({ ok: true, value: undefined })
    await expect(succeeded).resolves.toEqual({ ok: true, value: undefined })
    expect(setAdvisorMode).toHaveBeenCalledTimes(2)
    expect(dir.store.getSnapshot().advisor).toEqual({ enabled: true, model: PRO })
  })

  it('keeps the later advisor write after the previous projection echo arrives mid-flight', async () => {
    const advisor = createSnapshotStore<unknown>({ enabled: true, model: PRO })
    const first = Promise.withResolvers<{
      ok: true
      value: { settings: { enabled: boolean; model?: { provider: string; model: string } } }
    }>()
    const setAdvisorMode = vi.fn((payload: {
      settings: { enabled: boolean; model?: { provider: string; model: string } }
    }) => {
      if (setAdvisorMode.mock.calls.length === 1) return first.promise
      advisor.set({
        enabled: true,
        model: { ...FLASH, reasoningEffort: 'max' },
      })
      return Promise.resolve({
        ok: true as const,
        value: { settings: payload.settings },
      })
    })
    const dir = directory(undefined, advisor, {
      selectModel: vi.fn(),
      setAdvisorMode,
    })

    const firstWrite = dir.setAdvisorMode({ enabled: true, model: FLASH })
    const secondWrite = dir.setAdvisorMode({ enabled: true, model: PRO })
    first.resolve({ ok: true, value: { settings: { enabled: true, model: FLASH } } })
    await Promise.all([firstWrite, secondWrite])

    expect(dir.store.getSnapshot().advisor).toEqual({
      enabled: true,
      model: { ...FLASH, reasoningEffort: 'max' },
    })
  })

  it('preserves structured remote failures thrown by a direct carrier call', async () => {
    const failure = new RemoteError('session/model-unavailable', 'route unavailable', {
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
    })
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(async () => { throw failure }),
      setAdvisorMode: vi.fn(async () => { throw failure }),
    })

    await expect(dir.setAdvisorMode({ enabled: true, model: PRO }))
      .resolves.toEqual({ ok: false, error: failure })
    await expect(dir.select(PRO)).resolves.toEqual({ ok: false, error: failure })
    expect(JSON.parse(JSON.stringify(failure))).toMatchObject({ name: 'RemoteError', isDSHRemoteError: true })
  })

  it('wraps non-remote carrier errors as gateway failures', async () => {
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(async () => { throw new Error('carrier disconnected') }),
      setAdvisorMode: vi.fn(async () => { throw new Error('carrier disconnected') }),
    })

    for (const result of [
      await dir.setAdvisorMode({ enabled: true, model: PRO }),
      await dir.select(PRO),
    ]) {
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'gateway/internal',
          message: 'carrier disconnected',
          details: {},
          isDSHRemoteError: true,
        },
      })
    }
  })

  it('wraps non-Error selection failures as gateway failures', async () => {
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(async () => { throw 'plain carrier failure' }),
      setAdvisorMode: vi.fn(),
    })

    await expect(dir.select(PRO)).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: 'plain carrier failure',
        details: {},
        isDSHRemoteError: true,
      },
    })
  })

  it('wraps non-Error advisor failures as gateway failures', async () => {
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(),
      setAdvisorMode: vi.fn(async () => { throw 'plain advisor failure' }),
    })

    await expect(dir.setAdvisorMode({ enabled: true, model: PRO })).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: 'plain advisor failure',
        details: {},
        isDSHRemoteError: true,
      },
    })
  })

  it('suppresses a superseded selection failure after a newer selection succeeds', async () => {
    const first = Promise.withResolvers<{ ok: false; error: RemoteFailure }>()
    const selectModel = vi.fn((request: { model: string }) => request.model === FLASH.model
      ? first.promise
      : Promise.resolve({ ok: true as const, value: { selected: PRO } }))
    const dir = directory(undefined, undefined, {
      selectModel, setAdvisorMode: vi.fn(),
    })

    const stale = dir.select(FLASH)
    const latest = dir.select(PRO)
    await expect(latest).resolves.toEqual({ ok: true, value: undefined })
    first.resolve(failedResult())

    await expect(stale).resolves.toEqual({ ok: true, value: undefined })
    expect(dir.store.getSnapshot()).toMatchObject({
      current: PRO,
      status: 'ready',
      error: null,
    })
  })

  it('suppresses a superseded selection throw after a newer selection succeeds', async () => {
    const first = Promise.withResolvers<never>()
    const selectModel = vi.fn((request: { model: string }) => request.model === FLASH.model
      ? first.promise
      : Promise.resolve({ ok: true as const, value: { selected: PRO } }))
    const dir = directory(undefined, undefined, {
      selectModel, setAdvisorMode: vi.fn(),
    })

    const stale = dir.select(FLASH)
    const latest = dir.select(PRO)
    await expect(latest).resolves.toEqual({ ok: true, value: undefined })
    first.reject(new RemoteError('gateway/internal', 'stale throw', {}))

    await expect(stale).resolves.toEqual({ ok: true, value: undefined })
    expect(dir.store.getSnapshot()).toMatchObject({
      current: PRO,
      status: 'ready',
      error: null,
    })
  })

  it('suppresses a late selection failure after scope disposal', async () => {
    const pending = Promise.withResolvers<{ ok: false; error: RemoteFailure }>()
    const dir = directory(undefined, undefined, {
      selectModel: vi.fn(() => pending.promise),
      setAdvisorMode: vi.fn(),
    })

    const selection = dir.select(PRO)
    dir.dispose()
    pending.resolve(failedResult())

    await expect(selection).resolves.toEqual({ ok: true, value: undefined })
    expect(dir.store.getSnapshot().error).toBeNull()
  })
})
