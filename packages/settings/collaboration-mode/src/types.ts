/** Browser-safe durable collaboration vocabulary shared by Team and Swarm. */

/** Collaboration switch shared by Team and Swarm. */
export type CollaborationMode = 'off' | 'team' | 'swarm'

/** Durable client-visible value of one Session's collaboration mode. */
export interface CollaborationModeProjection {
  /** The single active collaboration mode, or `off`. */
  readonly mode: CollaborationMode
}

declare module '@mutantcat/dsh-session/types' {
  interface SessionEventMap {
    /** Complete replacement of this Session's collaboration mode. */
    'collaboration/mode': { readonly mode: CollaborationMode }
    /** Legacy Swarm-only switch retained for existing Session logs. */
    'swarm/mode': { active: boolean }
  }
}
