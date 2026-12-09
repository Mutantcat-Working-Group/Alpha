/**
 * Session feedback: the `feedback/record` event, its command-independent
 * producer, the `sessionFeedback` Host Remote a product surface records
 * through, and an optional human-facing `/feedback` command. Recording appends
 * one authoritative log-only event and does not start model work. The append
 * is eager but unflushed, so acknowledgement reports that the entry is logged,
 * not that it reached disk.
 * @module @mutantcat/dsh-command-feedback
 */

import type { Context } from '@mutantcat/cordis'
import z from '@mutantcat/schemastery'
import { CommandDefinitionId } from '@mutantcat/dsh-commands/brand'
import type { CommandInvocation, CommandResult } from '@mutantcat/dsh-commands'
import type { Session } from '@mutantcat/dsh-session'
import { getOrCreateAnonymousUserId } from '@mutantcat/dsh-anonymous-user-id'
import { TypertRemoteService, Remote } from '@mutantcat/dsh-typert-protocol'
import type {
  FeedbackCategory,
  FeedbackRecord,
  SessionFeedbackRecordRequest,
  SessionFeedbackRecordResult,
} from './types.ts'

export type * from './types.ts'

/**
 * Every feedback category in the order product surfaces present them; each
 * surface owns its localized labels.
 */
export const FEEDBACK_CATEGORIES = [
  'task-result',
  'instruction-following',
  'product-interaction',
  'service-stability',
  'resource-cost',
  'security-privacy-permission',
  'other',
] as const satisfies readonly FeedbackCategory[]

export const name = 'command-feedback'
export const inject = ['commands']

/** Session feedback composition options. */
export interface Config {
  /** Register the human-facing `/feedback` command; defaults to true. */
  readonly command?: boolean
}

/** Schemastery config for the optional `/feedback` command. */
export const Config: z<Config> = z.object({
  command: z.boolean().default(true),
})

const USAGE = 'Usage: /feedback <text>'

declare module '@mutantcat/cordis' {
  interface Context {
    sessionFeedback: SessionFeedbackService
  }
}

/**
 * Record feedback independently of any UI trigger. Surrounding whitespace is
 * discarded and a blank text is recorded as absent; an entry with neither
 * text nor category is still recorded.
 * @param session - session the feedback describes.
 * @param entry - human-authored remark and its category.
 */
export function recordFeedback(session: Session, entry: FeedbackRecord): void {
  const text = entry.text?.trim() ?? ''
  session.append('feedback/record', {
    ...(text.length === 0 ? {} : { text }),
    ...(entry.category === undefined ? {} : { category: entry.category }),
  })
}

/**
 * Validate, record, and acknowledge one feedback entry. Returning an error
 * leaves no `feedback/record` event.
 * @param invocation - receiving agent, raw command input, and UI cancellation.
 * @returns an acknowledgement containing the receiving session and anonymous
 * user ids, or a usage error when no feedback text was supplied.
 */
function executeFeedbackCommand(invocation: CommandInvocation): CommandResult {
  if (invocation.rawInput.trim().length === 0) {
    return { kind: 'error', text: `Feedback text is required. ${USAGE}` }
  }
  recordFeedback(invocation.agent.session, { text: invocation.rawInput })
  return {
    kind: 'success',
    text: `Feedback recorded for session ${invocation.agent.session.id}\nAnonymous user: ${getOrCreateAnonymousUserId()}.`,
  }
}

/** Host Remote through which a product surface records a Session-level remark. */
export class SessionFeedbackService extends TypertRemoteService {
  static inject = ['sessions']

  /**
   * @param ctx - Host context carrying the live Session store.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionFeedback')
  }

  /**
   * Record one remark on a live Session.
   * @param request - target Session plus the optional text and category.
   * @returns the recorded postcondition, or `session-not-found` when no live
   * Session carries the id.
   */
  @Remote('record')
  record(request: SessionFeedbackRecordRequest): Promise<SessionFeedbackRecordResult> {
    const session = this.ctx.sessions.get(request.sessionId)
    if (session === undefined) {
      return Promise.resolve({ ok: false, error: { code: 'session-not-found', sessionId: request.sessionId } })
    }
    recordFeedback(session, request)
    return Promise.resolve({ ok: true, value: { recorded: true } })
  }
}

/**
 * Mount the `sessionFeedback` Remote and, unless disabled by configuration,
 * register the global `/feedback` command for every composed command adapter.
 * @param ctx - Host context.
 * @param config - optional command registration policy.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(SessionFeedbackService)
  if (config.command !== false) {
    ctx.commands.register({
      definitionId: CommandDefinitionId('@mutantcat/dsh-command-feedback'),
      name: 'feedback',
      description: 'Record feedback about this session',
      input: { hint: '<text>' },
      recordInput: false,
      handler: executeFeedbackCommand,
    })
  }
}
