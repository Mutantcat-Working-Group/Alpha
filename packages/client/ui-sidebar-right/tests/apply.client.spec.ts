/**
 * The plugin's wiring, and its removal when the plugin goes.
 *
 * The registry and the navigation controller are real, because "provided"
 * means what those faces do; the slot, locale, frame, and resource faces are
 * recorders, because what matters here is what was handed to them — two seats
 * over one store, the guide's body under its own id, the frame reports, the
 * service binding — and that every registration is gone after dispose, which
 * is what makes a reload safe. The seats' components have their own specs.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@mutantcat/cordis'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import type { SlotRegistry } from '@mutantcat/dsh-client-ui-renderer/client'
import { LayoutController, type ILayout, type MainPanelId } from '@mutantcat/dsh-client-ui-layout/client'
import { createLayoutStore } from '@mutantcat/dsh-client-ui-layout/src/client/stores.ts'
import type { SessionId } from '@mutantcat/dsh-session/types'
import { apply, inject } from '../src/client/index.ts'
import type { GuideInjected, SidebarRightInjected } from '../src/client/index.ts'
import { apply as hostApply } from '../src/index.ts'
import { SidebarRightController } from '../src/client/service.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import type { createSidebarRightStore } from '../src/client/stores.ts'
import { RightbarSeat } from '../src/client/shell/SidebarRight.tsx'
import { RightbarRoot, type RightbarRootInjected } from '../src/client/shell/RightbarRoot.tsx'
import { ExpandButton } from '../src/client/shell/ExpandButton.tsx'
import { GuideBody } from '../src/client/tabs/guide/GuideBody.tsx'
import { GuideTitle } from '../src/client/tabs/guide/GuideTitle.tsx'
import { GUIDE_ID } from '../src/client/tabs/guide/definition.ts'
import { en, zh } from '../src/client/locales.ts'

const SESSION = 's-test' as SessionId

interface Recorded {
  name: string
  key?: string
  locale?: string
  store?: unknown
  children?: unknown
  inject?: (sessionId: SessionId) => unknown
  component: unknown
}

async function boot(frame?: ILayout) {
  const ctx = new Context()
  const registered: Recorded[] = []
  const slots = {
    inject: vi.fn((_name: string, register: Parameters<SlotRegistry['inject']>[1]) => ctx.effect(register)),
    register: vi.fn((options: Omit<Recorded, 'component'>, component: unknown) => {
      const entry: Recorded = { ...options, component }
      registered.push(entry)
      return () => { registered.splice(registered.indexOf(entry), 1) }
    }),
    entries: vi.fn((name: string) => registered.filter(entry => entry.name === name)),
    entriesOfSlot: vi.fn((name: string) => registered.filter(entry => entry.name === name)),
  }
  const dictionaries = new Map<string, unknown>()
  const locale = {
    // Copy is the dictionary's contract; the key stands in for the translation.
    bind: vi.fn(() => (key: string) => key),
    register: vi.fn((ns: string, dicts: unknown) => {
      dictionaries.set(ns, dicts)
      return () => { dictionaries.delete(ns) }
    }),
  }
  const panelInfo = createSnapshotStore<{ activePanelId: MainPanelId | null }>({ activePanelId: null })
  const openRightbar = vi.fn(frame === undefined
    ? () => {}
    : (track: boolean, fullscreen: boolean, instant?: boolean) => { frame.openRightbar(track, fullscreen, instant) })
  const closeRightbar = vi.fn(frame === undefined
    ? () => {}
    : (instant?: boolean) => { frame.closeRightbar(instant) })
  const layout: ILayout = frame ?? {
    panelInfo,
    selectPanel: vi.fn(),
    beginNavigation: vi.fn(() => new AbortController().signal),
    toggleSidebar: vi.fn(),
    openRightbar,
    closeRightbar,
  }
  const current = createSnapshotStore<{ key?: SessionId }>({})
  const resources = { pin: vi.fn<(address: string, signal: AbortSignal) => void>() }
  ctx.provide('slots', slots as never)
  ctx.provide('locale', locale as never)
  ctx.provide('layout', layout as never)
  ctx.provide('resources', resources as never)
  ctx.provide('uiSession', { adapter: { current } } as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const seat = (name: string): Recorded => {
    const entry = registered.find(candidate => candidate.name === name)
    if (entry === undefined) throw new Error(`expected a registration into ${name}`)
    return entry
  }
  const injectedOf = (entry: Recorded): unknown => {
    if (entry.inject === undefined) throw new Error(`expected ${entry.name} to inject`)
    return entry.inject(SESSION)
  }
  return {
    ctx, registered, slots, dictionaries, layout, panelInfo, current, resources, fiber, seat, injectedOf,
    openRightbar, closeRightbar,
  }
}

describe('ui-sidebar-right apply', () => {
  it('keeps the host Loader entry inert', () => {
    expect(hostApply).not.toThrow()
  })

  it('provides both faces, and registers the guide through the same two-stage path as any other type', async () => {
    const { ctx, registered, dictionaries, seat } = await boot()
    expect(ctx.sidebarRightTabs).toBeInstanceOf(SidebarRightTabRegistry)
    expect(ctx.sidebarRight).toBeInstanceOf(SidebarRightController)
    expect('adopt' in ctx.sidebarRight).toBe(false)
    expect(dictionaries.get('sidebarRight')).toEqual({ zh, en })
    const guide = ctx.sidebarRightTabs.get('guide')
    expect(guide?.id).toBe(GUIDE_ID)
    expect(guide?.priority).toBe('builtin')
    expect(guide?.title('sidebar://guide')).toBe('tab.guide.title')
    // Five registrations: the root and panel seats, the header's corner seat,
    // and the guide body and chip title under the guide implementation's id.
    // The guide draws no product copy of its own, so neither guide seat binds the dictionary.
    expect(registered.map(entry => [entry.name, entry.key, entry.locale, entry.component])).toEqual([
      ['rightbar', undefined, undefined, RightbarRoot],
      ['rightbar.session', undefined, 'sidebarRight', RightbarSeat],
      ['conversation.session.header.corner', undefined, 'sidebarRight', ExpandButton],
      ['sidebar.right.pane.tab', GUIDE_ID, undefined, GuideBody],
      ['sidebar.right.pane.tab.title', GUIDE_ID, undefined, GuideTitle],
    ])
    // The panel declares the extension seats; the guide declares its chain child.
    expect(Object.keys(seat('rightbar.session').children as object)).toEqual([
      'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'sidebar.right.tab.menu.item',
    ])
    expect(seat('sidebar.right.pane.tab').children).toMatchObject({ 'sidebar.right.tab.guide': { kind: 'chain', scope: 'session' } })
    // Both seats read one store: the button only needs to know whether the panel is expanded.
    expect(seat('rightbar.session').store).toBeDefined()
    expect(seat('conversation.session.header.corner').store).toBe(seat('rightbar.session').store)
  })

  it('reports the recorded panel of the Session that comes on screen, instantly and with no seat mounted', async () => {
    const { panelInfo, openRightbar, closeRightbar, current, fiber, seat, injectedOf, slots, registered } = await boot()
    const handle = seat('rightbar.session').store as ReturnType<typeof createSidebarRightStore>
    const instance = handle.create(SESSION)
    instance.actions.setExpanded(SESSION, true)
    expect(openRightbar).not.toHaveBeenCalled()
    expect(closeRightbar).not.toHaveBeenCalled()
    current.set({ key: SESSION })
    expect(openRightbar).toHaveBeenCalledExactlyOnceWith(true, false, true)
    // A notification that leaves the same Session on screen reports nothing.
    panelInfo.set({ activePanelId: null })
    expect(openRightbar).toHaveBeenCalledOnce()
    // A global panel leaves no Session on screen.
    panelInfo.set({ activePanelId: 'plugins' as MainPanelId })
    expect(closeRightbar).toHaveBeenCalledExactlyOnceWith(true)
    instance.actions.setMode(SESSION, 'fullscreen')
    panelInfo.set({ activePanelId: null })
    expect(openRightbar).toHaveBeenLastCalledWith(true, true, true)
    // A Session with no recorded layout shows no panel.
    current.set({ key: 's-blank' as SessionId })
    expect(closeRightbar).toHaveBeenCalledTimes(2)
    // Returning to the expanded Session reports it before any seat mounts.
    current.set({ key: SESSION })
    expect(openRightbar).toHaveBeenLastCalledWith(true, true, true)
    // Below the automatic fullscreen width, which the column reports with or without a seat, an expanded panel takes no track.
    openRightbar.mockClear()
    ;(injectedOf(seat('rightbar')) as RightbarRootInjected).reportAutoFullscreen(true)
    expect(openRightbar).toHaveBeenCalledExactlyOnceWith(false, true, false)
    // The width rule remains in force for the next arriving Session.
    openRightbar.mockClear()
    current.set({ key: 's-blank' as SessionId })
    current.set({ key: SESSION })
    expect(openRightbar).toHaveBeenCalledExactlyOnceWith(false, true, true)
    // An unchanged width rule is idempotent.
    openRightbar.mockClear()
    ;(injectedOf(seat('rightbar')) as RightbarRootInjected).reportAutoFullscreen(true)
    expect(openRightbar).not.toHaveBeenCalled()
    ;(injectedOf(seat('rightbar')) as RightbarRootInjected).reportAutoFullscreen(false)
    expect(openRightbar).toHaveBeenCalledExactlyOnceWith(true, true, false)
    // A crashed seat retires its registration for every Session: nothing would draw the recorded panel.
    panelInfo.set({ activePanelId: 'plugins' as MainPanelId })
    slots.entriesOfSlot.mockImplementation((name: string) => name === 'rightbar.session' ? [] : registered.filter(entry => entry.name === name))
    openRightbar.mockClear()
    closeRightbar.mockClear()
    panelInfo.set({ activePanelId: null })
    expect(openRightbar).not.toHaveBeenCalled()
    expect(closeRightbar.mock.calls).toEqual([[true]])
    // Unloading leaves no Session on screen.
    await fiber.dispose()
    expect(closeRightbar.mock.calls).toEqual([[true], [true]])
  })

  it('installs the on-screen Session panel in the frame store, also from that store notification', async () => {
    vi.stubGlobal('window', { innerWidth: 1440 })
    try {
      const store = createLayoutStore().create()
      const frame = new LayoutController(store.actions, () => true, {
        getSnapshot: () => store.getSnapshot().panelInfo,
        subscribe: listener => store.subscribe(listener),
      })
      const { current, seat, injectedOf } = await boot(frame)
      const handle = seat('rightbar.session').store as ReturnType<typeof createSidebarRightStore>
      handle.create(SESSION).actions.setExpanded(SESSION, true)
      current.set({ key: SESSION })
      expect(store.getSnapshot().layoutInfo).toMatchObject({ rightbarShown: true, rightbarTrack: true, rightbarInstant: true })
      // Selecting a global panel notifies the plugin from the frame store, and the plugin writes to it in that notification.
      frame.selectPanel('plugins' as MainPanelId)
      expect(store.getSnapshot()).toMatchObject({
        panelInfo: { activePanelId: 'plugins' }, layoutInfo: { rightbarShown: false, rightbarTrack: false, rightbarInstant: true },
      })
      frame.selectPanel(null)
      expect(store.getSnapshot().layoutInfo).toMatchObject({ rightbarShown: true, rightbarTrack: true, rightbarInstant: true })
      // The arriving seat repeats the report, which changes nothing; a collapse it reports afterwards eases.
      const installed = store.getSnapshot()
      const injected = injectedOf(seat('rightbar.session')) as SidebarRightInjected
      injected.syncPresentation(SESSION, { shown: true, track: true, fullscreen: false })
      expect(store.getSnapshot()).toBe(installed)
      injected.syncPresentation(SESSION, { shown: false, track: false, fullscreen: false })
      expect(store.getSnapshot().layoutInfo).toMatchObject({ rightbarShown: false, rightbarInstant: false })
      // A switch that lands during that easing drops it, although the arriving Session shows no panel either.
      current.set({ key: 's-blank' as SessionId })
      expect(store.getSnapshot().layoutInfo).toMatchObject({ rightbarShown: false, rightbarInstant: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('hands the panel seat the frame report, the service binding, the opens, the observable registry, and the Tab domain', async () => {
    const { ctx, openRightbar, closeRightbar, current, resources, seat, injectedOf } = await boot()
    const injected = injectedOf(seat('rightbar.session')) as SidebarRightInjected
    // The frame learns the composition of expanded and presentation, nothing else,
    // and only from the seat of the Session on screen.
    injected.syncPresentation(SESSION, { shown: true, track: true, fullscreen: false })
    expect(openRightbar).not.toHaveBeenCalled()
    current.set({ key: SESSION })
    closeRightbar.mockClear()
    injected.syncPresentation(SESSION, { shown: true, track: true, fullscreen: false })
    expect(openRightbar).toHaveBeenLastCalledWith(true, false)
    injected.syncPresentation(SESSION, { shown: true, track: true, fullscreen: true })
    expect(openRightbar).toHaveBeenLastCalledWith(true, true)
    injected.syncPresentation(SESSION, { shown: true, track: false, fullscreen: true })
    expect(openRightbar).toHaveBeenLastCalledWith(false, true)
    injected.syncPresentation('s-other' as SessionId, { shown: true, track: true, fullscreen: false })
    expect(openRightbar).toHaveBeenCalledTimes(3)
    injected.syncPresentation(SESSION, { shown: false, track: false, fullscreen: false })
    expect(closeRightbar.mock.calls).toEqual([[]])
    // The seat of a Session that left the screen reports after the registration; its report is dropped.
    current.set({})
    expect(closeRightbar.mock.calls).toEqual([[], [true]])
    injected.syncPresentation(SESSION, { shown: false, track: false, fullscreen: false })
    expect(closeRightbar).toHaveBeenCalledTimes(2)
    expect(openRightbar).toHaveBeenCalledTimes(3)
    // Every Session binding shares one callback, so a rebound seat neither leaves nor arrives.
    expect((injectedOf(seat('rightbar.session')) as SidebarRightInjected).syncPresentation).toBe(injected.syncPresentation)
    // The registry, observable: what the seat dispatches a kind to.
    expect(injected.hooks.tabTypes.getSnapshot().find(type => type.kind === 'guide')?.id).toBe(GUIDE_ID)
    const seen = vi.fn()
    const unsubscribe = injected.hooks.tabTypes.subscribe(seen)
    ctx.sidebarRightTabs.register({ id: 'spec/text', kind: 'text', patterns: ['dsh-resource://file/**'], title: () => 'text' })
    expect(seen).toHaveBeenCalledOnce()
    unsubscribe()
    // The binding makes the service act on this seat's session; the seat's
    // store instance is minted here from the handle the registration declared.
    const handle = seat('rightbar.session').store as ReturnType<typeof createSidebarRightStore>
    const instance = handle.create()
    instance.clearPersisted()
    const release = injected.bindService({ sessionId: SESSION, actions: instance.actions, surfaces: {}, canSplitPane: () => true })
    injected.openTab('guide', { revealIfOpened: false })
    const surface = instance.getSnapshot().bySession[SESSION]
    expect(surface?.layout.expanded).toBe(true)
    expect(Object.values(surface?.layout.tabs ?? {}).map(tab => tab.kind)).toEqual(['guide'])
    // Holding a record pins its address through the resource model.
    if (surface === undefined) throw new Error('expected a surface')
    ctx.sidebarRight.tabDomain.sync(SESSION, surface.layout)
    expect(resources.pin).toHaveBeenCalledWith('sidebar://guide', expect.any(AbortSignal))
    release()
    expect(() => { ctx.sidebarRight.toggleExpanded() }).toThrow('no session surface is mounted')
  })

  it('adopts each session\'s store instance as the runtime mints it, so a tab\'s own actions land with no seat bound', async () => {
    const { ctx, resources, seat } = await boot()
    const handle = seat('rightbar.session').store as ReturnType<typeof createSidebarRightStore>
    // Both seats declare the same wrapped handle, so either minting adopts.
    expect(seat('conversation.session.header.corner').store).toBe(handle)
    const instance = handle.create(SESSION)
    instance.actions.open(SESSION)
    // The first expansion seeds the guide; a second tab beside it makes it closable.
    instance.actions.setExpanded(SESSION, true)
    instance.actions.openContent(SESSION, { kind: 'text', contentId: 'dsh-resource://file/session/s/a.txt', title: 'a' }, () => {})
    const guide = Object.values(instance.getSnapshot().bySession[SESSION]?.layout.tabs ?? {}).find(tab => tab.kind === 'guide')
    if (guide === undefined) throw new Error('expected the seeded guide')
    // Held and pinned from the store's own commit: no seat synced anything.
    const occurrence = ctx.sidebarRight.tabDomain.occurrence(SESSION, guide)
    expect(resources.pin).toHaveBeenCalledWith('sidebar://guide', occurrence.signal)
    occurrence.tabActions.close()
    expect(instance.getSnapshot().bySession[SESSION]?.layout.tabs[guide.id]).toBeUndefined()
    expect(occurrence.signal.aborted).toBe(true)
    expect(ctx.sidebarRight.openTabs.getSnapshot().length).toBeGreaterThan(0)
    instance.clearPersisted()
    expect(ctx.sidebarRight.openTabs.getSnapshot()).toEqual([])
  })

  it('hands the guide body the registry\'s entry boxes, observable', async () => {
    const { ctx, seat, injectedOf } = await boot()
    const { hooks: { guideEntries } } = injectedOf(seat('sidebar.right.pane.tab')) as GuideInjected
    expect(guideEntries.getSnapshot()).toEqual([])
    const seen = vi.fn()
    guideEntries.subscribe(seen)
    ctx.sidebarRightTabs.register({
      id: 'spec/files',
      kind: 'files',
      title: () => 'Files',
      guide: [{ id: 'default', order: 10, title: () => 'Files' }],
    })
    expect(seen).toHaveBeenCalledOnce()
    expect(guideEntries.getSnapshot().map(entry => entry.kind)).toEqual(['files'])
  })

  it('takes every registration and both faces back when disposed, aborting the open records, so a reload registers again', async () => {
    const { ctx, registered, dictionaries, fiber, seat, injectedOf } = await boot()
    const injected = injectedOf(seat('rightbar.session')) as SidebarRightInjected
    const handle = seat('rightbar.session').store as ReturnType<typeof createSidebarRightStore>
    // Minted under the session key, so the instance is adopted and the teardown releases it.
    const instance = handle.create(SESSION)
    injected.bindService({ sessionId: SESSION, actions: instance.actions, surfaces: {}, canSplitPane: () => true })
    injected.openTab('guide')
    const surface = instance.getSnapshot().bySession[SESSION]
    const guide = Object.values(surface?.layout.tabs ?? {})[0]
    if (guide === undefined) throw new Error('expected the guide tab')
    const { signal, tabActions } = ctx.sidebarRight.tabDomain.occurrence(SESSION, guide)
    await fiber.dispose()
    expect(signal.aborted).toBe(true)
    // The adoption went with the plugin: a late action from the dead occurrence changes nothing.
    tabActions.close()
    expect(instance.getSnapshot().bySession[SESSION]?.layout.tabs[guide.id]).toBeDefined()
    expect(ctx.get('sidebarRight')).toBeUndefined()
    expect(ctx.get('sidebarRightTabs')).toBeUndefined()
    expect(registered).toEqual([])
    expect(dictionaries.size).toBe(0)
    await ctx.plugin({ inject: [...inject], apply }).await()
    expect(ctx.sidebarRightTabs.get('guide')?.id).toBe(GUIDE_ID)
    expect(registered).toHaveLength(5)
  })
})
