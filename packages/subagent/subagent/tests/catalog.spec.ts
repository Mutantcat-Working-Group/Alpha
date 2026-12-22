import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Context } from '@mutantcat/cordis'
import SessionStore from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import {
  SessionLogOffset,
  SessionSeq,
  SESSION_FORMAT_VERSION,
  SessionId,
} from '@mutantcat/dsh-session'
import type { SessionEvent, SessionHeader } from '@mutantcat/dsh-session'
import {
  establishCatalogChild,
  subagentCatalogProjectionDefinition,
} from '../src/catalog.ts'
import type { SubagentCatalogState } from '../src/catalog.ts'

const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: SessionId('catalog-parent'),
  createdAt: 0,
  isSeeded: false,
}

/** Fold one event list through the pure definition, as the registry does for a log. */
function fold(events: readonly SessionEvent[]): SubagentCatalogState {
  let state = subagentCatalogProjectionDefinition.init(header, SessionLogOffset(0))
  for (const event of events) state = subagentCatalogProjectionDefinition.apply(state, event)
  return state
}

/** One local-creation fact; the version defaults to what this process emits. */
function fact(
  seq: number,
  childId: string,
  childCreatedAt: number,
  descriptor:
    | { readonly mode: 'one-shot'; readonly label?: string }
    | { readonly mode: 'continuable'; readonly label: string },
): SessionEvent<'subagent/catalog'> {
  return migratedFact(seq, childId, childCreatedAt, 0, descriptor)
}

/** One catalog fact at an explicit payload version, as a migrated V4 log carries. */
function migratedFact(
  seq: number,
  childId: string,
  childCreatedAt: number,
  version: 0 | 1 | 2,
  descriptor:
    | { readonly mode: 'one-shot'; readonly label?: string }
    | { readonly mode: 'continuable'; readonly label: string }
    | { readonly mode: 'unknown'; readonly label?: string }
    | { readonly mode: 'external'; readonly label?: string },
): SessionEvent<'subagent/catalog'> {
  return {
    type: 'subagent/catalog',
    seq: SessionSeq(seq),
    time: 0,
    data: {
      version,
      childId: SessionId(childId),
      childCreatedAt,
      ...descriptor,
    },
  } as SessionEvent<'subagent/catalog'>
}

describe('subagent catalog projection', () => {
  it('persists a named continuable child and exposes its name in catalog views', () => {
    const append = vi.fn()
    const parent = { append } as unknown as Parameters<typeof establishCatalogChild>[0]
    const child = { ...header, id: SessionId('named-child') }
    establishCatalogChild(parent, child, { mode: 'continuable', label: 'Review' }, undefined, 'reviewer')
    expect(append).toHaveBeenCalledWith('subagent/catalog', {
      version: 4,
      childId: child.id,
      childCreatedAt: child.createdAt,
      mode: 'continuable',
      label: 'Review',
      name: 'reviewer',
    })
    const state = fold([{
      type: 'subagent/catalog', seq: SessionSeq(0), time: 0,
      data: append.mock.calls[0]![1] as SessionEvent<'subagent/catalog'>['data'],
    }])
    expect(subagentCatalogProjectionDefinition.wire.view(state)).toEqual([{
      id: child.id, createdAt: child.createdAt, mode: 'continuable', label: 'Review', name: 'reviewer',
    }])
  })

  it('persists a swarm tag only for a tagged one-shot child', () => {
    const append = vi.fn()
    const parent = { append } as unknown as Parameters<typeof establishCatalogChild>[0]
    const child = { ...header, id: SessionId('swarm-child') }
    establishCatalogChild(parent, child, { mode: 'one-shot' }, 'swarm')
    expect(append).toHaveBeenCalledWith('subagent/catalog', {
      version: 3,
      childId: child.id,
      childCreatedAt: child.createdAt,
      mode: 'one-shot',
      tag: 'swarm',
    })
    const state = fold([{
      type: 'subagent/catalog', seq: SessionSeq(0), time: 0,
      data: append.mock.calls[0]![1] as SessionEvent<'subagent/catalog'>['data'],
    }])
    expect(subagentCatalogProjectionDefinition.wire.view(state)).toEqual([{
      id: child.id, createdAt: child.createdAt, mode: 'one-shot', tag: 'swarm',
    }])
    expect(subagentCatalogProjectionDefinition.wire.viewSchema.parse(
      subagentCatalogProjectionDefinition.wire.view(state),
    )).toEqual(subagentCatalogProjectionDefinition.wire.view(state))
  })

  it('publishes detached catalog views and changes only for new own facts', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(subagentCatalogProjectionDefinition)
      const parent = ctx.sessions.create(header.id)
      const changes = vi.fn()
      ctx.sessionProjections.onChanged(changes)
      expect(ctx.sessionProjections.snapshot(parent).values.subagentCatalog).toEqual([])

      parent.append('subagent/catalog', fact(0, 'first', 1, { mode: 'one-shot' }).data)
      const first = ctx.sessionProjections.snapshot(parent)
      expect(first.values.subagentCatalog).toEqual([
        { id: SessionId('first'), createdAt: 1, mode: 'one-shot' },
      ])
      changes.mockClear()
      parent.append('session/title', { title: 'Parent', messageSeqs: [], source: { kind: 'user' } })
      expect(changes).not.toHaveBeenCalled()
      parent.append('subagent/catalog', fact(2, 'second', 2, { mode: 'continuable', label: 'Next' }).data)
      expect(changes).toHaveBeenCalledOnce()
      expect(first.values.subagentCatalog).toHaveLength(1)
      const second = ctx.sessionProjections.snapshot(parent)
      expect(second.values.subagentCatalog).toHaveLength(2)
      second.values.subagentCatalog?.pop()
      expect(ctx.sessionProjections.snapshot(parent).values.subagentCatalog).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves event order across chunk rollover and checkpoint restoration', () => {
    const first = fold(Array.from({ length: 64 }, (_, i) =>
      fact(i, `child-${i}`, 130 - i, { mode: 'one-shot' })))
    const checkpoint = JSON.stringify(first)
    let state = first
    for (let i = 64; i < 130; i += 1) {
      state = subagentCatalogProjectionDefinition.apply(
        state, fact(i, `child-${i}`, 130 - i, { mode: 'one-shot' }),
      )
    }
    const restored = subagentCatalogProjectionDefinition.stateSchema.parse(
      JSON.parse(JSON.stringify(state)),
    )

    expect(JSON.stringify(first)).toBe(checkpoint)
    expect(subagentCatalogProjectionDefinition.wire.view(first)).toHaveLength(64)
    expect(subagentCatalogProjectionDefinition.wire.view(restored).map(entry => entry.id))
      .toEqual(Array.from({ length: 130 }, (_, i) => SessionId(`child-${i}`)))
  })

  it('validates recursive chunk state and materializes every label variant in event order', () => {
    const events: SessionEvent[] = [
      fact(0, 'child-b', 1, { mode: 'one-shot' }),
      fact(1, 'child-a', 1, { mode: 'one-shot', label: 'once' }),
      fact(2, 'child-d', 3, { mode: 'continuable', label: 'later' }),
    ]
    const state = fold(events)

    expect(subagentCatalogProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(state))))
      .toEqual(state)
    const view = subagentCatalogProjectionDefinition.wire.view(state)
    expect(subagentCatalogProjectionDefinition.wire.viewSchema.parse(JSON.parse(JSON.stringify(view)))).toEqual(view)
    expect(() => subagentCatalogProjectionDefinition.wire.viewSchema.parse([
      { id: 'bad', createdAt: 1, mode: 'continuable' },
    ])).toThrow()
    expect(view).toEqual([
      { id: SessionId('child-b'), createdAt: 1, mode: 'one-shot' },
      { id: SessionId('child-a'), createdAt: 1, mode: 'one-shot', label: 'once' },
      { id: SessionId('child-d'), createdAt: 3, mode: 'continuable', label: 'later' },
    ])
  })

  it('keeps migrated unknown children and external executions in event order', () => {
    const state = fold([
      migratedFact(0, 'child-unknown', 4, 1, { mode: 'unknown' }),
      migratedFact(1, 'child-external', 5, 2, { mode: 'external', label: 'remote agent' }),
      migratedFact(2, 'child-local-v1', 6, 1, { mode: 'one-shot', label: 'once' }),
    ])
    expect(subagentCatalogProjectionDefinition.wire.view(state)).toEqual([
      { id: SessionId('child-unknown'), createdAt: 4, mode: 'unknown' },
      { id: SessionId('child-external'), createdAt: 5, mode: 'external', label: 'remote agent' },
      { id: SessionId('child-local-v1'), createdAt: 6, mode: 'one-shot', label: 'once' },
    ])
  })

  it('rejects a catalog fact whose version and mode disagree', () => {
    expect(() => fold([migratedFact(0, 'child', 1, 0, { mode: 'unknown' })])).toThrow()
    expect(() => fold([migratedFact(0, 'child', 1, 2, { mode: 'one-shot' })])).toThrow()
    expect(() => fold([migratedFact(0, 'child', 1, 2, { mode: 'continuable', label: 'x' })])).toThrow()
  })

  it('ignores unrelated and inherited events without changing state', () => {
    const seededHeader = { ...header, isSeeded: true }
    const initial = subagentCatalogProjectionDefinition.init(seededHeader, SessionLogOffset(2))
    const unrelated = subagentCatalogProjectionDefinition.apply(initial, {
      type: 'turn/start', seq: SessionSeq(2), time: 0, data: { turn: 1 },
    })
    const inherited = subagentCatalogProjectionDefinition.apply(
      unrelated,
      fact(1, 'inherited', 1, { mode: 'one-shot' }),
    )

    expect(unrelated).toBe(initial)
    expect(inherited).toBe(initial)
  })

  it.each([
    { version: 9, childId: 'child', childCreatedAt: 0, mode: 'one-shot' },
    { version: 0, childId: 'child', childCreatedAt: 0, mode: 'continuable' },
    { version: 0, childId: 'child', childCreatedAt: -1, mode: 'one-shot' },
  ])('refuses to restore a catalog containing an invalid fact: %j', async (data) => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(subagentCatalogProjectionDefinition)
      const events = [
        fact(0, 'valid-child', 0, { mode: 'one-shot' }),
        { type: 'subagent/catalog', seq: SessionSeq(1), time: 0, data } as unknown as SessionEvent,
      ]
      expect(() => ctx.sessionProjections.restore({}, events, SessionLogOffset(0), header, SessionLogOffset(0))).toThrow(z.ZodError)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
