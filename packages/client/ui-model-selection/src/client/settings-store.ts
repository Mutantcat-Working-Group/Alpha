/** General settings row mirrored from the visible Session's model directory. */

import { defineStore, type EngineStoreHandle } from '@mutantcat/dsh-client-store'

/** Advisor mode row state. */
export interface AdvisorRowState {
  /** Whether advisor mode is enabled. */
  enabled: boolean
  /** Whether the visible Session may change its advisor configuration. */
  available: boolean
  /** Session advisor revision; -1 until the first accepted sync. */
  revision: number
  /** Latest failed advisor write, or null. */
  error: string | null
}

type AdvisorRowActions = {
  sync: (draft: AdvisorRowState, enabled: boolean, available: boolean, revision: number) => void
  fail: (draft: AdvisorRowState, error: string | null) => void
}

/**
 * Declare the advisor mode settings row store.
 * @returns the store handle.
 */
export function createAdvisorRowStore(): EngineStoreHandle<AdvisorRowState, AdvisorRowActions> {
  return defineStore({
    init: (): AdvisorRowState => ({ enabled: false, available: false, revision: -1, error: null }),
    actions: {
      sync: (draft, enabled, available, revision) => {
        if (revision <= draft.revision) return
        draft.enabled = enabled
        draft.available = available
        draft.revision = revision
        draft.error = null
      },
      fail: (draft, error) => {
        draft.error = error
      },
    },
  })
}
