// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@mutantcat/dsh-session/types'
import type { TabId } from '@mutantcat/dsh-client-ui-dockkit'
import type { IConversation } from '@mutantcat/dsh-client-ui-conversation/client'
import { createBrowserControllers } from '../src/client/browser/BrowserController.ts'
import type {
  BrowserDocumentEvent,
  BrowserDocumentMoveRequest,
  BrowserDocumentOpenRequest,
  ComponentPickerResult,
} from '../src/client/browser/BrowserController.ts'
import type { BrowserFrameState } from '../src/client/browser/BrowserFrame.ts'
import { createBrowserStore } from '../src/client/browser/store.ts'
import type { BrowserBodyProps } from '../src/client/view/BrowserBody.tsx'
import { BrowserBody, WEB_BROWSER_SANDBOX } from '../src/client/view/BrowserBody.tsx'
import { zh } from '../src/client/locales.ts'

const SESSION = 'session' as SessionId

interface PickerRequest {
  readonly requestId: string
  readonly key: string
  readonly url: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function pickerBridge() {
  const listeners = new Set<(result: ComponentPickerResult) => void>()
  const start = vi.fn<(request: PickerRequest) => Promise<void>>(() => Promise.resolve())
  const cancel = vi.fn<(requestId: string) => Promise<void>>(() => Promise.resolve())
  return {
    bridge: {
      startComponentPicker: (request: PickerRequest) => start(request),
      cancelComponentPicker: (requestId: string) => cancel(requestId),
      onComponentPicker: (listener: (result: ComponentPickerResult) => void) => {
        listeners.add(listener)
        return Promise.resolve(() => { listeners.delete(listener) })
      },
    },
    start,
    cancel,
  }
}

function documentBridge() {
  const listeners = new Set<(event: BrowserDocumentEvent) => void>()
  const open = vi.fn<(request: BrowserDocumentOpenRequest) => Promise<void>>(() => Promise.resolve())
  const move = vi.fn<(request: BrowserDocumentMoveRequest) => Promise<void>>(() => Promise.resolve())
  const close = vi.fn<(key: string) => Promise<void>>(() => Promise.resolve())
  const setVisible = vi.fn<(visible: boolean) => Promise<void>>(() => Promise.resolve())
  return {
    bridge: {
      openBrowserDocument: (request: BrowserDocumentOpenRequest) => open(request),
      moveBrowserDocument: (request: BrowserDocumentMoveRequest) => move(request),
      closeBrowserDocument: (key: string) => close(key),
      onBrowserDocument: (listener: (event: BrowserDocumentEvent) => void) => {
        listeners.add(listener)
        return Promise.resolve(() => { listeners.delete(listener) })
      },
      setBrowserDocumentsVisible: (visible: boolean) => setVisible(visible),
    },
    open,
    move,
    close,
    setVisible,
    emit: (event: BrowserDocumentEvent) => { for (const listener of listeners) listener(event) },
  }
}

/** jsdom reports zero-sized geometry for every element, so carriers need a measured rectangle. */
function stubRect(x = 10, y = 20, width = 300, height = 200): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x, y, width, height,
    top: y, left: x, right: x + width, bottom: y + height, toJSON: () => ({}),
  })
}

/** jsdom reports a zero-sized iframe rectangle the controller rejects. */
function stubIframeRect(): void {
  vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 10, y: 20, width: 300, height: 200,
    top: 20, left: 10, right: 310, bottom: 220, toJSON: () => ({}),
  })
}
const TAB = 'tab' as TabId
const lifetimes = new Set<AbortController>()
let mountSequence = 0

function hookOf<T>(store: { subscribe(listener: () => void): () => void; getSnapshot(): T }) {
  return function useSelector<S>(select: (state: T) => S): S {
    return select(useSyncExternalStore(
      listener => store.subscribe(listener),
      () => store.getSnapshot(),
    ))
  }
}

const absentFrame = {
  subscribe: (_listener: () => void): (() => void) => () => {},
  getSnapshot: (): BrowserFrameState | undefined => undefined,
}

function mountBrowser(navigation?: { readonly url?: string }, desktop?: unknown) {
  const store = createBrowserStore().create(`browser-body-test-${String(++mountSequence)}`)
  const lifetime = new AbortController()
  lifetimes.add(lifetime)
  if (desktop !== undefined) (globalThis as { dshDesktopBoot?: unknown }).dshDesktopBoot = desktop
  const conversation = { attachTextDocument: vi.fn(() => true) } as unknown as IConversation
  const injected = createBrowserControllers(store.actions, SESSION, conversation)
  const { keyedHooks, ...commands } = injected
  const props = {
    sessionId: SESSION,
    useSessions: vi.fn(),
    useResource: vi.fn(),
    useWorkspaces: vi.fn(),
    usePanelInfo: vi.fn(),
    useSessionPendingInteraction: vi.fn(),
    useTabInfo: () => ({
      sidebar: { expanded: true, fullscreen: false }, panel: { id: 'pane' },
      tab: {
        id: TAB, kind: 'browser', title: 'Browser', contentId: 'sidebar://browser/1', visible: true,
        navigation: { address: 'sidebar://browser/1', params: navigation, revision: 0 },
        signal: lifetime.signal,
        actions: { openResource: vi.fn(), openTab: vi.fn(), close: vi.fn() },
      },
    }),
    useStore: hookOf(store),
    actions: store.actions,
    t: (key: keyof typeof zh, params?: Record<string, unknown>) => params === undefined
      ? zh[key] : zh[key].replace('{message}', String(params.message)),
    ...commands,
    useBrowserFrame: (key: string) => {
      const frame = keyedHooks.browserFrame(key) ?? absentFrame
      return useSyncExternalStore(frame.subscribe, frame.getSnapshot)
    },
  } as unknown as BrowserBodyProps
  const renderBody = () => render(<BrowserBody {...props} />)
  return {
    view: renderBody(), remount: renderBody, store, lifetime, injected,
  }
}

afterEach(() => {
  cleanup()
  for (const lifetime of lifetimes) lifetime.abort()
  lifetimes.clear()
  localStorage.clear()
  delete (globalThis as { dshDesktopBoot?: unknown }).dshDesktopBoot
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('BrowserBody', () => {
  it('routes address input to the controller and renders parser failures', async () => {
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.getByRole('alert').textContent).toBe(zh['error.protocol']) })
    expect(input).toHaveProperty('value', 'javascript:alert(1)')
    expect(mounted.view.container.querySelector('iframe')).toBeNull()
    fireEvent.change(input, { target: { value: 'file:///work/index.html' } })
    fireEvent.submit(input.closest('form')!)
    expect(mounted.view.getByRole('alert').textContent).toBe(zh['error.protocol'])
  })

  it('renders HTTPS in the fixed sandbox and follows controller history', async () => {
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'example.com/one' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })
    expect(input).toHaveProperty('value', 'https://example.com/one')
    let frame = mounted.view.container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe('https://example.com/one')
    expect(frame.getAttribute('sandbox')).toBe(WEB_BROWSER_SANDBOX)
    expect(frame.getAttribute('allow')).toBeNull()
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    const disableSandbox = mounted.view.getByRole('button', { name: zh['sandbox.disable'] })
    const protectedMark = disableSandbox.querySelector('svg path:last-child')?.getAttribute('d')
    fireEvent.click(disableSandbox)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('sandbox')).toBeNull() })
    expect(mounted.view.getByRole('status').textContent).toBe(zh['sandbox.warning'])
    const enableSandbox = mounted.view.getByRole('button', { name: zh['sandbox.enable'] })
    expect(enableSandbox.querySelector('svg path:last-child')?.getAttribute('d')).not.toBe(protectedMark)
    fireEvent.click(enableSandbox)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('sandbox')).toBe(WEB_BROWSER_SANDBOX) })
    expect(mounted.view.getByRole('button', { name: zh['sandbox.disable'] }).querySelector('svg path:last-child')?.getAttribute('d')).toBe(protectedMark)

    fireEvent.change(input, { target: { value: 'https://example.com/two' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://example.com/two') })
    fireEvent.click(mounted.view.getByRole('button', { name: zh.back }))
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://example.com/one') })
    expect(input).toHaveProperty('value', 'https://example.com/one')
    frame = mounted.view.container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe('https://example.com/one')
    expect(mounted.store.getSnapshot().byTab[TAB]?.index).toBe(0)
    fireEvent.click(mounted.view.getByRole('button', { name: zh.forward }))
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://example.com/two') })
    expect(input).toHaveProperty('value', 'https://example.com/two')

    const beforeReload = mounted.store.getSnapshot().byTab[TAB]!.request!.revision
    fireEvent.click(mounted.view.getByRole('button', { name: zh.reload }))
    expect(mounted.store.getSnapshot().byTab[TAB]!.request?.revision).toBe(beforeReload + 1)
    fireEvent.submit(input.closest('form')!)
    expect(mounted.store.getSnapshot().byTab[TAB]!.request?.revision).toBe(beforeReload + 2)
  })

  it('marks later frame loads unknown and limits unsafe toolbar actions', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'https://example.com/one' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })
    fireEvent.change(input, { target: { value: 'https://example.com/two' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://example.com/two') })
    const frame = mounted.view.container.querySelector('iframe')!
    const revision = mounted.store.getSnapshot().byTab[TAB]!.request!.revision

    fireEvent.load(frame)
    expect(mounted.store.getSnapshot().byTab[TAB]?.navigation).toEqual({ status: 'known', revision })
    expect(mounted.view.getByRole('button', { name: zh.back })).toHaveProperty('disabled', false)
    fireEvent.load(frame)
    expect(mounted.store.getSnapshot().byTab[TAB]?.navigation).toEqual({ status: 'unknown', revision })
    expect(mounted.view.getByText(zh['address.changed'])).toBeDefined()
    expect(mounted.view.getByRole('button', { name: zh.back })).toHaveProperty('disabled', true)
    expect(mounted.view.getByRole('button', { name: zh.forward })).toHaveProperty('disabled', true)
    expect(mounted.view.getByRole('button', { name: zh.external })).toHaveProperty('disabled', true)
    expect(mounted.view.getByRole('button', { name: zh.reload })).toHaveProperty('disabled', false)
    fireEvent.click(mounted.view.getByRole('button', { name: zh.external }))
    expect(open).not.toHaveBeenCalled()

    fireEvent.click(mounted.view.getByRole('button', { name: zh.reload }))
    expect(mounted.store.getSnapshot().byTab[TAB]?.navigation).toEqual({ status: 'loading', revision: revision + 1 })
  })

  it('shows a best-effort iframe error notice until the next controlled load', async () => {
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'https://example.com/one' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })
    const failedRevision = mounted.store.getSnapshot().byTab[TAB]!.request!.revision

    act(() => { mounted.injected.reportLoadFailed(TAB, failedRevision) })
    expect(mounted.injected.keyedHooks.browserFrame(TAB)?.getSnapshot().loadFailed).toBe(true)
    await waitFor(() => { expect(mounted.view.getByText(zh['web.loadFailed'])).toBeDefined() })
    fireEvent.click(mounted.view.getByRole('button', { name: zh.reload }))
    await waitFor(() => { expect(mounted.view.queryByText(zh['web.loadFailed'])).toBeNull() })
    act(() => { mounted.injected.reportLoadFailed(TAB, failedRevision) })
    expect(mounted.view.queryByText(zh['web.loadFailed'])).toBeNull()
  })

  it('loads loopback under the default sandbox and keeps it across sandbox changes', async () => {
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'http://localhost:5173/' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('http://localhost:5173/') })
    expect(mounted.view.container.querySelector('iframe')?.getAttribute('sandbox')).toBe(WEB_BROWSER_SANDBOX)

    fireEvent.click(mounted.view.getByRole('button', { name: zh['sandbox.disable'] }))
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('sandbox')).toBeNull() })
    fireEvent.click(mounted.view.getByRole('button', { name: zh['sandbox.enable'] }))
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('sandbox')).toBe(WEB_BROWSER_SANDBOX) })
    expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('http://localhost:5173/')
  })

  it('opens known Web targets externally and consumes an initial typed navigation', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const mounted = mountBrowser({ url: 'https://initial.example/path' })
    const input = mounted.view.getByRole('textbox') as HTMLInputElement
    await waitFor(() => { expect(input.value).toBe('https://initial.example/path') })
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })
    fireEvent.click(mounted.view.getByRole('button', { name: zh.external }))
    expect(open).toHaveBeenCalledWith('https://initial.example/path', '_blank', 'noopener,noreferrer')
  })

  it('keeps a rejected initial URL in the address input for editing', async () => {
    const mounted = mountBrowser({ url: 'file:/work/index.html' })
    const input = mounted.view.getByRole('textbox')
    await waitFor(() => { expect(mounted.view.getByRole('alert').textContent).toBe(zh['error.protocol']) })
    expect(input).toHaveProperty('value', 'file:/work/index.html')
    expect(mounted.view.container.querySelector('iframe')).toBeNull()
  })

  it('reloads the latest controlled URL instead of replaying the initial URL after remount', async () => {
    const mounted = mountBrowser({ url: 'https://initial.example/path' })
    const input = mounted.view.getByRole('textbox')
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://initial.example/path') })
    fireEvent.change(input, { target: { value: 'https://latest.example/path' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')?.getAttribute('src')).toBe('https://latest.example/path') })

    mounted.view.unmount()
    const remounted = mounted.remount()
    await waitFor(() => { expect(remounted.container.querySelector('iframe')?.getAttribute('src')).toBe('https://latest.example/path') })
    expect(remounted.getByRole('textbox')).toHaveProperty('value', 'https://latest.example/path')
    expect(mounted.store.getSnapshot().byTab[TAB]?.entries.at(-1)?.url).toBe('https://latest.example/path')
  })

  it('disables component picking in a plain browser without the Desktop shell', async () => {
    const mounted = mountBrowser()
    const input = mounted.view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'https://example.com/one' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })

    const button = mounted.view.getByRole('button', { name: zh['picker.unavailable'] })
    expect(button).toHaveProperty('disabled', true)
    expect(button.getAttribute('aria-pressed')).toBe('false')
  })

  it('starts and stops component picking through the Desktop shell', async () => {
    stubIframeRect()
    const picker = pickerBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, picker.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })

    const button = mounted.view.getByRole('button', { name: zh['picker.start'] })
    expect(button).toHaveProperty('disabled', false)
    fireEvent.click(button)
    await waitFor(() => { expect(picker.start).toHaveBeenCalledOnce() })
    expect(picker.start.mock.calls[0]![0]).toMatchObject({
      key: 'tab',
      url: 'https://example.com/one', x: 10, y: 20, width: 300, height: 200,
    })
    await waitFor(() => {
      expect(mounted.view.getByRole('button', { name: zh['picker.stop'] }).getAttribute('aria-pressed')).toBe('true')
    })

    fireEvent.click(mounted.view.getByRole('button', { name: zh['picker.stop'] }))
    await waitFor(() => {
      expect(picker.cancel).toHaveBeenCalledWith(picker.start.mock.calls[0]![0].requestId)
      expect(mounted.view.getByRole('button', { name: zh['picker.start'] })).toBeDefined()
    })
  })

  it('does nothing when the Browser iframe has no measurable rectangle', async () => {
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue(undefined as unknown as DOMRect)
    const picker = pickerBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, picker.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })

    fireEvent.click(mounted.view.getByRole('button', { name: zh['picker.start'] }))
    expect(picker.start).not.toHaveBeenCalled()
    expect(mounted.view.getByRole('button', { name: zh['picker.start'] })).toBeDefined()
  })

  it('shows a picker failure notice raised by the controller', async () => {
    stubIframeRect()
    const picker = pickerBridge()
    picker.start.mockRejectedValueOnce(new Error('native picker failed'))
    const mounted = mountBrowser({ url: 'https://example.com/one' }, picker.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })

    fireEvent.click(mounted.view.getByRole('button', { name: zh['picker.start'] }))
    await waitFor(() => { expect(mounted.view.getByText(zh['picker.failed'])).toBeDefined() })
  })

  it('renders the native carrier instead of the iframe when the Desktop shell is present', async () => {
    stubRect()
    const carrier = documentBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('[data-sidebar-browser-carrier]')).not.toBeNull() })

    expect(mounted.view.container.querySelector('iframe')).toBeNull()
    await waitFor(() => { expect(carrier.open).toHaveBeenCalledOnce() })
    expect(carrier.open.mock.calls[0]![0]).toMatchObject({
      key: carrier.open.mock.calls[0]![0].key, url: 'https://example.com/one', x: 10, y: 20, width: 300, height: 200,
    })

    const sandbox = mounted.view.getByRole('button', { name: zh['sandbox.native'] })
    expect(sandbox).toHaveProperty('disabled', true)
    expect(mounted.view.queryByText(zh['sandbox.warning'])).toBeNull()
  })

  it('opens the native carrier once the carrier element becomes measurable', async () => {
    const carrier = documentBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('[data-sidebar-browser-carrier]')).not.toBeNull() })
    // The pane is still laying out, so the carrier has no rectangle to report yet.
    expect(carrier.open).not.toHaveBeenCalled()

    stubRect()
    await waitFor(() => { expect(carrier.open).toHaveBeenCalledOnce() })
    expect(carrier.open.mock.calls[0]![0]).toMatchObject({
      key: carrier.open.mock.calls[0]![0].key, url: 'https://example.com/one', x: 10, y: 20, width: 300, height: 200,
    })
  })

  it('moves and closes the native carrier as the sidebar geometry changes', async () => {
    stubRect()
    const carrier = documentBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(carrier.open).toHaveBeenCalledOnce() })

    stubRect(10, 20, 420, 200)
    await waitFor(() => { expect(carrier.move).toHaveBeenCalledOnce() })
    expect(carrier.move.mock.calls[0]![0]).toMatchObject({ key: carrier.open.mock.calls[0]![0].key, x: 10, y: 20, width: 420, height: 200 })

    mounted.view.unmount()
    expect(carrier.close).toHaveBeenCalledWith(carrier.open.mock.calls[0]![0].key)
  })

  it('repositions the native carrier when the sidebar only moves it', async () => {
    stubRect()
    const carrier = documentBridge()
    mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(carrier.open).toHaveBeenCalledOnce() })

    // The sidebar slides on a transform, which moves the carrier without resizing it.
    stubRect(10, 64, 300, 200)
    await waitFor(() => { expect(carrier.move).toHaveBeenCalledOnce() })
    expect(carrier.move.mock.calls[0]![0]).toMatchObject({ key: carrier.open.mock.calls[0]![0].key, x: 10, y: 64, width: 300, height: 200 })

    // An unchanged rectangle costs no further shell traffic.
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    expect(carrier.move).toHaveBeenCalledOnce()
  })

  it('returns the document to the iframe when the native carrier refuses it', async () => {
    stubRect()
    const carrier = documentBridge()
    carrier.open.mockRejectedValueOnce(new Error('carrier refused'))
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('iframe')).not.toBeNull() })

    expect(mounted.view.container.querySelector('[data-sidebar-browser-carrier]')).toBeNull()
    expect(carrier.close).toHaveBeenCalledWith(carrier.open.mock.calls[0]![0].key)
  })

  it('keeps the native carrier closed when its rectangle has no area', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10, y: 20, width: 300, height: 0,
      top: 20, left: 10, right: 310, bottom: 20, toJSON: () => ({}),
    })
    const carrier = documentBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(mounted.view.container.querySelector('[data-sidebar-browser-carrier]')).not.toBeNull() })
    // Let the frame loop measure the collapsed carrier before asserting it opened nothing.
    await new Promise((resolve) => { setTimeout(resolve, 60) })

    expect(carrier.open).not.toHaveBeenCalled()
    expect(carrier.move).not.toHaveBeenCalled()
  })

  it('follows a page navigation in the address input while its draft is unsubmitted', async () => {
    stubRect()
    const carrier = documentBridge()
    const mounted = mountBrowser({ url: 'https://example.com/one' }, carrier.bridge)
    await waitFor(() => { expect(carrier.open).toHaveBeenCalledOnce() })
    const key = carrier.open.mock.calls[0]![0].key
    const input = mounted.view.getByRole('textbox') as HTMLInputElement
    await act(async () => {
      carrier.emit({ key, status: 'loaded', url: 'https://example.com/one' })
    })

    // The typed text belongs to the URL it was typed over, so it stays put.
    fireEvent.change(input, { target: { value: 'https://example.com/three' } })
    expect(input).toHaveProperty('value', 'https://example.com/three')

    // The page navigating on its own replaces that URL, and the address box follows it.
    await act(async () => {
      carrier.emit({ key, status: 'loaded', url: 'https://example.com/two' })
    })
    expect(mounted.store.getSnapshot().byTab[TAB]?.entries.at(-1)?.url).toBe('https://example.com/two')
    expect(input).toHaveProperty('value', 'https://example.com/two')
    expect(carrier.open).toHaveBeenCalledOnce()
    expect(carrier.close).not.toHaveBeenCalled()
  })
})
