/** Regression coverage for the native Browser document's main-thread URL reporting. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(resolve(import.meta.dirname, '../src-tauri/src/lib.rs'), 'utf8')
const permissions = readFileSync(resolve(import.meta.dirname, '../src-tauri/permissions/browser-document.toml'), 'utf8')
const webview = readFileSync(resolve(import.meta.dirname, '../src-tauri/src/browser_webview.rs'), 'utf8')
const marker = 'const BROWSER_DOCUMENT_URL_SCRIPT: &str = r#"'
const script = source.slice(source.indexOf(marker) + marker.length, source.indexOf('"#;', source.indexOf(marker)))

interface ReportHarness {
  readonly reports: string[]
  readonly dispatch: (name: string) => void
  readonly document: {
    title: string
    documentElement: {
      append: (frame: { src: string; remove: () => void }) => void
    }
    createElement: () => { hidden: boolean; src: string; remove: () => void }
  }
  readonly location: { href: string }
  readonly globalThis: Record<string, unknown>
  readonly history: {
    pushState: (_state: unknown, _title: unknown, url?: string | URL | null) => void
    replaceState: (_state: unknown, _title: unknown, url?: string | URL | null) => void
  }
  readonly addEventListener: (name: string, listener: () => void) => void
}

function harness(): ReportHarness {
  const reports: string[] = []
  const listeners = new Map<string, () => void>()
  const document = {
    title: 'Original page title',
    documentElement: {
      append: (frame: { src: string; remove: () => void }) => {
        reports.push(frame.src)
        frame.remove()
      },
    },
    createElement: () => ({ hidden: false, src: '', remove: () => {} }),
  }
  const context = {
    window: { self: {}, top: {} },
    document,
    location: { href: 'https://example.test/first' },
    history: {
      pushState: (_state: unknown, _title: unknown, url?: string | URL | null) => {
        if (url !== undefined && url !== null) context.location.href = String(url)
      },
      replaceState: (_state: unknown, _title: unknown, url?: string | URL | null) => {
        if (url !== undefined && url !== null) context.location.href = String(url)
      },
    },
    addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    setTimeout: () => 0,
    globalThis: {} as Record<string, unknown>,
  }
  context.window.self = context.window
  context.window.top = context.window
  runInNewContext(script, context)
  return Object.assign(context, {
    reports,
    dispatch: (name: string) => listeners.get(name)?.(),
  })
}

describe('native Browser URL reporting', () => {
  it('never polls native URL or scale-factor getters from a worker', () => {
    expect(webview).not.toContain('webview.url()')
    expect(webview).not.toContain('observe_url')
    expect(webview).not.toContain('window.scale_factor()')
    expect(webview).toContain('let callback = move |native: PlatformWebview|')
    expect(webview).toContain('let _ = callback_send.send(origin);')
    expect(webview).not.toContain('let origin = origin.unwrap_or')
    expect(source).toContain('WindowEvent::ScaleFactorChanged { scale_factor, .. }')
    expect(source).toContain('window_scale_factor(&app),')
    expect(source).toContain('browser_webview::viewport_origin(&app),')
  })

  it('cancels private reports and emits them as loaded URL updates', () => {
    expect(source).toContain('if url.scheme() == BROWSER_DOCUMENT_URL_SCHEME {')
    const handler = source.indexOf('async fn open_browser_document(')
    const report = source.slice(
      source.indexOf('if url.scheme() == BROWSER_DOCUMENT_URL_SCHEME {', handler),
      source.indexOf('if !is_component_picker_navigation(url)', handler),
    )
    expect(report).toContain('emit_browser_document_url(&handle, &key, url);')
    expect(report).toContain('return false;')
    const emit = source.slice(
      source.indexOf('fn emit_browser_document_url('),
      source.indexOf('/// Report one intercepted component-picker navigation'),
    )
    expect(emit).toContain('status: "loaded"')
  })

  it('reports the initial URL, history changes, and fragments without changing the title', () => {
    const page = harness()
    expect(page.reports).toEqual([
      'alpha-browser-document:report?url=' + encodeURIComponent('https://example.test/first'),
    ])
    page.history.pushState({}, '', '/second?query=1')
    page.history.replaceState({}, '', '/second?query=2#part')
    page.dispatch('popstate')
    page.location.href = 'https://example.test/second?query=2#other'
    page.dispatch('hashchange')
    expect(page.reports).toHaveLength(5)
    expect(page.document.title).toBe('Original page title')
    expect(page.globalThis.__ALPHA_BROWSER_URL_REPORTER__).toBeTypeOf('function')
  })
})

describe('native Browser visibility bridge', () => {
  it('exposes setBrowserDocumentsVisible and invokes the native command', async () => {
    const boot = /const BOOT_BRIDGE: &str = r#"([\s\S]*?)"#;/u.exec(source)?.[1]
    expect(boot).toBeTypeOf('string')
    const invoke = vi.fn(async () => undefined)
    const context = {
      globalThis: {} as Record<string, unknown>,
      Promise,
    }
    context.globalThis.Promise = Promise
    context.globalThis.__TAURI__ = { core: { invoke } }
    Object.assign(context.globalThis, {
      self: context.globalThis,
      top: context.globalThis,
      addEventListener: vi.fn(),
    })
    runInNewContext(boot!, context)
    const bridge = context.globalThis.dshDesktopBoot as {
      setBrowserDocumentsVisible: (visible: boolean) => Promise<void>
    }
    await bridge.setBrowserDocumentsVisible(false)
    expect(invoke).toHaveBeenCalledWith('set_browser_documents_visible', { visible: false })

    context.globalThis.__TAURI__ = undefined
    await expect(bridge.setBrowserDocumentsVisible(true)).rejects.toThrow('native browser document unavailable')
  })

  it('declares and registers the visibility command', () => {
    expect(permissions).toContain('"set_browser_documents_visible"')
    expect(permissions).toContain('show, and hide native Browser document webviews')
    expect(source).toContain('hidden: bool,')
    expect(source).toContain('fn set_browser_documents_visible(')
    expect(source).toMatch(/set_browser_documents_visible\s*,?\s*\]\)/u)
  })

  it('reconciles documents opened during a visibility transition', () => {
    const open = source.slice(
      source.indexOf('async fn open_browser_document('),
      source.indexOf('/// Show or hide every live Browser document'),
    )
    const preHide = open.indexOf('if initially_hidden {')
    const addChild = open.lastIndexOf('let webview = browser_webview::add_child(')
    const insert = open.lastIndexOf('registry.documents.insert(request.key.clone(), webview.clone());')
    const reconcile = open.indexOf('if hidden != initially_hidden {')
    expect(addChild).toBeGreaterThan(-1)
    expect(preHide).toBeGreaterThan(addChild)
    expect(insert).toBeGreaterThan(preHide)
    expect(reconcile).toBeGreaterThan(insert)
    expect(open).toContain('let hidden = registry.hidden;')
    expect(open).toContain('if hidden { webview.hide() } else { webview.show() }')
    expect(open).toContain('browser document: could not hide the newly opened document')
    expect(open).toContain('let _ = webview.close();')
  })

  it('updates every live document and returns the first visibility error after all are handled', () => {
    const setVisible = source.slice(
      source.indexOf('fn set_browser_documents_visible('),
      source.indexOf('/// Read the last scale factor'),
    )
    expect(setVisible).toContain('let mut first_error = None;')
    expect(setVisible).toContain('for webview in webviews {')
    expect(setVisible).toContain('if first_error.is_none() {')
    expect(setVisible).toContain('if let Some(error) = first_error {')
  })
})
