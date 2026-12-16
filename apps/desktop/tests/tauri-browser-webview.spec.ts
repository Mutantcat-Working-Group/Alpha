/** Regression coverage for the native Browser document's main-thread URL reporting. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const source = readFileSync(resolve(import.meta.dirname, '../src-tauri/src/lib.rs'), 'utf8')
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
