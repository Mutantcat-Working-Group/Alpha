/** Model-facing names and root-relative paths for continuable subagents. */

import type { Agent } from '@mutantcat/dsh-agent'
import { SubagentError } from './error.ts'

/** Fixed model-facing name of a subagent-tree root. */
export const ROOT_AGENT_NAME = 'lead'

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

/**
 * Whether a value is a valid child name segment.
 * @param value - candidate child name.
 * @returns whether the segment is valid and not reserved for the root.
 */
export function isAgentName(value: string): boolean {
  return NAME_PATTERN.test(value) && value !== ROOT_AGENT_NAME
}

/**
 * Append one named link, retaining undefined when history is incomplete.
 * @param parent - complete parent path.
 * @param name - child name when recorded.
 * @returns the child path or undefined.
 */
export function joinAgentPath(parent: string | undefined, name: string | undefined): string | undefined {
  if (parent === undefined || name === undefined) return undefined
  return parent === '' ? name : `${parent}/${name}`
}

/**
 * Select a path, or the durable id when a historical path is incomplete.
 * @param path - complete path; empty string means the root.
 * @param id - durable member id used as fallback.
 * @returns model-facing address.
 */
export function agentAddress(path: string | undefined, id: string): string {
  return path === '' ? ROOT_AGENT_NAME : path ?? id
}

/** Synchronous sibling-name reservations held across asynchronous startup. */
export class SiblingNameReservations {
  private readonly pending = new Map<Agent, Set<string>>()

  /**
   * Reserve a requested name or the first free default before the first await.
   * @param parent - exact live creator receiving the child.
   * @param committed - names already present in the creator's catalog.
   * @param requested - optional caller-selected name.
   * @returns the reserved name and an idempotent releaser.
   */
  reserve(
    parent: Agent,
    committed: ReadonlySet<string>,
    requested?: string,
  ): { readonly name: string; release(): void } {
    const pending = this.pending.get(parent) ?? new Set<string>()
    const taken = (name: string): boolean => committed.has(name) || pending.has(name)
    let name: string
    if (requested === undefined) {
      let ordinal = 1
      while (taken(`agent-${ordinal}`)) ordinal++
      name = `agent-${ordinal}`
    } else {
      if (!isAgentName(requested)) {
        throw new SubagentError(`invalid agent name ${JSON.stringify(requested)}`, 'INVALID_AGENT_NAME')
      }
      if (taken(requested)) {
        throw new SubagentError(`agent name ${JSON.stringify(requested)} is already in use`, 'DUPLICATE_AGENT_NAME')
      }
      name = requested
    }
    pending.add(name)
    this.pending.set(parent, pending)
    return {
      name,
      release: () => {
        pending.delete(name)
        if (pending.size === 0 && this.pending.get(parent) === pending) this.pending.delete(parent)
      },
    }
  }
}
