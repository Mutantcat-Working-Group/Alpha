// @vitest-environment jsdom
import type { GlobalStandardProps } from '@mutantcat/dsh-client-ui-slots'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionListState } from '@mutantcat/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@mutantcat/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import { bindSnapshotSelector } from '@mutantcat/dsh-client-test-runtime'
import { MotionRow } from '../src/client/MotionRow.tsx'
import type { MotionRowComponentProps } from '../src/client/MotionRow.tsx'
import { createReduceMotionRowStore } from '../src/client/settings-store.ts'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(cleanup)

const COPY: Record<string, string> = {
  'motion.title': 'Reduce motion',
  'motion.description': 'Reduces looping and keyframe animations while keeping transitions',
}

function emptySessions() {
  const store = createSnapshotStore<SessionListState>(
    { ids: [], byId: {}, phase: 'ready', subagentsByParent: {}, jobsBySession: {} })
  return bindSnapshotSelector(store)
}
function emptyWorkspaces() {
  const store = createSnapshotStore<WorkspaceSnapshot>({
    items: [], archivedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  })
  return bindSnapshotSelector(store)
}

type AttentionSnapshot = Parameters<Parameters<MotionRowComponentProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: MotionRowComponentProps['useSessionStatus'] = selector => selector(noAttention)

function mount(reduceMotion = false) {
  const store = createReduceMotionRowStore().create()
  store.actions.sync(reduceMotion, 0)
  const setReduceMotion = vi.fn()
  const props: MotionRowComponentProps = {
    useSessions: emptySessions(),
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: emptyWorkspaces(),
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    t: (key: string) => COPY[key] ?? key,
    setReduceMotion,
  }
  render(<MotionRow {...props} />)
  return { store, setReduceMotion }
}

describe('MotionRow', () => {
  it('renders the title, description, and current switch state', () => {
    mount(true)
    expect(screen.getByText('Reduce motion')).toBeDefined()
    expect(screen.getByText(COPY['motion.description']!)).toBeDefined()
    expect(screen.getByRole('switch', { name: 'Reduce motion' }).getAttribute('aria-checked')).toBe('true')
  })

  it('click drives setReduceMotion; state follows the store mirror, not the click echo', () => {
    const b = mount(false)
    const toggle = screen.getByRole('switch', { name: 'Reduce motion' })
    fireEvent.click(toggle)
    expect(b.setReduceMotion).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    act(() => { b.store.actions.sync(true, 1) })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })
})
