// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import { AdvisorRow } from '../src/client/settings-row.tsx'
import { createAdvisorRowStore, type AdvisorRowState } from '../src/client/settings-store.ts'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@mutantcat/dsh-client-locale/src/locales/zh.ts'
import type { ComponentProps } from 'react'

const t: ComponentProps<typeof AdvisorRow>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key]
    ?? (commonZh as Record<string, string>)[key]
    ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

afterEach(cleanup)

describe('advisor settings row', () => {
  it('renders the switch, writes its value, and displays write failures', () => {
    const instance = createAdvisorRowStore().create()
    const store = instance.store
    const setAdvisorMode = vi.fn()
    const props = {
      store,
      setAdvisorMode,
      t,
      runtime: {},
      useStore: <T,>(select: (value: AdvisorRowState) => T) => useSyncExternalStore(
        onChange => store.subscribe(onChange),
        () => select(store.getSnapshot()),
      ),
    } as unknown as ComponentProps<typeof AdvisorRow>
    const view = render(<AdvisorRow {...props} />)
    const toggle = screen.getByRole('switch')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    act(() => { instance.actions.sync(false, true, 1) })
    fireEvent.click(toggle)
    expect(setAdvisorMode).toHaveBeenCalledExactlyOnceWith(true)
    act(() => { instance.actions.sync(true, true, 2) })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText('write failed')).toBeNull()
    act(() => { instance.actions.fail('write failed') })
    expect(screen.getByText('write failed')).toBeTruthy()
    view.unmount()
  })

  it('disables the switch when the visible session cannot change advisor mode', () => {
    const instance = createAdvisorRowStore().create()
    instance.actions.sync(false, false, 1)
    const setAdvisorMode = vi.fn()
    const store = instance.store
    const props = {
      store,
      setAdvisorMode,
      t,
      runtime: {},
      useStore: <T,>(select: (value: AdvisorRowState) => T) => useSyncExternalStore(
        onChange => store.subscribe(onChange),
        () => select(store.getSnapshot()),
      ),
    } as unknown as ComponentProps<typeof AdvisorRow>
    render(<AdvisorRow {...props} />)
    const toggle = screen.getByRole('switch') as HTMLButtonElement
    expect(toggle.disabled).toBe(true)
    fireEvent.click(toggle)
    expect(setAdvisorMode).not.toHaveBeenCalled()
    expect(screen.getByText(zh['advisor.unavailable'])).toBeTruthy()
  })

  it('ignores stale revisions and clears an earlier failure on a newer sync', () => {
    const instance = createAdvisorRowStore().create()
    instance.actions.fail('old failure')
    instance.actions.sync(true, true, 3)
    instance.actions.fail('new failure')
    instance.actions.sync(false, true, 2)
    expect(instance.store.getSnapshot()).toEqual({
      enabled: true, available: true, revision: 3, error: 'new failure',
    })
    instance.actions.sync(false, true, 4)
    expect(instance.store.getSnapshot()).toEqual({
      enabled: false, available: true, revision: 4, error: null,
    })
  })
})
