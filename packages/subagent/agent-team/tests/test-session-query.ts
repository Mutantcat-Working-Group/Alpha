/** Minimal concrete Session query for Agent Team continuation tests. */

import SessionQueryEngine from '@mutantcat/dsh-session-query'
import type { SessionRecord } from '@mutantcat/dsh-session-query'

/** Session query implementation whose search faces are outside these tests. */
export class TestSessionQuery extends SessionQueryEngine {
  static override inject = ['sessions', 'sessionPersistence', 'sessionProjections']

  /** Merge live headers with the persisted corpus for descendant discovery. */
  override async listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
    const stored = await this.ctx.sessionPersistence.list(signal === undefined ? {} : { signal })
    const headers = new Map(stored.map(snapshot => [snapshot.header.id, snapshot.header]))
    for (const session of this.ctx.sessions.list()) headers.set(session.header.id, session.header)
    return [...headers.values()].map(header => ({
      header,
      live: this.ctx.sessions.get(header.id) !== undefined,
      persisted: true,
    }))
  }

  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}
