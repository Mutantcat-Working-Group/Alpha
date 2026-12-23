// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteError } from '@mutantcat/dsh-client-test-runtime'
import { SessionId } from '@mutantcat/dsh-session/types'
import type { ModelSelection } from '@mutantcat/dsh-api-remotes/client'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import type { ComponentProps } from 'react'
import type { ModelDirectoryState } from '../src/client/directory.ts'
import { ModelSelect as ModelSelectView } from '../src/client/ModelSelect.tsx'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@mutantcat/dsh-client-locale/src/locales/zh.ts'

// The seat's key domain is model ∪ common; the stub mirrors the real lookup
// chain: package dictionary, then common vocabulary, then the key.
const t: ComponentProps<typeof ModelSelectView>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key]
    ?? (commonZh as Record<string, string>)[key]
    ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

function ModelSelect(
  props: Omit<
    ComponentProps<typeof ModelSelectView>,
    'setAdvisorModel' | 'setCollaborationMode' | 'useAvailable'
  > & {
    available: boolean
    setAdvisorModel?: ComponentProps<typeof ModelSelectView>['setAdvisorModel']
    setCollaborationMode?: ComponentProps<typeof ModelSelectView>['setCollaborationMode']
  },
) {
  const { available, ...rest } = props
  return (
    <ModelSelectView
      setAdvisorModel={async () => {}}
      setCollaborationMode={async () => {}}
      useAvailable={selector => selector(available)}
      {...rest}
    />
  )
}

const reasoning = {
  efforts: [
    { id: 'off', name: 'Off' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max', description: 'Largest budget' },
  ],
  defaultEffort: 'high',
}

function state(overrides: Partial<ModelDirectoryState> = {}): ModelDirectoryState {
  return {
    current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    routable: true,
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{
        id: 'deepseek-v4-flash',
        name: 'DeepSeek-V4-Flash',
        description: 'Fast catalog description',
        reasoning,
      }],
    }],
    failures: [],
    status: 'ready',
    error: null,
    advisor: { enabled: false },
    advisorAvailable: true,
    collaboration: { mode: 'off' },
    teamAvailable: true,
    swarmAvailable: true,
    collaborationPending: false,
    ...overrides,
  }
}

afterEach(cleanup)

describe('ModelSelect advisor mode', () => {
  it('hides collaboration controls when the Agent composition has neither mode', () => {
    const directory = createSnapshotStore(state({ teamAvailable: false, swarmAvailable: false }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn()}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.queryByText(zh['collaboration.heading'])).toBeNull()
  })

  function renderAdvisor(executorStatus: ModelDirectoryState['status'] = 'ready') {
    const directory = createSnapshotStore(state({
      status: executorStatus,
      advisor: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
    }))
    const select = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const setAdvisorModel = vi.fn(async () => {})
    const result = render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      setAdvisorModel={setAdvisorModel}
      t={t}
    />)
    return { ...result, directory, select, setAdvisorModel }
  }

  it('updates both pickers immediately when advisor settings change', () => {
    const { directory } = renderAdvisor()
    expect(screen.getByText('顾问模型')).toBeTruthy()
    act(() => { directory.set(state({ advisor: { enabled: false } })) })
    expect(screen.queryByText('顾问模型')).toBeNull()
    expect(screen.queryByText('执行模型')).toBeNull()
    act(() => {
      directory.set(state({
        advisor: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
      }))
    })
    expect(screen.getAllByRole('button')[0]?.getAttribute('title')).toContain('deepseek-v4-pro')
  })

  it('renders advisor left and executor right without wrapping the ordinary trigger', () => {
    const { container } = renderAdvisor()
    expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual([
        '选择模型，当前 DeepSeek-V4-Flash，推理等级 High',
        '选择模型，当前 DeepSeek-V4-Flash，推理等级 High',
      ])
    expect(screen.getByText('顾问模型').compareDocumentPosition(screen.getByText('执行模型')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelectorAll('button')).toHaveLength(2)
  })

  it('writes advisor selection only to settings, including while executor selection is busy', async () => {
    const { directory, select, setAdvisorModel } = renderAdvisor('selecting')
    directory.set(state({
      status: 'selecting',
      advisor: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
          { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
        ],
      }],
    }))
    fireEvent.click(screen.getAllByRole('button')[0]!)
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    const rows = screen.getAllByRole('menuitemradio') as HTMLButtonElement[]
    expect(rows.every(row => !row.disabled)).toBe(true)
    fireEvent.click(rows[1]!)
    await waitFor(() => { expect(setAdvisorModel).toHaveBeenCalledTimes(1) })
    expect(setAdvisorModel).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    expect(select).not.toHaveBeenCalled()
  })

  it('closes the advisor menu on outside pointerdown and restores focus to its own trigger', () => {
    renderAdvisor()
    const advisor = screen.getAllByRole('button')[0]!
    advisor.focus()
    fireEvent.click(advisor)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(advisor)
    fireEvent.keyDown(advisor, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(advisor)
  })
})

describe('ModelSelect reasoning effort', () => {
  it('renders no capability suffix when a model advertises no input modalities', () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state({
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' }],
      }],
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn(async () => ({ ok: true as const, value: undefined }))}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型|当前/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    const row = screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Flash/ })
    expect(row.textContent).toBe('DeepSeek-V4-Flash')
    expect(row.querySelector('.capability')).toBeNull()
  })

  it('renders effort names without descriptions and submits the effort as part of the session selection', async () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.set(state({ current: selection }))
      return { ok: true as const, value: undefined }
    })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    const trigger = screen.getByRole('button', {
      name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High',
    })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent))
      .toEqual(['Off', 'High', 'Max'])
    expect(screen.queryByText('Largest budget')).toBeNull()

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Max/ }))
    await waitFor(() => {
      expect(select).toHaveBeenCalledWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
      expect(trigger.getAttribute('aria-label')).toBe('选择模型，当前 DeepSeek-V4-Flash，推理等级 Max')
    })
  })

  it('offers provider default only when the adapter does not configure a model default', () => {
    const directory = createSnapshotStore(state({
      groups: [{
        id: 'provider',
        name: 'Provider',
        models: [{
          id: 'model',
          name: 'Model',
          reasoning: { efforts: [{ id: 'standard', name: 'Standard' }] },
        }],
      }],
      current: { provider: 'provider', model: 'model' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', {
      name: '选择模型，当前 Model，推理等级 Default',
    }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent))
      .toEqual(['Default', 'Standard'])
  })

  it('shows the durable model id when the catalog has no matching display name', () => {
    const directory = createSnapshotStore(state({
      current: { provider: 'deepseek-official', model: 'removed-model' },
    }))
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    const trigger = screen.getByRole('button', { name: '选择模型，当前 deepseek-official/removed-model' })
    expect(trigger.textContent).toContain('deepseek-official/removed-model')
    fireEvent.click(trigger)
    expect(screen.queryByRole('menuitem', { name: /推理等级/ })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.queryByRole('menuitemradio', { name: 'removed-model' })).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash' })).toBeTruthy()
    expect(screen.queryByText('Fast catalog description')).toBeNull()
  })

  it('names the model in use when the directory lists nothing under it', () => {
    const directory = createSnapshotStore(state({
      current: { provider: 'deepseek-official', model: 'removed-model' },
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: '选择模型，当前 deepseek-official/removed-model' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    // The raw id on the trigger stays a fact, and the pane states the cause:
    // nothing under the current provider is pickable, so the way out is here.
    expect(screen.getByText(zh['unlisted.current'].replace('{model}', 'deepseek-official/removed-model'))).toBeTruthy()
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash' })).toBeTruthy()
  })

  it('tells an empty directory where to configure a provider, with a reload', () => {
    const load = vi.fn()
    const directory = createSnapshotStore(state({ current: null, routable: null, groups: [] }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={load}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.getByText(zh['empty.models'])).toBeTruthy()
    expect(screen.getByText(zh['empty.modelsHint'])).toBeTruthy()
    load.mockClear()
    fireEvent.click(screen.getByRole('button', { name: zh['action.reload'] }))
    expect(load).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('retries a failed provider from the model pane with a fresh catalog load', () => {
    const load = vi.fn()
    const directory = createSnapshotStore(state({
      failures: [{ id: 'provider-a', name: 'Provider A', message: 'offline' }],
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={load}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型|当前/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.getByText('Provider A 加载失败：offline')).toBeTruthy()
    load.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(load).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('shows loading until the catalog and Session projection are both ready', async () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state({
      current: null,
      routable: null,
      groups: [],
      status: 'loading',
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    expect(screen.getByRole('button', { name: '正在加载模型…' }).textContent)
      .toContain('正在加载模型…')
    directory.set(state())
    await waitFor(() => {
      expect(screen.getByRole('button', {
        name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 High',
      })).toBeTruthy()
    })
  })

  it.each([false, true])('announces rejected selections with ownership guidance only for held writers (%s)', async (sessionInUse) => {
    const groups = [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ],
    }]
    const directory = createSnapshotStore<ModelDirectoryState>(state({ groups }))
    const select = vi.fn(async () => {
      const error = sessionInUse
        ? new RemoteError('session/writer-held', 'writer held', { sessionId: SessionId('owned') })
        : new RemoteError('session/model-unavailable', 'session already contains images', { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
      directory.set(state({ groups, status: 'error', error: 'unrelated catalog refresh' }))
      return { ok: false as const, error }
    })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型|当前/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    fireEvent.click(screen.getAllByRole('menuitemradio').find(row => row.textContent === 'DeepSeek-V4-Pro')!)
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toBe(sessionInUse
      ? zh['error.sessionInUse']
      : '模型操作失败：session/model-unavailable: session already contains images')
    // The selection failure does not render the in-menu load strip (no Retry).
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('portals the placed menu card to body and closes only on truly-outside mousedown', () => {
    const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 300 })
    try {
      const { container } = render(<ModelSelect
        locked={false}
        available
        directory={createSnapshotStore(state())}
        load={vi.fn()}
        select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
        t={t}
      />)
      const trigger = screen.getByRole('button', { name: /选择模型/ })
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu')
      // Outside the composer subtree — column overflow clips cannot crop it.
      expect(container.contains(menu)).toBe(false)
      expect(menu.parentElement).toBe(document.body)
      // jsdom anchor rects are all zero, so the measured 200x300 card clamps
      // to the 12px viewport margin on both axes.
      expect(menu.style.left).toBe('12px')
      expect(menu.style.top).toBe('12px')
      // Interactions inside the trigger subtree or the portaled card stay open.
      fireEvent.mouseDown(menu)
      fireEvent.mouseDown(trigger)
      fireEvent.blur(trigger, { relatedTarget: menu })
      expect(screen.getByRole('menu')).toBeTruthy()
      fireEvent.mouseDown(document.body)
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidth)
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight)
    }
  })

  it('tracks a sticky trigger that moves while the menu is open', () => {
    const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!
    const frame = Object.getOwnPropertyDescriptor(window, 'requestAnimationFrame')
    const cancel = Object.getOwnPropertyDescriptor(window, 'cancelAnimationFrame')
    let pending: Array<{ id: number; callback: FrameRequestCallback }> = []
    let nextId = 0
    let rect = new DOMRect(300, 500, 120, 28)
    // oxlint-disable-next-line typescript/unbound-method -- the receiver and this-bound call are supplied explicitly.
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      value: (callback: FrameRequestCallback) => {
        const id = ++nextId
        pending.push({ id, callback })
        return id
      },
    })
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      value: (id: number) => { pending = pending.filter(item => item.id !== id) },
    })
    const triggerRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('aria-haspopup') === 'menu' ? rect : originalRect.call(this)
    })
    try {
      render(<ModelSelect
        locked={false}
        available
        directory={createSnapshotStore(state())}
        load={vi.fn()}
        select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
        t={t}
      />)
      fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
      const menu = screen.getByRole('menu')
      expect(menu.style.top).toBe('392px')
      rect = new DOMRect(300, 440, 120, 28)
      const callbacks = pending
      pending = []
      act(() => {
        for (const item of callbacks) item.callback(16)
      })
      expect(menu.style.top).toBe('332px')
    } finally {
      triggerRect.mockRestore()
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidth)
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight)
      if (frame === undefined) Reflect.deleteProperty(window, 'requestAnimationFrame')
      else Object.defineProperty(window, 'requestAnimationFrame', frame)
      if (cancel === undefined) Reflect.deleteProperty(window, 'cancelAnimationFrame')
      else Object.defineProperty(window, 'cancelAnimationFrame', cancel)
    }
  })

  // WebKit keeps buttons unfocused on mousedown: pressing a row blurs the row
  // that held the keyboard (the drill hands it there) and drops focus on the
  // document body, with a null relatedTarget. Read as focus leaving, that tore
  // the card down between mousedown and mouseup, the browser synthesized no
  // click, and every row went inert on macOS while Chromium never noticed.
  it('survives the focus drop a press causes on WebKit and still selects the pressed row', async () => {
    const groups = [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ],
    }]
    const directory = createSnapshotStore<ModelDirectoryState>(state({ groups }))
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    const row = screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Pro/ })
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Flash/ }))
    fireEvent.mouseDown(row)
    fireEvent.focusOut(row, { relatedTarget: null })
    fireEvent.mouseUp(row)
    // The card is still here for the click the press is part of.
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(row)
    await waitFor(() => {
      expect(select).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    })
  })

  it('still closes when focus moves onto a control outside the card', () => {
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state({
        groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [
          { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' },
          { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
        ] }],
      }))}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    expect(screen.getByRole('menu')).toBeTruthy()
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    fireEvent.focusOut(screen.getByRole('menu'), { relatedTarget: outside })
    expect(screen.queryByRole('menu')).toBeNull()
    outside.remove()
  })

  it('renders no Agent-bound control for an addressed subagent session', () => {
    const load = vi.fn()
    render(<ModelSelect
      locked={false}
      available={false}
      directory={createSnapshotStore(state())}
      load={load}
      select={vi.fn().mockResolvedValue(undefined)}
      t={t}
    />)

    expect(screen.queryByRole('button')).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })
})

describe('ModelSelect keyboard walk', () => {
  function mountOpen() {
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    return select
  }

  it('↑↓ walk the rows of the shown pane, wrapping, and stay open', () => {
    mountOpen()
    // The trigger holds focus while the menu opens: the first forward step
    // enters at the first cell instead of skipping it. false = preventDefault ran.
    const cells = screen.getAllByRole('menuitem')
    expect(fireEvent.keyDown(cells[0]!, { key: 'ArrowDown' })).toBe(false)
    expect(document.activeElement).toBe(cells[0])

    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.map(row => row.textContent)).toEqual(['Off', 'High', 'Max'])
    // The pane opens on its checked row, so walking starts from High.
    fireEvent.keyDown(rows[1]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[2])
    fireEvent.keyDown(rows[2]!, { key: 'ArrowDown' }) // wraps to the top
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(rows[0]!, { key: 'ArrowUp' }) // wraps to the bottom
    expect(document.activeElement).toBe(rows[2])
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('Tab settles the focused row like Enter and closes the menu', async () => {
    const select = mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(rows[1]!, { key: 'ArrowDown' }) // High → Max
    expect(fireEvent.keyDown(rows[2]!, { key: 'Tab' })).toBe(false)
    expect(select).toHaveBeenCalledWith({
      provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max',
    })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
  })

  it('Shift+Tab leaves a drilled pane and then closes, like Escape', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(fireEvent.keyDown(rows[0]!, { key: 'Tab', shiftKey: true })).toBe(false)
    // Back on the drilled cell, then closed on the second press.
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[1])
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(cells[1]!, { key: 'Tab', shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Tab with the keyboard still on the trigger enters the menu at the value in use', () => {
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    // A real click focuses the trigger first; jsdom's does not.
    trigger.focus()
    fireEvent.click(trigger)
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(false)
    // The root pane's first cell carries the current selection.
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[0])
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('a backward step from outside the list enters at the last row, and a closed menu leaves Tab native', () => {
    mountOpen()
    const [modelRow] = screen.getAllByRole('menuitem')
    expect(fireEvent.keyDown(modelRow!, { key: 'ArrowUp' })).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }))
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(true)
  })

  it('hands a drilled pane the focus its unmounted cell left behind, on the value in use', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    // The fixture's model defaults to the High effort: the checked row is where
    // the keyboard lands, not the top of the list.
    expect(rows[1]!.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(rows[1])
    // The walk continues from there.
    fireEvent.keyDown(rows[1]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[2])
  })

  it('keeps the card navigable when a pane has no rows, and leaves a retry its Tab', () => {
    const directory = createSnapshotStore<ModelDirectoryState>(state({
      groups: [], failures: [], status: 'error', error: 'catalog down',
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)
    const trigger = screen.getByRole('button', { name: /选择模型/ })
    // A real click focuses the trigger first; jsdom's does not.
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    // No rows to hand the keyboard to: the trigger keeps it, so the card's
    // keys still reach the menu.
    expect(document.activeElement).toBe(trigger)

    const retry = screen.getByRole('button', { name: '重试' })
    retry.focus()
    // A control that is not a row keeps the browser's traversal.
    expect(fireEvent.keyDown(retry, { key: 'Tab' })).toBe(true)
    // Escape still backs out of the pane and then closes the card.
    fireEvent.keyDown(retry, { key: 'Escape' })
    // Back on the root pane, whose only cell remains (no model means no effort row).
    const cell = screen.getAllByRole('menuitem')[0]!
    fireEvent.keyDown(cell, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('drills into the model list on the selected model', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows[0]!.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(rows[0])
  })

  it('Escape returns to the root pane with the keyboard on the cell that drilled in', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    const rows = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(rows[0]!, { key: 'Escape' })
    // The root pane is back with its two cells.
    const cells = screen.getAllByRole('menuitem')
    // Back on the drilled cell, so the next keystroke still reaches the menu.
    expect(document.activeElement).toBe(cells[1])
    expect(screen.getByRole('menu')).toBeTruthy()
    // A second Escape closes back to the trigger.
    fireEvent.keyDown(cells[1]!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Escape from the model list lands back on the model cell', () => {
    mountOpen()
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    fireEvent.keyDown(screen.getAllByRole('menuitemradio')[0]!, { key: 'Escape' })
    const cells = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(cells[0])
  })

  it('a pane whose rows mark no current value opens on its first row', () => {
    // The session runs a model the catalog no longer lists: no row is checked.
    render(<ModelSelect
      locked={false}
      available
      directory={createSnapshotStore(state({ current: { provider: 'gone', model: 'gone' } }))}
      load={vi.fn()}
      select={vi.fn().mockResolvedValue({ ok: true, value: undefined })}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.every(row => row.getAttribute('aria-checked') === 'false')).toBe(true)
    expect(document.activeElement).toBe(rows[0])
  })
})

describe('ModelSelect immediate selection', () => {
  it.each(['executor model', 'advisor model', 'executor effort', 'advisor effort'] as const)(
    'keeps a reopened menu open when the previous %s selection settles',
    async (action) => {
      const groups = [{ id: 'deepseek-official', name: 'DeepSeek', models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning },
      ] }]
      const directory = createSnapshotStore(state({
        current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        groups,
        advisor: { enabled: true, model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      }))
      const pending = Promise.withResolvers<undefined>()
      const select = vi.fn<ComponentProps<typeof ModelSelectView>['select']>(() => pending.promise)
      const setAdvisorModel = vi.fn<ComponentProps<typeof ModelSelectView>['setAdvisorModel']>(() => pending.promise)
      render(<ModelSelect
        locked={false}
        available
        directory={directory}
        load={vi.fn()}
        select={select}
        setAdvisorModel={setAdvisorModel}
        t={t}
      />)
      const triggers = screen.getAllByRole('button', { name: /^选择模型/ })
      const advisor = action.startsWith('advisor')
      const trigger = triggers[advisor ? 0 : 1]!
      trigger.focus()
      fireEvent.click(trigger)
      const openSelection = (): void => {
        fireEvent.click(screen.getByRole('menuitem', {
          name: action.endsWith('effort') ? /推理等级/ : /^模型/,
        }))
      }
      openSelection()
      fireEvent.click(screen.getByRole('menuitemradio', {
        name: action.endsWith('effort') ? /Max/ : 'DeepSeek-V4-Pro',
      }))
      const submit = advisor ? setAdvisorModel : select
      expect(submit).toHaveBeenCalledTimes(1)
      const currentMenu = screen.getByRole('menu')
      fireEvent.keyDown(currentMenu, { key: 'Escape' })
      fireEvent.keyDown(currentMenu, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      await act(async () => {})

      trigger.focus()
      fireEvent.click(trigger)
      openSelection()
      const reopened = screen.getByRole('menu')
      const row = screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Flash|High/ })
      row.focus()
      await act(async () => { pending.resolve(undefined) })
      expect(screen.getByRole('menu')).toBe(reopened)
      expect(document.activeElement).toBe(row)
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
    },
  )

  it('ignores a late model response after a newer effort request settles', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<ComponentProps<typeof ModelSelectView>['select']>>>()
    const groups = [{ id: 'deepseek-official', name: 'DeepSeek', models: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning },
    ] }]
    const directory = createSnapshotStore(state({ groups }))
    const select = vi.fn((selection: ModelSelection) => {
      if (selection.model === 'deepseek-v4-pro') return pending.promise
      return Promise.resolve({ ok: true as const, value: undefined })
    })
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    const trigger = screen.getByRole('button', { name: /^选择模型/ })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Pro' }))
    fireEvent.keyDown(trigger, { key: 'Escape' })
    fireEvent.keyDown(trigger, { key: 'Escape' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Max/ }))
    expect(select).toHaveBeenNthCalledWith(2, {
      provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max',
    })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    pending.resolve({ ok: true, value: undefined })
    await pending.promise
    await waitFor(() => { expect(document.activeElement).toBe(outside) })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    outside.remove()
  })

  it.each(['success', 'failure'] as const)(
    'ignores a late selection %s after an outside pointer closes the menu',
    async (outcome) => {
      const groups = [{ id: 'deepseek-official', name: 'DeepSeek', models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning },
      ] }]
      const directory = createSnapshotStore(state({ groups }))
      const pending = Promise.withResolvers<Awaited<ReturnType<ComponentProps<typeof ModelSelectView>['select']>>>()
      const select = vi.fn(() => pending.promise)
      render(<ModelSelect
        locked={false}
        available
        directory={directory}
        load={vi.fn()}
        select={select}
        t={t}
      />)
      const trigger = screen.getByRole('button', { name: /^选择模型/ })
      trigger.focus()
      fireEvent.click(trigger)
      fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Pro' }))
      expect(select).toHaveBeenCalledTimes(1)

      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.focus()
      fireEvent.mouseDown(document.body)
      expect(screen.queryByRole('menu')).toBeNull()
      await act(async () => {
        pending.resolve(outcome === 'success'
          ? { ok: true, value: undefined }
          : { ok: false, error: new RemoteError('gateway/internal', 'late failure', {}) })
      })

      expect(document.activeElement).toBe(outside)
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      outside.remove()
    },
  )

  it('selects once and presents no second interruption action', async () => {
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const directory = createSnapshotStore(state({
      groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ] }],
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    expect(screen.queryByRole('menuitem', { name: '立刻切换' })).toBeNull()
    const row = screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Pro' })
    fireEvent.click(row)
    await waitFor(() => { expect(select).toHaveBeenCalledExactlyOnceWith({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }) })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes without writing when the already-selected model row is chosen', async () => {
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const directory = createSnapshotStore(state({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' },
      groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ] }],
    }))
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(select).not.toHaveBeenCalled()
  })
})

describe('ModelSelect collaboration modes', () => {
  function mountCollaboration(
    overrides: Partial<ModelDirectoryState> = {},
  ) {
    const directory = createSnapshotStore<ModelDirectoryState>(state(overrides))
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const setAdvisorModel = vi.fn(async () => {})
    const setCollaborationMode = vi.fn(async () => {})
    render(<ModelSelect
      locked={false}
      available
      directory={directory}
      load={vi.fn()}
      select={select}
      setAdvisorModel={setAdvisorModel}
      setCollaborationMode={setCollaborationMode}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
    return { directory, select, setAdvisorModel, setCollaborationMode }
  }

  it.each([
    { team: true, swarm: false, visible: [zh['collaboration.team.title']] },
    { team: false, swarm: true, visible: [zh['collaboration.swarm.title']] },
  ])('renders only the collaboration tools mounted by the preset ($team/$swarm)', ({ team, swarm, visible }) => {
    mountCollaboration({ teamAvailable: team, swarmAvailable: swarm })
    const titles = [zh['collaboration.team.title'], zh['collaboration.swarm.title']]
    for (const title of titles) {
      expect(screen.queryByRole('switch', { name: title }) !== null).toBe(visible.includes(title))
    }
    expect(screen.getByRole('group', { name: zh['collaboration.heading'] }).children).toHaveLength(2)
  })

  it('groups Team and Swarm under one localized heading with one internal divider', () => {
    const { directory } = mountCollaboration()
    const group = screen.getByRole('group', { name: zh['collaboration.heading'] })
    expect(screen.getByText(zh['collaboration.heading'])).toBeTruthy()
    expect(group.children).toHaveLength(4)
    expect(group.children[0]?.textContent).toBe(zh['collaboration.heading'])
    expect(group.children[1]?.contains(screen.getByRole('switch', { name: zh['collaboration.team.title'] }))).toBe(true)
    expect(group.children[2]?.getAttribute('aria-hidden')).toBe('true')
    expect(group.children[3]?.contains(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }))).toBe(true)
    expect(screen.queryByText(zh['collaboration.team.description'])).toBeNull()
    expect(screen.queryByText(zh['collaboration.swarm.description'])).toBeNull()
    fireEvent.mouseEnter(screen.getByText(zh['collaboration.team.title']))
    expect(screen.getByRole('tooltip').textContent).toBe(zh['collaboration.team.description'])
    expect(group.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    const dividers = screen.getByRole('menu').querySelectorAll('[aria-hidden="true"]')
    expect(dividers).toHaveLength(2)
    expect(dividers[1]?.compareDocumentPosition(group) && Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('switch', { name: zh['collaboration.team.title'] }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }).getAttribute('aria-checked')).toBe('false')

    act(() => { directory.set(state({ collaboration: { mode: 'team' } })) })
    expect(screen.getByRole('switch', { name: zh['collaboration.team.title'] }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }).getAttribute('aria-checked')).toBe('false')

    act(() => { directory.set(state({ collaboration: { mode: 'swarm' } })) })
    expect(screen.getByRole('switch', { name: zh['collaboration.team.title'] }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }).getAttribute('aria-checked')).toBe('true')
  })

  it('writes the selected collaboration mode without closing the menu or selecting a model', () => {
    const { select, setCollaborationMode } = mountCollaboration()
    const team = screen.getByRole('switch', { name: zh['collaboration.team.title'] })
    const swarm = screen.getByRole('switch', { name: zh['collaboration.swarm.title'] })

    fireEvent.click(team)
    expect(setCollaborationMode).toHaveBeenLastCalledWith('team')
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(select).not.toHaveBeenCalled()

    fireEvent.click(swarm)
    expect(setCollaborationMode).toHaveBeenLastCalledWith('swarm')
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(select).not.toHaveBeenCalled()
  })

  it('turns the currently active switch off without changing the menu', () => {
    const { setCollaborationMode, select } = mountCollaboration({
      collaboration: { mode: 'team' },
    })
    fireEvent.click(screen.getByRole('switch', { name: zh['collaboration.team.title'] }))
    expect(setCollaborationMode).toHaveBeenCalledExactlyOnceWith('off')
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(select).not.toHaveBeenCalled()
  })

  it('disables both switches and marks the menu busy while a mode write is pending', () => {
    mountCollaboration({ collaborationPending: true })
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: zh['collaboration.team.title'] }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: zh['collaboration.swarm.title'] }).disabled).toBe(true)
    expect(screen.getByRole('menu').getAttribute('aria-busy')).toBe('true')
  })

  it('announces writer-held and other collaboration failures through the toast contract', async () => {
    const mount = async (error: Error) => {
      cleanup()
      const directory = createSnapshotStore<ModelDirectoryState>(state())
      const setCollaborationMode = vi.fn(async () => { throw error })
      render(<ModelSelect
        locked={false}
        available
        directory={directory}
        load={vi.fn()}
        select={vi.fn()}
        setCollaborationMode={setCollaborationMode}
        t={t}
      />)
      fireEvent.click(screen.getByRole('button', { name: /选择模型/ }))
      fireEvent.click(screen.getByRole('switch', { name: zh['collaboration.team.title'] }))
      return screen.findByRole('alert')
    }

    expect((await mount(new RemoteError('session/writer-held', 'held', { sessionId: SessionId('owned') }))).textContent)
      .toBe(zh['collaboration.error'].replace('{message}', zh['error.sessionInUse']))
    expect((await mount(new RemoteError('gateway/internal', 'disk full', {}))).textContent)
      .toBe(zh['collaboration.error'].replace('{message}', 'gateway/internal: disk full'))
  })

  it('uses the wide menu class only on the root pane', () => {
    mountCollaboration()
    const rootClass = screen.getByRole('menu').className
    expect(rootClass.split(' ').filter(Boolean).length).toBe(2)
    fireEvent.click(screen.getByRole('menuitem', { name: /^模型/ }))
    expect(screen.getByRole('menu').className).not.toBe(rootClass)
  })

  it('includes switches in the keyboard walk and activates the focused switch with Tab', () => {
    const { select, setCollaborationMode } = mountCollaboration()
    const items = [
      ...screen.getAllByRole('menuitem'),
      ...screen.getAllByRole('switch'),
    ]
    fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0])
    for (let index = 1; index < items.length; index += 1) {
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(items[index])
    }
    expect(document.activeElement).toBe(screen.getByRole('switch', { name: zh['collaboration.swarm.title'] }))
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab' })).toBe(false)
    expect(setCollaborationMode).toHaveBeenCalledExactlyOnceWith('swarm')
    expect(select).not.toHaveBeenCalled()
  })
})
