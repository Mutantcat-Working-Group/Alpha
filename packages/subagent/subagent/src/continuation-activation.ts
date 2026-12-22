/**
 * Process-local Activation ownership for continuable subagents: admission,
 * parent-child residency, serialized delivery, settlement, and disposal.
 *
 * The continuation manager owns durable request orchestration and delegates
 * every mutable residency decision to this registry, so delivery and teardown
 * share one child lock and one Activation map.
 *
 * @module @mutantcat/dsh-subagent/continuation-activation
 */

import type { Context } from '@mutantcat/cordis'
import { AgentDisposedError } from '@mutantcat/dsh-agent'
import type {
  Agent,
  AgentHandle,
  AgentOptions,
  CreateAgentOptions,
} from '@mutantcat/dsh-agent'
import { errorChain } from '@mutantcat/dsh-llm'
import type { MessageId } from '@mutantcat/dsh-llm'
import type {
  SessionEvent,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeedEventState,
  UserMessage,
} from '@mutantcat/dsh-session'
import type { ToolRestriction } from '@mutantcat/dsh-tools'
import {
  appendDelegatedPolicyOverrides,
  applyChildComposition,
} from './child-agent.ts'
import type { DelegatedPolicyOverrides } from './child-agent.ts'
import { createSettlementMessage } from './continuation-messages.ts'
import type { SubagentDescriptorData } from './descriptor.ts'
import { SubagentError } from './error.ts'
import { SubagentInbox } from './inbox.ts'
import type { SubagentDelivery } from './inbox.ts'
import type { ActivationObserver, ActivationTerminal } from './lifecycle.ts'

/** Process-local slots shared through uninterrupted continuable parent links. */
class ActivationPool {
  private readonly slots = new Set<symbol>()

  /** Reserve before reconstruction; the returned release also tolerates unpublished rollback. */
  reserve(capacity: number): () => void {
    if (this.slots.size >= capacity) {
      throw new SubagentError(
        `subagent limit reached (active child limit: ${capacity}); wait for an existing child to finish `
        + 'or complete this work with the current agents',
        'ACTIVATION_LIMIT_REACHED',
      )
    }
    const slot = Symbol()
    this.slots.add(slot)
    return () => { this.slots.delete(slot) }
  }
}

/**
 * One residency epoch for a reconstructed continuable child Agent. It directly
 * owns the published `AgentHandle`; the registry's private activation-owner
 * scope is its structural Cordis owner.
 */
export interface Activation {
  /** Shared capacity for this Activation and all its continuable descendants. */
  readonly pool: ActivationPool
  /** Return this epoch's slot after its handle has finished disposal. */
  readonly releaseSlot: () => void
  /** The durable child this Activation is an epoch of. */
  readonly childId: SessionId
  /**
   * Exact live root of this Activation's subagent tree. A root is inherited
   * from the resident parent Activation, or is the parent itself when a normal
   * root delegates; descendant Activations keep this reference even after an
   * intermediate ancestor leaves the registry.
   */
  readonly root: Agent
  /**
   * The durable direct parent, stored because settlement delivery must resolve
   * that parent after the child handle is gone. {@link ancestry} cannot answer
   * it: a `WeakSet` is not enumerable, and the child's own header is only
   * reachable through a handle disposal has already released.
   */
  readonly parentSession: SessionId
  /** Complete root-relative name path; absent only for unnamed historical children. */
  readonly path?: string
  /** The provider name recorded in the durable descriptor. */
  readonly provider: string
  /** The retained live Agent handle, disposed exactly once at settlement. */
  readonly handle: AgentHandle
  /** The Activation-local admission and close wrapper around the handle's Agent inbox. */
  readonly inbox: SubagentInbox
  /**
   * Exact live Agent ancestry observed when this Activation materialized.
   * Weak membership preserves host-scope identity across an intermediate
   * ancestor leaving the registry without retaining that ancestor's runtime.
   */
  readonly ancestry: WeakSet<Agent>
  /**
   * Session ids of the child Activations this one owns. Because one Session has
   * at most one live Activation, the id identifies the live child without
   * another runtime-incarnation reference. Non-empty blocks settlement.
   */
  readonly ownedChildren: Set<SessionId>
  /** The lifecycle observer that emits this epoch's start and terminal edges. */
  readonly observer: ActivationObserver
  /**
   * Whether any delivery to this child was ever accepted. A materialization
   * rolled back before its first acceptance is a child the caller was told does
   * not exist, so its teardown owes the parent no settlement account.
   */
  announced: boolean
  /** Renewed whenever a settlement watcher must re-check residency state. */
  poke: PromiseWithResolvers<void>
}

/** Inputs shared by fresh and resumed Activation materialization. */
export interface MaterializeInputs {
  childId: SessionId
  /** Reserved name path for a fresh child or recovered durable path on resume. */
  path?: string
  provider: string
  parent: Agent
  /**
   * Creation inputs; absent for a cold resume, which loads the persisted
   * session — including the delegation policy events a fresh creation seeded,
   * so a resume never re-captures the parent's policy.
   */
  create?: {
    seed: readonly SessionEvent[] | undefined
    /** Aliasing state of {@link seed} when the provider supplied a validated fork prefix. */
    forkSeedEventState?: SessionSeedEventState
    meta: NonNullable<CreateAgentOptions['meta']>
    /** Exact parent-log prefix length inside {@link seed}. */
    inheritedEventCount: SessionLogOffsetType
    /** Policy captured at delegation: the parent's sandbox override plus the approval pin. */
    delegatedPolicies: DelegatedPolicyOverrides
    /** Child-owned composition record appended after the inherited marker. */
    descriptor: SubagentDescriptorData
  }
  agentOptions: AgentOptions
  composition: { persona?: string | undefined; toolFilter?: ToolRestriction | undefined }
  signal: AbortSignal
}

/**
 * One admitted materialization and the exact live ancestry observed at its
 * synchronous admission point. Retaining identities lets a scoped teardown
 * keep waiting even if an intermediate Agent leaves the registry meanwhile.
 */
interface Materialization {
  readonly lineage: readonly Agent[]
  readonly settled: Promise<void>
  /** Temporary manual-stop scopes that admitted this materialization. */
  readonly stopScopes: Set<ManualStopScope>
}

/**
 * One temporary manual-stop scope. It blocks descendant admission while a
 * session cancellation converges, then is removed so the same live root can
 * create subagents again. Kept separate from permanent teardown scopes, which
 * remain closed until the root leaves the registry.
 */
interface ManualStopScope {
  readonly root: Agent
  readonly members: Set<Agent>
  /** In-flight materializations admitted under this scope before cleanup. */
  remaining: number
}

/** Residency state observed by the natural-settlement watcher. */
type SettlementState = 'closed' | 'retry' | 'wait' | 'ready'

/** Result of the final child-lock settlement decision. */
type SettlementAttempt =
  | Exclude<SettlementState, 'ready'>
  | { readonly done: Promise<void> }

/** Serialize each durable child's delivery, release, and disposal. */
export class ChildLock {
  private tails = new Map<SessionId, Promise<unknown>>()

  /**
   * Run `operation` after every previously queued operation for `childId`.
   * @param childId - the durable child whose operations are linearized.
   * @param operation - the critical section to run in order.
   * @returns the operation's own settlement.
   */
  run<T>(childId: SessionId, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(childId) ?? Promise.resolve()
    const result = previous.then(operation, operation)
    // Absorb rejections in the chaining tail so one failed critical section
    // cannot reject an unrelated later caller.
    const tail = result.then(() => undefined, () => undefined)
    this.tails.set(childId, tail)
    void tail.then(() => {
      if (this.tails.get(childId) === tail) this.tails.delete(childId)
    })
    return result
  }
}

/** Own the complete process-local lifetime of continuable child Activations. */
export class ContinuableActivationRegistry {
  /** Child session id → its live Activation. Process-local, never durable. */
  private readonly resident = new Map<SessionId, Activation>()
  /** Root identities retain their pool across child settlement without retaining dead roots. */
  private readonly rootPools = new WeakMap<Agent, ActivationPool>()
  /** Materializations admitted before drain, tracked through publication or rollback. */
  private readonly materializations = new Set<Materialization>()
  /** Per-child serializer shared by delivery, release, and disposal. */
  readonly locks = new ChildLock()
  /** Structural Cordis owner of every Activation handle. */
  readonly ownerCtx: Context
  /**
   * Exact roots whose host teardown has begun, with the live lineage members
   * observed under each root. Entries remain until that exact root leaves the
   * Agent registry, closing admission throughout its host's teardown without
   * poisoning a later same-id replacement.
   */
  private readonly closingScopes = new Map<Agent, Set<Agent>>()
  /** Short-lived stop scopes used by manual Session cancellation. */
  private readonly manualStops = new Set<ManualStopScope>()
  private draining = false

  /**
   * Build one registry inside the service's Agent-injected context.
   * @param ctx - context providing Agents, Sessions, and teardown ownership.
   * @param observeActivation - build the lifecycle observer for one residency epoch.
   */
  constructor(
    private readonly ctx: Context,
    private readonly observeActivation: (
      provider: string,
      childId: SessionId,
      parent: Agent,
    ) => ActivationObserver,
    private readonly maxActiveSubagents: () => number,
  ) {
    // Ordinary Cordis owner effects unwind in reverse registration order, which
    // cannot express the dynamic child graph. Register the private scope's
    // structural disposer FIRST and the drain SECOND, so reverse unwind invokes
    // the drain before releasing the scope; a cleanup effect on the same scope
    // as the Agent handles would let structural handle disposal bypass
    // child-first ordering.
    const scope = ctx.plugin(function activationOwner() {})
    this.ownerCtx = scope.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.closingScopes.delete(agent)
    })
    ctx.effect(function* (this: ContinuableActivationRegistry) {
      yield scope.dispose
      yield () => this.drain()
    }.bind(this), 'subagents.continuations()')
  }

  /**
   * Return the live Activation for a durable child id, if resident.
   * @param childId - durable child session id to look up.
   * @returns the process-local Activation, or `undefined` when it is not resident.
   */
  get(childId: SessionId): Activation | undefined {
    return this.resident.get(childId)
  }

  /**
   * Resolve the live subagent-tree root for an exact live Agent. A resident
   * Activation answers with its retained root even when its creator is no
   * longer resident; an independently restored delegated Agent has no active
   * runtime owner and is rejected.
   * @param caller - exact live Agent selecting its subagent tree.
   * @returns the exact live tree root.
   * @throws {SubagentError} `UNAUTHORIZED` when the caller is stale, has no
   *   active runtime owner, or its retained root is no longer live.
   */
  rootOf(caller: Agent): Agent {
    if (this.ctx.agents.get(caller.id) !== caller) {
      throw new SubagentError(
        'subagent tree access requires the exact live caller',
        'UNAUTHORIZED',
      )
    }
    const delegated = this.isDelegated(caller)
    const activation = this.resident.get(caller.id)
    if (activation !== undefined && activation.handle.agent === caller) {
      if (this.ctx.agents.get(activation.root.id) !== activation.root) {
        throw new SubagentError(
          `subagent tree root for "${caller.id}" is not live`,
          'UNAUTHORIZED',
        )
      }
      return activation.root
    }
    if (delegated || activation !== undefined) {
      throw new SubagentError(
        `agent "${caller.id}" has no active runtime owner`,
        'UNAUTHORIZED',
      )
    }
    return caller
  }

  /**
   * Reject one child identity already owned by a live Agent or Session.
   * @param childId - proposed durable child session id.
   */
  assertChildIdAvailable(childId: SessionId): void {
    if (this.ctx.agents.get(childId) !== undefined || this.ctx.get('sessions')?.get(childId) !== undefined) {
      throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
    }
  }

  /**
   * Pre-register `childId` in a continuation-managed parent's owned set so the
   * parent cannot settle while a caller is still establishing or resuming that
   * child. Returns a releaser for the failure path; it removes only a hold
   * this call added, and leaves ownership in place once a live Activation for
   * the child exists.
   * @param parent - the live direct parent the operation is admitted under.
   * @param childId - the durable child the operation addresses.
   * @returns the failure-path releaser; a no-op when nothing was added.
   */
  holdOwnership(parent: Agent, childId: SessionId): () => void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined || parentActivation.handle.agent !== parent) return () => {}
    if (parentActivation.inbox.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    if (parentActivation.ownedChildren.has(childId)) return () => {}
    parentActivation.ownedChildren.add(childId)
    return () => {
      const live = this.resident.get(childId)
      /* v8 ignore next 4 -- reaching this arm needs another delivery to establish the child
       * between this operation's failure and its releaser running, which no test can schedule
       * deterministically: the ownership edge then belongs to that live Activation, so the
       * conservative keep leaves it for finishDisposal's releaseOwnership. */
      if (live !== undefined && live.inbox.closing === undefined) return
      if (parentActivation.ownedChildren.delete(childId)) this.wake(parentActivation)
    }
  }

  /**
   * Interrupt one live continuable child's current turn under the supplied authority.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - the human parent address or exact live ancestor Agent.
   */
  interrupt(
    targetSessionId: SessionId,
    authority:
      | { readonly kind: 'user'; readonly parentSessionId: SessionId }
      | { readonly kind: 'ancestor'; readonly agent: Agent },
  ): void {
    if (authority.kind === 'ancestor') {
      const caller = authority.agent
      if (this.ctx.agents.get(caller.id) !== caller) {
        throw new SubagentError(
          `interrupting "${targetSessionId}" requires the exact live ancestor agent`,
          'UNAUTHORIZED',
        )
      }
      if (caller.id === targetSessionId) {
        throw new SubagentError(
          `agent "${caller.id}" cannot interrupt itself`,
          'UNAUTHORIZED',
        )
      }
    }
    const activation = this.resident.get(targetSessionId)
    if (activation === undefined) return
    if (authority.kind === 'user') {
      if (activation.handle.agent.session.header.parentSession !== authority.parentSessionId) {
        throw new SubagentError(
          `subagent "${targetSessionId}" belongs to another parent session`,
          'UNAUTHORIZED',
        )
      }
    } else if (!activation.ancestry.has(authority.agent)) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not a live descendant of agent "${authority.agent.id}"`,
        'UNAUTHORIZED',
      )
    }
    // Disposal already stopped the target with a whole-Activation teardown;
    // a second cancel would be a redundant signal on a closing handle.
    if (activation.inbox.closing !== undefined) return
    activation.handle.agent.cancel(
      authority.kind === 'user' ? { kind: 'user' } : { kind: 'parent' },
      { keepInbox: true },
    )
  }

  /**
   * Send through a receiving parent's Activation inbox when it has one.
   * @param parent - exact live Agent receiving the message.
   * @param message - durable user message to deliver.
   * @param delivery - receiving inbox destination.
   */
  sendWaking(parent: Agent, message: UserMessage, delivery: SubagentDelivery): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && parentActivation.handle.agent === parent) {
      try {
        parentActivation.inbox.deliver(message, delivery)
      } finally {
        this.wake(parentActivation)
      }
      return
    }
    if (delivery === 'steer') parent.steer(message)
    else parent.followup(message)
  }

  /**
   * Close admission, await every already-admitted materialization through
   * publication or rollback, then dispose the stable live Activation graph
   * child-first.
   */
  async drain(): Promise<void> {
    this.draining = true
    await Promise.all([...this.materializations].map(materialization => materialization.settled))
    const owned = new Set<SessionId>()
    for (const activation of this.resident.values()) {
      for (const child of activation.ownedChildren) owned.add(child)
    }
    const roots = [...this.resident.values()].filter(activation => !owned.has(activation.childId))
    await this.disposeRoots(roots, 'activation(s)')
  }

  /**
   * Stop only the continuable descendants of exact live host-owned parents.
   * @param parents - exact live roots whose continuable descendants must stop.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(parent => this.ctx.agents.get(parent.id) === parent))
    if (roots.size === 0) return

    for (const root of roots) {
      this.closingMembers(root).add(root)
    }

    const targets: Activation[] = []
    for (const activation of this.resident.values()) {
      const lineage = this.liveLineage(activation.handle.agent)
      const owners = [...roots].filter(root => activation.handle.agent !== root
        && activation.ancestry.has(root))
      if (owners.length === 0) continue
      targets.push(activation)
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        members.add(activation.handle.agent)
        for (const agent of lineage) members.add(agent)
      }
    }
    const materializations = [...this.materializations].filter((materialization) => {
      const owners = [...roots].filter(root => materialization.lineage.includes(root))
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        for (const agent of materialization.lineage) members.add(agent)
      }
      return owners.length > 0
    })

    const ownedTargets = new Set<SessionId>()
    for (const activation of targets) {
      for (const child of activation.ownedChildren) ownedTargets.add(child)
    }
    const targetRoots = targets.filter(activation => !ownedTargets.has(activation.childId))

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }

    await Promise.all(materializations.map(materialization => materialization.settled))
    await this.disposeRoots(targetRoots, 'scoped activation(s)')
  }

  /**
   * Stop and dispose continuable descendants of exact live parents, then remove
   * the temporary admission block so the same live root can delegate again.
   * Unlike {@link drainDescendants}, this is a bounded cleanup for a manual
   * cancellation rather than host teardown.
   * @param parents - exact live roots whose continuable descendants must stop.
   */
  async stopDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(parent => this.ctx.agents.get(parent.id) === parent))
    if (roots.size === 0) return

    const scopes: ManualStopScope[] = []
    for (const root of roots) {
      const scope: ManualStopScope = { root, members: new Set([root]), remaining: 0 }
      this.manualStops.add(scope)
      scopes.push(scope)
    }
    try {
      this.trackManualStopScopes(scopes)
      for (;;) {
        const targets = new Set<Activation>()
        for (const activation of this.resident.values()) {
          if (roots.has(activation.handle.agent)) continue
          if (!scopes.some(scope => this.manualStopOwns(scope, activation.handle.agent))) continue
          for (const scope of scopes) {
            if (!this.manualStopOwns(scope, activation.handle.agent)) continue
            scope.members.add(activation.handle.agent)
            for (const ancestor of this.liveLineage(activation.handle.agent)) scope.members.add(ancestor)
          }
          targets.add(activation)
        }
        const disposals = [...targets].map((activation) => {
          const disposal = this.dispose(activation)
          void disposal.catch(() => undefined)
          return disposal
        })
        const materializations = [...this.materializations].filter(materialization =>
          scopes.some(scope => this.materializationStopped(materialization, scope)))
        await Promise.allSettled([
          ...disposals,
          ...materializations.map(materialization => materialization.settled),
        ])
        const stillGoing = [...this.materializations].some(materialization =>
          scopes.some(scope => this.materializationStopped(materialization, scope)))
          || [...this.resident.values()].some(activation =>
            !roots.has(activation.handle.agent)
            && scopes.some(scope => this.manualStopOwns(scope, activation.handle.agent)))
        if (stillGoing || scopes.some(scope => scope.remaining > 0)) continue
        // No await separates this observation from scope removal, so later
        // admissions see the removed block and cleanup cannot be bypassed.
        break
      }
    } finally {
      for (const scope of scopes) this.manualStops.delete(scope)
      for (const materialization of this.materializations) {
        for (const scope of scopes) materialization.stopScopes.delete(scope)
      }
    }
  }

  /**
   * Release selected resident direct children of one exact live parent.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError('selected child teardown requires the exact live parent agent', 'UNAUTHORIZED')
    }
    const targets: Activation[] = []
    for (const childId of new Set(childIds)) {
      const activation = this.resident.get(childId)
      if (activation === undefined) continue
      if (activation.parentSession !== parent.id || !activation.ancestry.has(parent)) {
        throw new SubagentError(
          `subagent "${childId}" is not a direct child of agent "${parent.id}"`,
          'UNAUTHORIZED',
        )
      }
      targets.push(activation)
    }

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }
    await this.disposeRoots(targets, 'selected activation(s)')
  }

  /**
   * Reject new admission once the registry or this exact parent tree began draining.
   * @param agent - exact live Agent whose lineage determines admission.
   */
  assertAdmitting(agent: Agent): void {
    const closing = this.closingTeardownFor(agent)
    if (closing !== undefined) {
      throw new SubagentError(
        closing === 'manager'
          ? 'continuable subagents are draining; the operation was not admitted'
          : `continuable subagents below parent "${closing.id}" are draining; the operation was not admitted`,
        'DRAINING',
      )
    }
    const stopped = this.manualStopFor(agent)
    if (stopped !== undefined) {
      throw new SubagentError(
        `continuable subagents below parent "${stopped.root.id}" are draining; the operation was not admitted`,
        'DRAINING',
      )
    }
  }

  /**
   * Authorize one operation against the durable direct-parent lineage.
   * @param parent - exact live Agent claiming direct-parent authority.
   * @param childId - durable child session id addressed by the operation.
   * @param parentSession - durable direct-parent id recorded by the child.
   */
  authorizeLineage(
    parent: Agent,
    childId: SessionId,
    parentSession: SessionId | undefined,
  ): void {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError(
        `subagent "${childId}" delivery requires the exact live parent agent`,
        'UNAUTHORIZED',
      )
    }
    if (parentSession !== parent.id) {
      throw new SubagentError(`subagent "${childId}" belongs to another parent session`, 'UNAUTHORIZED')
    }
  }

  /**
   * Create or resume one child Agent and publish its Activation.
   * @param inputs - reconstruction and admission inputs for the residency epoch.
   * @returns the published process-local Activation.
   */
  materialize(inputs: MaterializeInputs): Promise<Activation> {
    this.assertAdmitting(inputs.parent)
    inputs.signal.throwIfAborted()
    if (this.ctx.agents.get(inputs.parent.id) !== inputs.parent) {
      throw new SubagentError(
        `subagent tree access requires the exact live parent agent "${inputs.parent.id}"`,
        'UNAUTHORIZED',
      )
    }
    const lineage = this.liveLineage(inputs.parent)
    const pool = this.resident.get(inputs.parent.id)?.pool ?? this.rootPool(inputs.parent)
    const releaseSlot = pool.reserve(this.maxActiveSubagents())
    const settled = Promise.withResolvers<void>()
    const stopScopes = new Set<ManualStopScope>()
    for (const scope of this.manualStops) {
      if (!lineage.includes(scope.root) && !lineage.some(agent => scope.members.has(agent))) continue
      stopScopes.add(scope)
      scope.remaining += 1
      for (const agent of lineage) scope.members.add(agent)
    }
    const materialization: Materialization = {
      lineage,
      settled: settled.promise,
      stopScopes,
    }
    this.materializations.add(materialization)
    return this.materializeTracked(inputs, materialization, pool, releaseSlot).catch((error: unknown) => {
      releaseSlot()
      throw error
    }).finally(() => {
      this.materializations.delete(materialization)
      for (const scope of stopScopes) scope.remaining -= 1
      settled.resolve()
    })
  }

  /**
   * Cross the final admission cutoff and submit without yielding.
   * @param activation - the exact resident child receiving the message.
   * @param message - the already-built durable user message.
   * @param delivery - the Agent inbox destination.
   * @param parent - exact live direct parent authorizing admission.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted durable message id.
   */
  submitAdmitted(
    activation: Activation,
    message: UserMessage,
    delivery: SubagentDelivery,
    parent: Agent,
    signal: AbortSignal,
  ): MessageId {
    signal.throwIfAborted()
    this.assertAdmitting(parent)
    this.authorizeLineage(
      parent,
      activation.childId,
      activation.handle.agent.session.header.parentSession,
    )
    this.acquireOwnership(parent, activation.childId)
    try {
      activation.inbox.deliver(message, delivery)
    } finally {
      this.wake(activation)
    }
    return message.id
  }

  /**
   * Stop and release one Activation through its memoized close transaction.
   * @param activation - exact residency epoch to close.
   * @param finalStateFlushed - whether natural settlement already flushed final state.
   * @returns the shared close transaction.
   */
  dispose(activation: Activation, finalStateFlushed = false): Promise<void> {
    return activation.inbox.close(() => this.finishDisposal(activation, finalStateFlushed))
  }

  /** Dispose independent roots and report every branch failure after all settle. */
  private async disposeRoots(
    roots: readonly Activation[],
    failureSubject: 'activation(s)' | 'scoped activation(s)' | 'selected activation(s)',
  ): Promise<void> {
    const failures = await Promise.all(roots.map(async (activation) => {
      try {
        await this.dispose(activation)
        return undefined
      } catch (error: unknown) {
        return error
      }
    }))
    const reasons = failures.filter(failure => failure !== undefined)
    if (reasons.length > 0) {
      throw new SubagentError(
        `continuable subagent teardown failed for ${reasons.length} ${failureSubject}: `
        + reasons.map(reason => errorChain(reason)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
      )
    }
  }

  /** Return the retained member set for one exact scoped-teardown root. */
  private closingMembers(root: Agent): Set<Agent> {
    const existing = this.closingScopes.get(root)
    if (existing !== undefined) return existing
    const members = new Set<Agent>()
    this.closingScopes.set(root, members)
    return members
  }

  /** Return the exact currently resolvable ancestry from `agent` upward. */
  private liveLineage(agent: Agent): Agent[] {
    const lineage = [agent]
    const seen = new Set<SessionId>([agent.id])
    let parentSession = agent.session.header.parentSession
    while (parentSession !== undefined) {
      const parent = this.ctx.agents.get(parentSession)
      if (parent === undefined || seen.has(parent.id)) break
      lineage.push(parent)
      seen.add(parent.id)
      parentSession = parent.session.header.parentSession
    }
    return lineage
  }

  /**
   * Whether an Agent is delegated by its durable origin or by its own
   * `subagent` descriptor, excluding a fork seed's inherited ancestor
   * descriptor through `isOwnSeq`.
   */
  private isDelegated(agent: Agent): boolean {
    if (agent.session.header.origin === 'subagent') return true
    const identity = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'subagent')?.identity
    return identity !== undefined && agent.session.isOwnSeq(identity.seq)
  }

  /** Resolve the root inherited by one new or resumed Activation. */
  private rootForMaterialization(parent: Agent): Agent {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && parentActivation.handle.agent === parent) {
      return parentActivation.root
    }
    if (this.isDelegated(parent) || parentActivation !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" has no active runtime owner`,
        'UNAUTHORIZED',
      )
    }
    return parent
  }

  /** Return the teardown that closed continuable admission for this agent's lineage. */
  private closingTeardownFor(agent: Agent): Agent | 'manager' | undefined {
    if (this.draining) return 'manager'
    const lineage = this.liveLineage(agent)
    for (const [root, members] of this.closingScopes) {
      if (members.has(agent) || lineage.includes(root)) return root
    }
    return undefined
  }

  /** Return the temporary manual-stop scope that currently owns this Agent. */
  private manualStopFor(agent: Agent): ManualStopScope | undefined {
    if (this.manualStops.size === 0) return undefined
    const lineage = this.liveLineage(agent)
    for (const scope of this.manualStops) {
      if (scope.members.has(agent) || lineage.includes(scope.root)) return scope
    }
    return undefined
  }

  /** Whether a temporary stop scope owns an Activation by identity or ancestry. */
  private manualStopOwns(scope: ManualStopScope, agent: Agent): boolean {
    if (scope.members.has(agent)) return true
    return this.liveLineage(agent).includes(scope.root)
  }

  /** Whether one admitted materialization belongs to a manual-stop scope. */
  private materializationStopped(
    materialization: Materialization,
    scope: ManualStopScope,
  ): boolean {
    return materialization.stopScopes.has(scope)
      || materialization.lineage.includes(scope.root)
      || materialization.lineage.some(agent => scope.members.has(agent))
  }

  /**
   * Retain every activation and materialization already admitted below a newly
   * installed manual-stop scope. Runs synchronously before the first await.
   */
  private trackManualStopScopes(scopes: readonly ManualStopScope[]): void {
    for (const activation of this.resident.values()) {
      for (const scope of scopes) {
        if (activation.handle.agent === scope.root
          || activation.ancestry.has(scope.root)
          || this.manualStopOwns(scope, activation.handle.agent)) {
          scope.members.add(activation.handle.agent)
          for (const agent of this.liveLineage(activation.handle.agent)) scope.members.add(agent)
        }
      }
    }
    for (const materialization of this.materializations) {
      for (const scope of scopes) {
        if (materialization.lineage.includes(scope.root)
          || materialization.lineage.some(agent => scope.members.has(agent))) {
          if (!materialization.stopScopes.has(scope)) {
            materialization.stopScopes.add(scope)
            scope.remaining += 1
          }
          for (const agent of materialization.lineage) scope.members.add(agent)
        }
      }
    }
  }

  /** Resolve a root's pool once; descendants inherit their resident parent's pool directly. */
  private rootPool(parent: Agent): ActivationPool {
    let pool = this.rootPools.get(parent)
    if (pool === undefined) {
      pool = new ActivationPool()
      this.rootPools.set(parent, pool)
    }
    return pool
  }

  /** Perform one tracked materialization through publication or rollback. */
  private async materializeTracked(
    inputs: MaterializeInputs,
    materialization: Materialization,
    pool: ActivationPool,
    releaseSlot: () => void,
  ): Promise<Activation> {
    const { childId, provider, parent, create } = inputs
    const parentLineage = materialization.lineage
    inputs.signal.throwIfAborted()
    const root = this.rootForMaterialization(parent)
    const setup = (childCtx: Context, child: Agent): void => {
      // Only fresh creation appends the descriptor and delegated policy after
      // the inherited marker; a cold resume replays those persisted events.
      if (create !== undefined) {
        child.session.append('subagent/descriptor', create.descriptor)
        appendDelegatedPolicyOverrides(child.session, create.delegatedPolicies)
      }
      applyChildComposition(childCtx, parent, inputs.composition)
    }
    const observer = this.observeActivation(provider, childId, parent)
    const handle: AgentHandle = create === undefined
      ? await this.ownerCtx.agents.resume({
        resumeSessionId: childId,
        parentAgent: parent,
        agentOptions: inputs.agentOptions,
        signal: inputs.signal,
        setup,
      })
      : await this.ownerCtx.agents.create({
        sessionId: childId,
        parentAgent: parent,
        meta: create.meta,
        ...(create.seed === undefined ? {} : { seed: create.seed }),
        ...create.seed !== undefined && create.forkSeedEventState !== undefined
          ? { forkSeedEventState: create.forkSeedEventState }
          : {},
        inheritedEventCount: create.inheritedEventCount,
        agentOptions: inputs.agentOptions,
        signal: inputs.signal,
        setup,
      })

    const activation: Activation = {
      pool,
      releaseSlot,
      childId,
      root,
      parentSession: parent.id,
      ...inputs.path === undefined ? {} : { path: inputs.path },
      provider,
      handle,
      inbox: new SubagentInbox(handle.agent),
      ancestry: new WeakSet([handle.agent, ...parentLineage]),
      ownedChildren: new Set(),
      observer,
      announced: false,
      poke: Promise.withResolvers<void>(),
    }
    for (const scope of materialization.stopScopes) {
      scope.members.add(handle.agent)
      for (const agent of this.liveLineage(handle.agent)) scope.members.add(agent)
    }
    this.resident.set(childId, activation)
    try {
      inputs.signal.throwIfAborted()
      this.assertAdmitting(parent)
      this.acquireOwnership(parent, childId)
      const wakeOnInboxRemoval = (): void => { this.wake(activation) }
      handle.agent.ctx.on('agent/inbox/claimed', wakeOnInboxRemoval)
      handle.agent.ctx.on('agent/inbox/discarded', wakeOnInboxRemoval)
      observer.start(handle.agent)
    } catch (error: unknown) {
      /* v8 ignore next -- rollback failure must not mask the admission failure
       * that prevented this operation from returning an accepted message id. */
      await this.rollbackUnpublished(activation).catch(() => undefined)
      throw error
    }
    if (this.manualStopFor(handle.agent) !== undefined) {
      try {
        await this.dispose(activation)
      } catch (error: unknown) {
        this.ctx.logger.warn(
          `subagent "${childId}" manual-stop cleanup failed: ${errorChain(error)}`,
        )
      }
      throw new SubagentError(
        `continuable subagents below parent "${parent.id}" are draining; the operation was not admitted`,
        'DRAINING',
      )
    }
    this.watchSettlement(activation)
    return activation
  }

  /** Release an Activation whose start edge was not published. */
  private rollbackUnpublished(activation: Activation): Promise<void> {
    return activation.inbox.close(async () => {
      try {
        await activation.handle.dispose()
      } finally {
        this.resident.delete(activation.childId)
        activation.releaseSlot()
        this.releaseOwnership(activation.childId)
      }
    })
  }

  /** Register the child in a continuation-managed parent's owned set. */
  private acquireOwnership(parent: Agent, childId: SessionId): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined) return
    if (parentActivation.inbox.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    parentActivation.ownedChildren.add(childId)
  }

  /** Remove one child from its live owner's set and let that owner re-check settlement. */
  private releaseOwnership(childId: SessionId): void {
    for (const candidate of this.resident.values()) {
      if (candidate.ownedChildren.delete(childId)) this.wake(candidate)
    }
  }

  /** Let a settlement watcher re-check residency after relevant state changes. */
  private wake(activation: Activation): void {
    activation.poke.resolve()
    activation.poke = Promise.withResolvers<void>()
  }

  /** Follow one Activation to natural settlement. */
  private watchSettlement(activation: Activation): void {
    void (async () => {
      while (true) {
        const idleObservation = activation.poke
        await activation.handle.agent.whenIdle()
        if (activation.inbox.closing !== undefined) return
        const readiness = await this.locks.run(activation.childId, () => Promise.resolve(
          this.settlementState(activation, idleObservation),
        ))
        if (readiness === 'closed') return
        if (readiness === 'retry') continue
        if (readiness === 'wait') {
          await idleObservation.promise
          continue
        }

        const finalSeq = activation.handle.agent.session.seq
        await this.flushFinalState(activation)
        const attempt = await this.locks.run<SettlementAttempt>(activation.childId, () => {
          const state = this.settlementState(activation, idleObservation)
          if (state !== 'ready') return Promise.resolve(state)
          if (activation.handle.agent.session.seq !== finalSeq) {
            return Promise.resolve('retry')
          }
          // The task starts synchronously, so idle ownership and Inbox closure share one turn.
          let done!: Promise<void>
          try {
            void activation.handle.agent.runMaintenance(() => {
              done = this.dispose(activation, true)
              return Promise.resolve()
            })
          } catch {
            // Another activity won the idle phase after the preceding observation.
            return Promise.resolve('retry')
          }
          return Promise.resolve({ done })
        })

        if (attempt === 'closed') return
        if (attempt === 'retry') continue
        if (attempt === 'wait') {
          await idleObservation.promise
          continue
        }
        try {
          await attempt.done
        } catch (error: unknown) {
          this.ctx.logger.warn(
            `subagent "${activation.childId}" activation teardown failed: ${errorChain(error)}`,
          )
        }
        return
      }
    })()
  }

  /** Classify one Inbox and owned-child observation without reading Agent execution state. */
  private settlementState(
    activation: Activation,
    observation: PromiseWithResolvers<void>,
  ): SettlementState {
    if (activation.inbox.closing !== undefined) return 'closed'
    if (activation.poke !== observation) return 'retry'
    if (activation.inbox.hasPending || activation.ownedChildren.size > 0) return 'wait'
    return 'ready'
  }

  /** Propagate stop synchronously, then finish the child-first release. */
  private async finishDisposal(activation: Activation, finalStateFlushed: boolean): Promise<void> {
    this.wake(activation)
    const { childId } = activation
    const failures: SubagentError[] = []
    const stoppedParent = this.manualStopFor(activation.handle.agent)
    if (finalStateFlushed) {
      try {
        activation.observer.capture(activation.handle.agent)
      } catch (error: unknown) {
        failures.push(new SubagentError(
          `subagent "${childId}" activation teardown failed: ${errorChain(error)}`,
          'ACTIVATION_TEARDOWN_FAILED',
          { cause: error },
        ))
      }
    } else {
      activation.handle.agent.cancel({ kind: 'parent' })
      const idle = activation.handle.agent.whenIdle()
      const children = [...activation.ownedChildren]
        .map(child => this.resident.get(child))
        .filter((child): child is Activation => child !== undefined)
      const childDisposals = children.map(child => this.dispose(child))
      try {
        const childFailures = await Promise.all(childDisposals.map(async (disposal) => {
          try {
            await disposal
            return undefined
          } catch (error: unknown) {
            return error
          }
        }))
        const reasons = childFailures.filter(reason => reason !== undefined)
        if (reasons.length > 0) {
          failures.push(new SubagentError(
            `subagent "${childId}" child teardown failed: ${reasons.map(reason => errorChain(reason)).join('; ')}`,
            'ACTIVATION_TEARDOWN_FAILED',
          ))
        }
        await idle
        await this.flushFinalState(activation)
        activation.observer.capture(activation.handle.agent)
      } catch (error: unknown) {
        failures.push(new SubagentError(
          `subagent "${childId}" activation teardown failed: ${errorChain(error)}`,
          'ACTIVATION_TEARDOWN_FAILED',
          { cause: error },
        ))
      }
    }
    try {
      await activation.handle.dispose()
    } catch (error: unknown) {
      failures.push(new SubagentError(
        `subagent "${childId}" activation handle disposal failed: ${errorChain(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }

    let failure: SubagentError | undefined
    if (failures.length === 1) {
      failure = failures[0]
    } else if (failures.length > 1) {
      failure = new SubagentError(
        `subagent "${childId}" activation teardown failed at ${failures.length} boundaries: `
        + failures.map(item => errorChain(item)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: new AggregateError(failures) },
      )
    }
    this.resident.delete(childId)
    activation.releaseSlot()
    // A manual stop is an implicit, user-owned child cancellation. Its
    // settlement belongs in the child's lifecycle event, not in a parent
    // notice that could add work to the preserved root queue.
    if (stoppedParent === undefined) {
      this.notifySettlement(activation, activation.observer.terminal(failure))
    }
    this.releaseOwnership(childId)
    activation.observer.settle(failure)
    if (failure !== undefined) throw failure
  }

  /** Tell the durable direct parent how this Activation ended. */
  private notifySettlement(activation: Activation, terminal: ActivationTerminal): void {
    if (!activation.announced) return
    try {
      const parent = this.ctx.agents.get(activation.parentSession)
      if (parent === undefined) return
      const message = createSettlementMessage(activation.childId, terminal)
      if (this.closingTeardownFor(parent) !== undefined) {
        parent.inject(message)
        return
      }
      this.sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')
    } catch (error: unknown) {
      if (error instanceof AgentDisposedError) return
      this.ctx.logger.warn(
        `subagent "${activation.childId}" settlement notice was not delivered to its parent: `
        + errorChain(error),
      )
    }
  }

  /** Request a best-effort final session flush before closing natural-settlement admission. */
  private async flushFinalState(activation: Activation): Promise<void> {
    const child = activation.handle.agent
    try {
      await child.ctx.sessions.flush(child.session)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" best-effort final session flush failed; `
        + `the persisted state may be unavailable or stale on resume: ${errorChain(error)}`,
      )
    }
  }
}
