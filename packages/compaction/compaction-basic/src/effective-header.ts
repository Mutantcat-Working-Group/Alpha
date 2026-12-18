/**
 * Resolve the request envelope compaction should price against.
 *
 * A durable `model/selection` is written as soon as the user switches models,
 * while the next `request/header` is only logged when a request is. Pricing
 * and summarization therefore fold both event streams instead of reading only
 * the latest request snapshot.
 *
 * @module @mutantcat/dsh-compaction-basic/effective-header
 */

import {
  canonicalHeader,
  SessionLogOffset,
  SessionSeq,
} from '@mutantcat/dsh-session'
import type {
  EpochHeader,
  Session,
  SessionEvent,
  SessionLogOffset as SessionLogOffsetType,
} from '@mutantcat/dsh-session'
import type { LlmCallConfig } from '@mutantcat/dsh-llm'

type Route = {
  readonly provider?: string | undefined
  readonly model?: string | undefined
}
type Selection = {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: LlmCallConfig['reasoningEffort']
}

interface FoldState {
  consumedSeq: SessionLogOffsetType
  pending: Selection | undefined
  header: EpochHeader | undefined
}

/**
 * Incremental fold state keyed by the live Session object. It is retained only
 * while that Session survives, so identical ids in different lifecycles never
 * share pending selections or headers.
 */
const foldStates = new WeakMap<Session, FoldState>()

function isSelection(value: unknown): value is Selection {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.provider === 'string'
    && candidate.provider.length > 0
    && typeof candidate.model === 'string'
    && candidate.model.length > 0
    && (candidate.reasoningEffort === undefined
      || (typeof candidate.reasoningEffort === 'string'
        && candidate.reasoningEffort.length > 0))
}

function sameSelection(left: Selection | undefined, right: Selection): boolean {
  return left !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/**
 * Advance one cached fold through events appended since its previous read.
 * @param state - cached fold state to advance in place.
 * @param event - next committed Session event.
 */
function foldEvent(state: FoldState, event: SessionEvent): void {
  if (event.type === 'request/header') {
    const header = canonicalHeader(event.data.header)
    state.header = header
    const used: Selection = {
      provider: header.config.provider,
      model: header.config.model,
      ...(header.config.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: header.config.reasoningEffort }),
    }
    if (sameSelection(state.pending, used)) state.pending = undefined
    return
  }
  // `model/selection` is a log-only event contributed by the API Session
  // controller. It is structural here so compaction-basic does not depend
  // on the API package.
  if ((event as { type: string }).type !== 'model/selection') return
  const data = (event as { data?: unknown }).data
  if (isSelection(data)) state.pending = { ...data }
}

/**
 * Fold pending model-selection intent and durable request headers incrementally.
 * @param session - Session supplying the append-only event log.
 * @returns the pending selection, if one remains, and the latest durable header.
 */
function foldSelection(session: Session): FoldState {
  let state = foldStates.get(session)
  if (state === undefined) {
    state = {
      consumedSeq: SessionLogOffset(0),
      pending: undefined,
      header: undefined,
    }
    foldStates.set(session, state)
  }

  while (state.consumedSeq < session.seq) {
    // Contiguous session seqs index the durable log; existing Session history read, migration deferred.
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(SessionSeq(state.consumedSeq))!
    foldEvent(state, event)
    state.consumedSeq = SessionLogOffset(state.consumedSeq + 1)
  }
  return state
}

/**
 * Build a canonical request header for a changed model route while retaining
 * the conversation's tools. Sampling scalars and adapter defaults belong to
 * the previous route and are intentionally not carried over.
 * @param header - previous durable header, when one exists.
 * @param selection - pending provider/model/reasoning effort.
 * @returns a detached canonical header for the pending route.
 */
function headerForSelection(header: EpochHeader | undefined, selection: Selection): EpochHeader {
  return canonicalHeader({
    config: {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    },
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
  })
}

/**
 * Build an AgentOptions-only route header when no durable request header exists.
 * @param fallback - proposed AgentOptions provider/model route.
 * @returns a canonical header, or undefined when either field is unusable.
 */
function headerFromFallback(fallback: Route | undefined): EpochHeader | undefined {
  if (fallback === undefined
    || typeof fallback.provider !== 'string'
    || fallback.provider.length === 0
    || typeof fallback.model !== 'string'
    || fallback.model.length === 0) {
    return undefined
  }
  return canonicalHeader({ config: { provider: fallback.provider, model: fallback.model } })
}

/**
 * Resolve the effective header under model-selection semantics.
 *
 * `latest` distinguishes a durable route (a logged header or pending
 * selection) from an AgentOptions-only fallback, which pressure policy treats
 * as route-less.
 * @param session - Session supplying durable selection/header events.
 * @param fallback - AgentOptions route used when durable state is absent.
 * @returns the effective canonical header and whether it came from durable
 *   session state.
 */
export function effectiveCompactionHeader(
  session: Session,
  fallback: Route | undefined,
): { header: EpochHeader | undefined; latest: boolean } {
  const { pending, header } = foldSelection(session)
  if (pending !== undefined) {
    return { header: headerForSelection(header, pending), latest: true }
  }
  if (header !== undefined) return { header, latest: true }
  return { header: headerFromFallback(fallback), latest: false }
}

/**
 * Read the latest durable request header for overflow recovery, which must
 * price the request that actually failed rather than a newer pending choice.
 * @param session - Session supplying durable request headers.
 * @param fallback - AgentOptions route used before any request header exists.
 * @returns the latest recorded header, or an AgentOptions header when no
 *   header was logged.
 */
export function overflowCompactionHeader(
  session: Session,
  fallback: Route | undefined,
): EpochHeader | undefined {
  const { header } = foldSelection(session)
  return header ?? headerFromFallback(fallback)
}
