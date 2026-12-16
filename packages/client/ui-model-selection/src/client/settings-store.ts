/** Settings rows mirrored from the advisor settings scope and model directory. */

import { defineStore, type EngineStoreHandle } from '@mutantcat/dsh-client-store'

/** Advisor mode row state. */
export interface AdvisorRowState {
  /** Whether advisor mode is enabled. */
  enabled: boolean
  /** Host settings revision; -1 until the first accepted section. */
  revision: number
  /** Latest failed advisor write, or null. */
  error: string | null
}

type AdvisorRowActions = {
  sync: (draft: AdvisorRowState, enabled: boolean, revision: number) => void
  fail: (draft: AdvisorRowState, error: string | null) => void
}

/**
 * Declare the advisor mode settings row store.
 * @returns the store handle.
 */
export function createAdvisorRowStore(): EngineStoreHandle<AdvisorRowState, AdvisorRowActions> {
  return defineStore({
    init: (): AdvisorRowState => ({ enabled: false, revision: -1, error: null }),
    actions: {
      sync: (draft, enabled, revision) => {
        if (revision <= draft.revision) return
        draft.enabled = enabled
        draft.revision = revision
        draft.error = null
      },
      fail: (draft, error) => {
        draft.error = error
      },
    },
  })
}
