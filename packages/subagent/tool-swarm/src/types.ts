/** Client-safe swarm projection value. */

export type {}

declare module '@mutantcat/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Logged swarm mode state. */
    swarm: { active: boolean }
  }
  interface SessionProjectionMap {
    /** Whether swarm mode is active for this Session. */
    swarm: { active: boolean }
  }
}
