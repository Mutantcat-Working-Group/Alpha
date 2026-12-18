import { describe, expect, it, vi } from 'vitest'
import { Session, SessionId, SessionSeq } from '@mutantcat/dsh-session'
import type { EpochHeader } from '@mutantcat/dsh-session'
import {
  effectiveCompactionHeader,
  overflowCompactionHeader,
} from '../src/effective-header.ts'

declare module '@mutantcat/dsh-session/types' {
  interface SessionEventMap {
    'model/selection': {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string
    }
  }
}

type Tools = NonNullable<EpochHeader['tools']>

const TOOLS: Tools = [{
  name: 'read',
  description: 'Read one file',
  parameters: { type: 'object' },
}]

function appendHeader(
  session: Session,
  config: EpochHeader['config'],
  tools?: Tools,
): EpochHeader {
  session.append('request/header', {
    header: {
      config,
      ...tools === undefined ? {} : { tools },
    },
    reason: 'change',
  })
  return {
    config,
    ...tools === undefined ? {} : { tools },
  }
}

function appendSelection(
  session: Session,
  selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  },
): void {
  session.append('model/selection', selection)
}

function appendRawSelection(session: Session, data: unknown): void {
  ;(session.append as (type: string, value: unknown) => unknown)('model/selection', data)
}

describe('effective compaction header', () => {
  it('uses the latest durable request header as durable state', () => {
    const session = Session.create(SessionId('latest-header'))
    appendHeader(session, { provider: 'first', model: 'small' })
    const expected = appendHeader(
      session,
      { provider: 'second', model: 'large', reasoningEffort: 'high' as never },
      TOOLS,
    )

    expect(effectiveCompactionHeader(session, undefined)).toEqual({
      header: expected,
      latest: true,
    })
    expect(overflowCompactionHeader(session, undefined)).toEqual(expected)
  })

  it('lets a pending selection override the route while retaining tools', () => {
    const session = Session.create(SessionId('pending-tools'))
    appendHeader(
      session,
      {
        provider: 'old',
        model: 'model',
        reasoningEffort: 'low' as never,
        temperature: 0.3,
        maxTokens: 900,
        stop: ['END'],
      },
      TOOLS,
    )
    appendSelection(session, { provider: 'new', model: 'next' })

    expect(effectiveCompactionHeader(session, undefined)).toEqual({
      header: {
        config: { provider: 'new', model: 'next' },
        tools: TOOLS,
      },
      latest: true,
    })
    expect(effectiveCompactionHeader(session, undefined).header).not.toHaveProperty('adapterDefaults')
  })

  it('prices pending selections with reasoning effort when one is supplied', () => {
    const session = Session.create(SessionId('pending-effort'))
    appendHeader(session, { provider: 'old', model: 'model' })
    appendSelection(session, {
      provider: 'new',
      model: 'next',
      reasoningEffort: 'high',
    })

    expect(effectiveCompactionHeader(session, undefined).header).toEqual({
      config: { provider: 'new', model: 'next', reasoningEffort: 'high' },
    })
  })

  it('clears a matching pending selection when its request header is logged', () => {
    const session = Session.create(SessionId('matching-header'))
    appendSelection(session, { provider: 'same', model: 'model' })
    appendHeader(session, { provider: 'same', model: 'model' })
    const durable = appendHeader(session, { provider: 'later', model: 'route' })

    expect(effectiveCompactionHeader(session, undefined)).toEqual({
      header: durable,
      latest: true,
    })
  })

  it('retains a nonmatching pending selection across a different request header', () => {
    const session = Session.create(SessionId('nonmatching-header'))
    appendHeader(session, { provider: 'same', model: 'model' })
    appendSelection(session, { provider: 'pending', model: 'route' })
    appendHeader(session, { provider: 'later', model: 'route' })

    expect(effectiveCompactionHeader(session, undefined).header).toEqual({
      config: { provider: 'pending', model: 'route' },
    })
  })

  it('ignores invalid model-selection payloads', () => {
    const session = Session.create(SessionId('invalid-selection'))
    const durable = appendHeader(session, { provider: 'safe', model: 'route' })
    const invalidSelections: unknown[] = [
      null,
      'selection',
      { provider: 1, model: 'route' },
      { provider: '', model: 'route' },
      { provider: 'pending', model: 1 },
      { provider: 'pending', model: '' },
      { provider: 'pending', model: 'route', reasoningEffort: 4 },
      { provider: 'pending', model: 'route', reasoningEffort: '' },
    ]
    for (const selection of invalidSelections) appendRawSelection(session, selection)

    expect(effectiveCompactionHeader(session, undefined)).toEqual({
      header: durable,
      latest: true,
    })
  })

  it('scans only events appended since the previous lookup', () => {
    const session = Session.create(SessionId('incremental'))
    appendHeader(session, { provider: 'old', model: 'model' })
    const eventAt = vi.spyOn(session, 'eventAt')

    expect(effectiveCompactionHeader(session, undefined).latest).toBe(true)
    expect(eventAt).toHaveBeenCalledTimes(session.seq)
    const firstPass = eventAt.mock.calls.map(([seq]) => seq)
    expect(new Set(firstPass).size).toBe(firstPass.length)

    eventAt.mockClear()
    appendSelection(session, { provider: 'next', model: 'route' })
    appendHeader(session, { provider: 'next', model: 'route' })

    expect(effectiveCompactionHeader(session, undefined).header).toEqual({
      config: { provider: 'next', model: 'route' },
    })
    const secondPass = eventAt.mock.calls.map(([seq]) => seq)
    expect(secondPass).toEqual([
      SessionSeq(firstPass.length),
      SessionSeq(firstPass.length + 1),
    ])

    eventAt.mockClear()
    expect(effectiveCompactionHeader(session, undefined).header).toEqual({
      config: { provider: 'next', model: 'route' },
    })
    expect(eventAt).not.toHaveBeenCalled()
  })

  it('isolates cached folds across separate Session instances and ids', () => {
    const left = Session.create(SessionId('shared-id'))
    const right = Session.create(SessionId('shared-id'))
    appendHeader(left, { provider: 'left', model: 'durable' })
    appendHeader(right, { provider: 'right', model: 'durable' })
    appendSelection(left, { provider: 'left', model: 'pending' })
    appendSelection(right, { provider: 'right', model: 'pending' })

    expect(effectiveCompactionHeader(left, undefined).header?.config).toEqual({
      provider: 'left',
      model: 'pending',
    })
    expect(effectiveCompactionHeader(right, undefined).header?.config).toEqual({
      provider: 'right',
      model: 'pending',
    })
    appendHeader(left, { provider: 'left', model: 'pending' })
    expect(effectiveCompactionHeader(left, undefined).header?.config).toEqual({
      provider: 'left',
      model: 'pending',
    })
    expect(effectiveCompactionHeader(right, undefined).header?.config).toEqual({
      provider: 'right',
      model: 'pending',
    })
  })

  it('uses AgentOptions only as a non-durable fallback for pressure checks', () => {
    const session = Session.create(SessionId('fallback'))

    expect(effectiveCompactionHeader(session, undefined)).toEqual({
      header: undefined,
      latest: false,
    })
    expect(effectiveCompactionHeader(session, {})).toEqual({
      header: undefined,
      latest: false,
    })
    expect(effectiveCompactionHeader(session, { provider: 'model', model: 1 as never })).toEqual({
      header: undefined,
      latest: false,
    })
    expect(effectiveCompactionHeader(session, { provider: '', model: 'route' })).toEqual({
      header: undefined,
      latest: false,
    })
    expect(effectiveCompactionHeader(session, { provider: 'provider', model: '' })).toEqual({
      header: undefined,
      latest: false,
    })
    expect(effectiveCompactionHeader(session, { provider: 'provider', model: 'route' })).toEqual({
      header: { config: { provider: 'provider', model: 'route' } },
      latest: false,
    })
    expect(overflowCompactionHeader(session, undefined)).toBeUndefined()
    expect(overflowCompactionHeader(session, { provider: 'provider', model: 'route' })).toEqual({
      config: { provider: 'provider', model: 'route' },
    })
  })

  it('never applies pending selection when recovering from overflow', () => {
    const session = Session.create(SessionId('overflow-pending'))
    appendHeader(session, { provider: 'failed', model: 'route' })
    appendSelection(session, { provider: 'pending', model: 'next' })

    expect(overflowCompactionHeader(session, undefined)).toEqual({
      config: { provider: 'failed', model: 'route' },
    })
  })

  it('uses the fallback for overflow when only a pending selection exists', () => {
    const session = Session.create(SessionId('overflow-headerless'))
    appendSelection(session, { provider: 'pending', model: 'next' })

    expect(overflowCompactionHeader(session, { provider: 'failed', model: 'route' })).toEqual({
      config: { provider: 'failed', model: 'route' },
    })
  })

  it('updates subsequent results after appended selection and header events', () => {
    const session = Session.create(SessionId('updates'))
    const initial = appendHeader(session, { provider: 'one', model: 'one' })

    expect(effectiveCompactionHeader(session, undefined).header).toEqual(initial)
    appendSelection(session, { provider: 'two', model: 'two' })
    expect(effectiveCompactionHeader(session, undefined).header).toEqual({
      config: { provider: 'two', model: 'two' },
    })
    const consumed = appendHeader(session, { provider: 'two', model: 'two' })
    expect(effectiveCompactionHeader(session, undefined).header).toEqual(consumed)
    const latest = appendHeader(session, { provider: 'three', model: 'three' })
    expect(effectiveCompactionHeader(session, undefined).header).toEqual(latest)
  })
})
