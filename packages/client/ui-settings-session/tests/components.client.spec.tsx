// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate, RemoteError } from '@mutantcat/dsh-client-test-runtime'
import type { SessionListState } from '@mutantcat/dsh-api-session-controller/client'
import type { SessionId } from '@mutantcat/dsh-session/types'
import { SessionSection, type SessionSectionProps } from '../src/client/SessionSection.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
const sid = (id: string): SessionId => id as SessionId
const t = makeTranslate(en)
const bytes = (text: string, version = 'v1') => ({
  ok: true as const,
  value: { absolutePath: '/work/AGENTS.md', version, bytes: text.length, offset: 0, eof: true, data: btoa(text) },
})

function invokeClick(button: HTMLButtonElement): void {
  const propsKey = Object.keys(button).find(key => key.startsWith('__reactProps$'))!
  const handlers = (button as unknown as Record<string, { onClick: () => void }>)[propsKey]!
  act(() => { handlers.onClick() })
}

function props(options: {
  readAll?: SessionSectionProps['readAll']
  write?: SessionSectionProps['write']
  state?: SessionListState
} = {}): SessionSectionProps {
  const state = options.state ?? {
    phase: 'ready', ids: [sid('one')],
    byId: { one: { id: sid('one'), displayTitle: 'One', blank: false, retainedBy: { mainView: 1 } } },
    subagentsByParent: {}, jobsBySession: {},
  } as unknown as SessionListState
  return {
    t,
    readAll: options.readAll ?? (async () => bytes('# Rules\n\nBe kind.')),
    write: options.write ?? (async () => ({ ok: true, value: { absolutePath: '/work/AGENTS.md', operation: 'update', version: 'v2' } })),
    useSessions: (select: (value: SessionListState) => unknown) => select(state),
    renderSlot: () => null,
  } as unknown as SessionSectionProps
}

describe('Current session settings', () => {
  it('renders Markdown, switches to raw source, and saves a guarded replacement', async () => {
    const write = vi.fn(async () => ({ ok: true as const, value: { absolutePath: '/work/AGENTS.md', operation: 'update' as const, version: 'v2' } }))
    render(<SessionSection {...props({ write })} />)
    expect(await screen.findByText('Be kind.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.source }))
    const editor = screen.getByRole('textbox', { name: en.source }) as HTMLTextAreaElement
    expect(editor.value).toBe('# Rules\n\nBe kind.')
    fireEvent.change(editor, { target: { value: '# New rules' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    await waitFor(() => { expect(write).toHaveBeenCalledWith(sid('one'), '# New rules', { kind: 'replaceIfVersion', version: 'v1' }, expect.any(AbortSignal)) })
    expect(await screen.findByText(en.saved)).toBeTruthy()
  })

  it('shows None for a missing file and creates it only on request', async () => {
    const readAll = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/not-found', 'missing', { path: 'AGENTS.md' }) }))
    const write = vi.fn(async () => ({ ok: true as const, value: { absolutePath: '/work/AGENTS.md', operation: 'create' as const, version: 'new' } }))
    render(<SessionSection {...props({ readAll, write })} />)
    expect(await screen.findByText(en.none)).toBeTruthy()
    expect(write).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Created' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    await waitFor(() => { expect(write).toHaveBeenCalledWith(sid('one'), '# Created', { kind: 'createIfAbsent' }, expect.any(AbortSignal)) })
  })

  it('keeps edits and refuses to overwrite a file changed by another session', async () => {
    const write = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/stale-version', 'stale', { path: 'AGENTS.md' }) }))
    render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    const editor = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '# My edit' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByText(en.stale)).toBeTruthy()
    expect(editor.value).toBe('# My edit')
    expect(editor.readOnly).toBe(true)
    expect(screen.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
  })

  it('shows read failures with retry and never treats an empty file as missing', async () => {
    const readAll = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: new RemoteError('workspace-file/sandbox-denied', 'denied', { path: 'AGENTS.md' }) })
      .mockResolvedValueOnce(bytes(''))
    render(<SessionSection {...props({ readAll })} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: en.reload })[0]!)
    expect(await screen.findByText(en.empty)).toBeTruthy()
  })

  it.each<[string, string]>([
    ['workspace-file/too-large', en.tooLarge],
    ['workspace-file/not-text', en.notText],
  ])('reports %s without offering an editor', async (code, message) => {
    const readAll = vi.fn(async () => ({ ok: false as const, error: code === 'workspace-file/too-large'
      ? new RemoteError(code, code, { path: 'AGENTS.md', limit: 1024 })
      : new RemoteError('workspace-file/not-text', code, { path: 'AGENTS.md' }) }))
    render(<SessionSection {...props({ readAll })} />)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', message)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('reports malformed UTF-8 and rejected reads', async () => {
    const readAll = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { ...bytes('').value, data: btoa('\xff') } })
      .mockRejectedValueOnce(new Error('offline'))
    render(<SessionSection {...props({ readAll })} />)
    expect(await screen.findByText(en.notText)).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: en.reload })[0]!)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not read the file: offline')
  })

  it('handles string rejections and delayed writes', async () => {
    const readAll = vi.fn()
      .mockResolvedValueOnce(bytes('# Rules'))
      .mockRejectedValueOnce('offline')
    let finishWrite: ((value: { ok: true; value: { absolutePath: string; operation: 'update'; version: string } }) => void) | undefined
    const write = vi.fn(() => new Promise<{ ok: true; value: { absolutePath: string; operation: 'update'; version: string } }>((resolve) => { finishWrite = resolve }))
    render(<SessionSection {...props({ readAll, write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    const editor = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '# Changed' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(screen.getByText(en.saving)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(write).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.preview }))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.source }))
    finishWrite?.({ ok: true, value: { absolutePath: '/work/AGENTS.md', operation: 'update', version: 'v2' } })
    expect(await screen.findByText(en.saved)).toBeTruthy()
    expect(editor).toHaveProperty('readOnly', false)
    fireEvent.click(screen.getAllByRole('button', { name: en.reload })[0]!)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not read the file: offline')
  })

  it('ignores a late read from a previously selected session', async () => {
    let finishFirst: ((value: ReturnType<typeof bytes>) => void) | undefined
    const readAll = vi.fn((id: SessionId) => id === sid('one')
      ? new Promise<ReturnType<typeof bytes>>((resolve) => { finishFirst = resolve })
      : Promise.resolve(bytes('# Two')))
    const state = {
      phase: 'ready', ids: [sid('one'), sid('two')],
      byId: {
        one: { id: sid('one'), blank: false, retainedBy: { mainView: 1 } },
        two: { id: sid('two'), blank: false, retainedBy: { mainView: 1 } },
      },
      subagentsByParent: {}, jobsBySession: {},
    } as unknown as SessionListState
    const view = render(<SessionSection {...props({ state, readAll })} />)
    view.rerender(<SessionSection {...props({ state: { ...state, ids: [sid('two'), sid('one')] }, readAll })} />)
    expect(await screen.findByText('Two')).toBeTruthy()
    finishFirst?.(bytes('# One'))
    await Promise.resolve()
    expect(screen.queryByText('One')).toBeNull()
    expect(screen.getByText('Two')).toBeTruthy()
  })

  it('ignores late failures and missing-session rows', async () => {
    let rejectRead: ((reason: unknown) => void) | undefined
    const readAll = vi.fn(() => new Promise<ReturnType<typeof bytes>>((_resolve, reject) => { rejectRead = reject }))
    const state = {
      phase: 'ready', ids: [sid('one')],
      byId: { one: { id: sid('one'), blank: false, retainedBy: {} } },
      subagentsByParent: {}, jobsBySession: {},
    } as unknown as SessionListState
    const view = render(<SessionSection {...props({ state, readAll })} />)
    expect(screen.queryByRole('heading', { name: en.agentFile })).toBeNull()
    const selected = {
      ...state,
      byId: { one: { id: sid('one'), blank: false, retainedBy: { mainView: 1 } } },
    } as unknown as SessionListState
    view.rerender(<SessionSection {...props({ state: selected, readAll })} />)
    view.rerender(<SessionSection {...props({ state: { ...selected, ids: [sid('missing')] }, readAll })} />)
    rejectRead?.('late')
    await Promise.resolve()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports rejected writes and permits retry', async () => {
    const write = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, value: { ...bytes('').value, version: 'v2' } })
    render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Changed' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not save the file: offline')
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByText(en.saved)).toBeTruthy()
  })

  it('preserves a draft after a declared save failure', async () => {
    const write = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/not-found', 'missing', { path: 'AGENTS.md' }) }))
    render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Keep me' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not save the file: workspace-file/not-found: missing')
    expect(screen.getByRole('textbox')).toHaveProperty('value', '# Keep me')
    expect(screen.getByRole('button', { name: en.save })).toHaveProperty('disabled', false)
  })

  it('preserves a new-file draft after a failed creation', async () => {
    const readAll = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/not-found', 'missing', { path: 'AGENTS.md' }) }))
    const write = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/stale-version', 'stale', { path: 'AGENTS.md' }) }))
    render(<SessionSection {...props({ readAll, write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# New file' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByText(en.stale)).toBeTruthy()
    expect(screen.getByRole('textbox')).toHaveProperty('value', '# New file')
    expect(screen.getByRole('textbox')).toHaveProperty('readOnly', true)
    expect(screen.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
  })

  it('reports an oversized file during save', async () => {
    const write = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/too-large', 'large', { path: 'AGENTS.md', limit: 1024 }) }))
    render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Large' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', `Could not save the file: ${en.tooLarge}`)
  })

  it('keeps creation failures recoverable and ignores late rejected writes', async () => {
    const readAll = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/not-found', 'missing', { path: 'AGENTS.md' }) }))
    let rejectWrite: ((reason: unknown) => void) | undefined
    const write = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectWrite = reject }))
    const view = render(<SessionSection {...props({ readAll, write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Created' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    view.unmount()
    rejectWrite?.('late')
    await Promise.resolve()
  })

  it('blocks duplicate saves while one write is pending', async () => {
    const write = vi.fn(() => new Promise<never>(() => {}))
    render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Changed' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    const save = screen.getByRole('button', { name: en.save }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    // Invoke the React handler directly so the disabled DOM control cannot mask the in-flight guard.
    invokeClick(save)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('disables every reload entry and performs no read while a save is pending', async () => {
    const readAll = vi.fn(async () => bytes('# Rules'))
    const save = Promise.withResolvers<{ ok: true; value: { absolutePath: string; operation: 'update'; version: string } }>()
    const write = vi.fn(() => save.promise)
    render(<SessionSection {...props({ readAll, write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Changed' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))

    const reloadButtons = screen.getAllByRole('button', { name: en.reload }) as HTMLButtonElement[]
    expect(reloadButtons.length).toBeGreaterThan(0)
    expect(readAll).toHaveBeenCalledTimes(1)
    for (const reload of reloadButtons) {
      expect(reload.disabled).toBe(true)
      fireEvent.click(reload)
    }
    expect(readAll).toHaveBeenCalledTimes(1)

    await act(async () => {
      save.resolve({ ok: true, value: { absolutePath: '/work/AGENTS.md', operation: 'update', version: 'v2' } })
      await save.promise
    })
    const reload = screen.getByRole('button', { name: en.reload }) as HTMLButtonElement
    expect(reload.disabled).toBe(false)
    fireEvent.click(reload)
    expect(readAll).toHaveBeenCalledTimes(2)
  })

  it('blocks duplicate saves after a version conflict', async () => {
    const stale = vi.fn(async () => ({ ok: false as const, error: new RemoteError('workspace-file/stale-version', 'stale', { path: 'AGENTS.md' }) }))
    render(<SessionSection {...props({ write: stale })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Stale' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    await screen.findByText(en.stale)
    const staleSave = screen.getByRole('button', { name: en.save }) as HTMLButtonElement
    expect(staleSave.disabled).toBe(true)
    invokeClick(staleSave)
    expect(stale).toHaveBeenCalledTimes(1)
  })

  it('creates an empty new file on explicit save and handles string write failures', async () => {
    const readAll = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: new RemoteError('workspace-file/not-found', 'missing', { path: 'AGENTS.md' }) })
      .mockResolvedValueOnce(bytes('# Rules'))
    const write = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { absolutePath: '/work/AGENTS.md', operation: 'create', version: 'new' } })
      .mockRejectedValueOnce('offline')
    render(<SessionSection {...props({ readAll, write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.create }))
    const save = screen.getByRole('button', { name: en.save }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    expect(write).toHaveBeenCalledWith(sid('one'), '', { kind: 'createIfAbsent' }, expect.any(AbortSignal))
    await screen.findByText(en.saved)
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Changed' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not save the file: offline')
  })

  it('switches source, preview, edit, and reload controls', async () => {
    const readAll = vi.fn()
      .mockResolvedValueOnce(bytes('# First'))
      .mockResolvedValueOnce(bytes('# Second'))
    render(<SessionSection {...props({ readAll })} />)
    expect(await screen.findByText('First')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.edit }))
    expect(screen.getByRole('textbox')).toHaveProperty('value', '# First')
    fireEvent.click(screen.getByRole('button', { name: en.preview }))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: en.reload })[0]!)
    expect(await screen.findByText('Second')).toBeTruthy()
  })

  it('does not read or write when no session is selected', async () => {
    const readAll = vi.fn()
    const state = { phase: 'ready', ids: [], byId: {}, subagentsByParent: {}, jobsBySession: {} } as unknown as SessionListState
    render(<SessionSection {...props({ state, readAll })} />)
    expect(screen.getByRole('heading', { name: en.preferences })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: en.agentFile })).toBeNull()
    expect(readAll).not.toHaveBeenCalled()
  })

  it('resets an unsaved draft when the selected session changes', async () => {
    const readAll = vi.fn(async (id: SessionId) => id === sid('one') ? bytes('# One') : bytes('# Two'))
    const state = {
      phase: 'ready', ids: [sid('one'), sid('two')],
      byId: {
        one: { id: sid('one'), blank: false, retainedBy: { mainView: 1 } },
        two: { id: sid('two'), blank: false, retainedBy: { mainView: 1 } },
      },
      subagentsByParent: {}, jobsBySession: {},
    } as unknown as SessionListState
    const view = render(<SessionSection {...props({ state, readAll })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Draft' } })
    view.rerender(<SessionSection {...props({ state: { ...state, ids: [sid('two'), sid('one')] }, readAll })} />)
    expect(await screen.findByText('Two')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('ignores pending reads and writes after unmount', async () => {
    let finishRead: ((value: ReturnType<typeof bytes>) => void) | undefined
    const readAll = vi.fn(() => new Promise<ReturnType<typeof bytes>>((resolve) => { finishRead = resolve }))
    const first = render(<SessionSection {...props({ readAll })} />)
    first.unmount()
    finishRead?.(bytes('# Late'))
    await Promise.resolve()
    let finishWrite: ((value: { ok: true; value: { absolutePath: string; operation: 'update'; version: string } }) => void) | undefined
    const write = vi.fn(() => new Promise<{ ok: true; value: { absolutePath: string; operation: 'update'; version: string } }>((resolve) => { finishWrite = resolve }))
    const second = render(<SessionSection {...props({ write })} />)
    fireEvent.click(await screen.findByRole('button', { name: en.source }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '# Pending' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(write).toHaveBeenCalled()
    second.unmount()
    finishWrite?.({ ok: true, value: { absolutePath: '/work/AGENTS.md', operation: 'update', version: 'v2' } })
    await Promise.resolve()
  })
})
