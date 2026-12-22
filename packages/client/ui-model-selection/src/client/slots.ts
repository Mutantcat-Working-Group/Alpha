/**
 * ModelSelect's injected face. The target 'conversation.input.model' seat is
 * declared (children table) and typed by ui-conversation's composer-bar
 * entry; this package only contributes the single occupant, so no SlotMap
 * merge lives here.
 */
import type { RemoteResult } from '@mutantcat/dsh-typert-protocol'
import type { ModelSelection } from '@mutantcat/dsh-api-remotes/client'
import type { SnapshotStore } from '@mutantcat/dsh-client-store'
import type { HostObservable } from '@mutantcat/dsh-client-ui-slots'
import type { ModelDirectoryState } from './directory.ts'
import type { CollaborationMode } from '@mutantcat/dsh-collaboration-mode/types'

/** One independently open model picker in advisor mode. */
export type ModelSelectSeat = 'advisor' | 'executor'

/** Injected business face of the composer model seat. */
export interface ModelSelectInjected {
  /** Controls synced with the Session's current Agent-bound eligibility. */
  hooks: {
    /** Whether this Session supports Agent-bound model inspection and selection. */
    available: HostObservable<boolean>
  }
  /** The session's shared directory store (same instance the /model popup reads). */
  directory: SnapshotStore<ModelDirectoryState>
  /**
   * Ensure the shared advisory catalog is loaded (errors land on the store).
   * `refresh` bypasses an already-ready cached catalog for explicit user retry.
   */
  load: (refresh?: boolean) => void
  /**
   * Select a complete provider/model/reasoning selection.
   * @param selection - model selection and optional adapter-owned effort.
   * @returns the Host outcome, or undefined when this Session cannot select a model.
   */
  select: (selection: ModelSelection) => Promise<RemoteResult<void> | undefined>
  /** Persist this Session's advisor switch and model without changing its executor. */
  setAdvisorModel: (selection: ModelSelection) => Promise<void>
  /** Persist this Session's mutually exclusive Team/Swarm collaboration mode. */
  setCollaborationMode: (mode: CollaborationMode) => Promise<void>
}
