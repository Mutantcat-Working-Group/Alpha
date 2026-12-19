import { Context } from '@mutantcat/cordis'
import { describe, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@mutantcat/dsh-client-locale/client'
import { SlotRegistry } from '@mutantcat/dsh-client-ui-renderer/client'
import { createSnapshotStore } from '@mutantcat/dsh-client-store'
import { usePinnedBrowserLanguages } from '@mutantcat/dsh-client-test-runtime'
import type { SessionId } from '@mutantcat/dsh-session/types'
import { apply, inject } from '../src/client/index.ts'
import { SessionSection } from '../src/client/SessionSection.tsx'

usePinnedBrowserLanguages('zh-CN')
const sid = (id: string): SessionId => id as SessionId

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const current = createSnapshotStore<{ key: SessionId | undefined }>({ key: sid('one') })
  ctx.provide('uiSession', { adapter: { current } } as never)
  const list = createSnapshotStore<{ byId: Record<string, { blank: boolean }> }>({ byId: { one: { blank: false } } })
  const scopes = new Map<SessionId, Context>()
  const addressed = new Set<SessionId>()
  ctx.provide('sessions', {
    list,
    scope: (id: SessionId) => scopes.get(id),
    binding: (id: SessionId) => scopes.has(id) ? {} : undefined,
    subagentAddress: (id: SessionId) => addressed.has(id) ? {} : undefined,
  } as never)
  const workspaceFiles = { readAll: vi.fn(async () => ({ ok: false, error: { code: 'workspace-file/not-found', message: 'missing' } })), write: vi.fn() }
  ctx.provide('remote', { workspaceFiles } as never)
  ctx.provide('remote.workspaceFiles', workspaceFiles as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots: ctx.get('slots') as SlotRegistry, current, list, scopes, addressed, fiber, workspaceFiles }
}

function declare(slots: SlotRegistry): () => void {
  return slots.register({ name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } } } as never, () => null)
}

describe('ui-settings-session registration', () => {
  it('follows selected normal sessions and hides for blank or absent sessions', async () => {
    const b = await bench()
    await Promise.resolve()
    declare(b.slots)
    b.scopes.set(sid('one'), new Context())
    b.list.set({ byId: { one: { blank: false } } })
    await vi.waitFor(() => { expect(b.slots.entries('settings.section')).toHaveLength(1) })
    expect(b.slots.entries('settings.section')[0]).toMatchObject({ component: SessionSection, options: { id: 'session', order: 100 } })
    b.list.set({ byId: { one: { blank: true } } })
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    b.list.set({ byId: { one: { blank: false } } })
    expect(b.slots.entries('settings.section')).toHaveLength(1)
    b.current.set({ key: sid('two') })
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    b.scopes.set(sid('two'), new Context())
    b.list.set({ byId: { one: { blank: false }, two: { blank: false } } })
    expect(b.slots.entries('settings.section')).toHaveLength(1)
    b.current.set({ key: undefined })
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    b.current.set({ key: sid('one') })
    b.addressed.add(sid('one'))
    b.list.set({ byId: { one: { blank: false } } })
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    b.addressed.clear()
    b.list.set({ byId: { one: { blank: false } } })
    expect(b.slots.entries('settings.section')).toHaveLength(1)
    await b.fiber.dispose()
    expect(b.slots.entries('settings.section')).toHaveLength(0)
  })

  it('waits for a late slot declaration and restores after declaration reload', async () => {
    const b = await bench()
    await Promise.resolve()
    b.scopes.set(sid('one'), new Context())
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    const stop = declare(b.slots)
    await vi.waitFor(() => { expect(b.slots.entries('settings.section')).toHaveLength(1) })
    stop()
    expect(b.slots.entries('settings.section')).toHaveLength(0)
    declare(b.slots)
    await vi.waitFor(() => { expect(b.slots.entries('settings.section')).toHaveLength(1) })
    await b.ctx.fiber.dispose()
    expect(b.slots.entries('settings.section')).toHaveLength(0)
  })

  it('binds the section to the current session workspace files', async () => {
    const b = await bench()
    await Promise.resolve()
    b.scopes.set(sid('one'), new Context())
    declare(b.slots)
    await vi.waitFor(() => { expect(b.slots.entries('settings.section')).toHaveLength(1) })
    const entry = b.slots.entries('settings.section')[0]!
    const injected = (entry.inject as () => unknown)()
    const signal = new AbortController().signal
    await (injected as { readAll: (id: SessionId, signal: AbortSignal) => Promise<unknown> }).readAll(sid('one'), signal)
    expect(b.workspaceFiles.readAll).toHaveBeenCalledWith(sid('one'), 'AGENTS.md', signal)
    expect((entry.options.label as () => string)()).toBe('Current session')
    expect(entry.children).toEqual({ 'settings.session.item': { kind: 'list', scope: 'root' } })
    await b.ctx.fiber.dispose()
  })
})
