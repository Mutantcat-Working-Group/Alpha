/** Browser-safe durable advisor vocabulary shared by Host and Client. */

/** Model route stored outside the Session execution selection. */
export interface AdvisorModelSelection {
  /** LLM provider id. */
  provider: string
  /** Provider-local model id. */
  model: string
  /** Optional adapter-owned reasoning effort. */
  reasoningEffort?: string
}

/** Durable advisor section. */
export interface AdvisorSettings {
  /** Whether advisor mode is enabled. */
  enabled: boolean
  /** Advisor route stored outside the Session execution selection. */
  model?: AdvisorModelSelection
}

declare module '@mutantcat/dsh-session/types' {
  interface SessionEventMap {
    /** Complete replacement of this Session's advisor configuration. */
    'advisor/mode': AdvisorSettings
  }
}
