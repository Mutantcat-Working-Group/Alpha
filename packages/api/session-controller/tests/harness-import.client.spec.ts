/**
 * Client Harness-import face: one Remote read for the configured source root,
 * one Remote discovery of the installed Agent sources, one Remote enumeration
 * of selectable Sessions, one single-Session import call, and the Session-list
 * refresh the adopted Session needs.
 */

import { describe, expect, it, vi } from 'vitest'
import type {
  SessionImportHarnessSessionsValue,
  SessionImportHarnessValue,
} from '../src/types.ts'
import { HarnessSessionsImport } from '../src/client/harness-import.ts'

const VALUE: SessionImportHarnessValue = {
  sourceRoot: '/foreign/sessions',
  results: [{ sourcePath: '/foreign/sessions/project/one', status: 'refused', reason: 'unknown format version 9' }],
}

const SESSIONS: SessionImportHarnessSessionsValue = {
  sourceRoot: '/foreign/sessions',
  sessions: [
    { sourcePath: '/foreign/sessions/project/one', sourceSessionId: 'one' },
    { sourcePath: '/foreign/sessions/project/two', sourceSessionId: 'two' },
  ],
}

/** Mount the Client face over one stubbed Remote and Session list. */
function harness(session: {
  harnessSessionsRoot: () => Promise<unknown>
  harnessSessionSources: () => Promise<unknown>
  harnessSessionList: (request: unknown) => Promise<unknown>
  importHarnessSessions: (request: unknown) => Promise<unknown>
}) {
  const refresh = vi.fn(async () => undefined)
  const remotes = { session } as never
  const sessions = { refresh } as never
  return { face: new HarnessSessionsImport(remotes, sessions), refresh }
}

describe('HarnessSessionsImport', () => {
  it('reads the configured source root through the Remote', async () => {
    const root = vi.fn(async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }))
    const { face } = harness({
      harnessSessionsRoot: root,
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.sourceRoot()).resolves.toBe('/foreign/sessions')
    expect(root).toHaveBeenCalledTimes(1)
  })

  it('lists the installed Agent sources through the Remote', async () => {
    const sources = vi.fn(async () => ({
      ok: true,
      value: {
        sources: [
          { agent: 'dsh', sourceRoot: '/foreign/sessions' },
          { agent: 'codex', sourceRoot: '/home/.codex' },
        ],
      },
    }))
    const { face } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: sources,
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.sessionSources()).resolves.toEqual({
      sources: [
        { agent: 'dsh', sourceRoot: '/foreign/sessions' },
        { agent: 'codex', sourceRoot: '/home/.codex' },
      ],
    })
    expect(sources).toHaveBeenCalledTimes(1)
  })

  it('surfaces a failed source discovery with the Remote failure facts', async () => {
    const { face } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'home unreadable' } }),
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.sessionSources()).rejects
      .toThrow('harness session session source discovery failed: gateway/internal: home unreadable')
  })

  it('surfaces a failed source-root read with the Remote failure facts', async () => {
    const { face } = harness({
      harnessSessionsRoot: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'setting unreadable' } }),
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.sourceRoot()).rejects
      .toThrow('harness session source root read failed: gateway/internal: setting unreadable')
  })

  it('lists selectable Sessions through the Remote', async () => {
    const list = vi.fn(async () => ({ ok: true, value: SESSIONS }))
    const { face } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: list,
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.listSessions({ sourceRoot: '/foreign/sessions' })).resolves.toEqual(SESSIONS)
    expect(list).toHaveBeenCalledWith({ sourceRoot: '/foreign/sessions' })
  })

  it('surfaces a failed Session enumeration with the Remote failure facts', async () => {
    const { face } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'store unreadable' } }),
      importHarnessSessions: async () => ({ ok: true, value: VALUE }),
    })

    await expect(face.listSessions({ sourceRoot: '/foreign/sessions' })).rejects
      .toThrow('harness session list failed: gateway/internal: store unreadable')
  })

  it('imports through the Remote and refreshes the Session list afterwards', async () => {
    const order: string[] = []
    const { face, refresh } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async (request) => {
        order.push(`import ${JSON.stringify(request)}`)
        return { ok: true, value: VALUE }
      },
    })
    refresh.mockImplementation(async () => { order.push('refresh') })

    await expect(face.importSessions({
      sourceRoot: '/foreign/sessions',
      sourcePath: '/foreign/sessions/project/one',
      sourceSessionId: 'one',
    })).resolves.toEqual(VALUE)
    expect(order).toEqual([
      'import {"sourceRoot":"/foreign/sessions","sourcePath":"/foreign/sessions/project/one","sourceSessionId":"one"}',
      'refresh',
    ])
  })

  it('leaves the Session list alone when the import fails', async () => {
    const { face, refresh } = harness({
      harnessSessionsRoot: async () => ({ ok: true, value: { sourceRoot: '/foreign/sessions' } }),
      harnessSessionSources: async () => ({ ok: true, value: { sources: [] } }),
      harnessSessionList: async () => ({ ok: true, value: SESSIONS }),
      importHarnessSessions: async () => ({ ok: false, error: { code: 'gateway/cancelled', message: 'request was aborted' } }),
    })

    await expect(face.importSessions({ sourceRoot: '/foreign/sessions', sourcePath: '/foreign/sessions/project/one' })).rejects
      .toThrow('harness session import failed: gateway/cancelled: request was aborted')
    expect(refresh).not.toHaveBeenCalled()
  })
})
