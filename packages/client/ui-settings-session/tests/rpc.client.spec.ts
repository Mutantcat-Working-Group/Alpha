import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@mutantcat/dsh-session/types'
import { apply as hostApply } from '../src/index.ts'
import { createReadAll, createWrite } from '../src/client/rpc.ts'

describe('current-session workspace file bindings', () => {
  it('keeps the host entry inert for a browser-only page', () => {
    hostApply()
  })

  it('binds AGENTS.md and forwards cancellation to workspace files', async () => {
    const readAll = vi.fn()
    const write = vi.fn()
    const remote = { workspaceFiles: { readAll, write } }
    const sessionId = 'one' as SessionId
    const signal = new AbortController().signal
    await createReadAll(remote)(sessionId, signal)
    await createWrite(remote)(sessionId, '# Rules', { kind: 'createIfAbsent' }, signal)
    expect(readAll).toHaveBeenCalledWith(sessionId, 'AGENTS.md', signal)
    expect(write).toHaveBeenCalledWith(sessionId, 'AGENTS.md', '# Rules', { kind: 'createIfAbsent' }, signal)
  })
})
