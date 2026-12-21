/**
 * Default one-shot summarization and durable checkpoint framing.
 *
 * @module @mutantcat/dsh-compaction-basic/summarizer
 */

import type { Context } from '@mutantcat/cordis'
import {
  contentHasImage,
  fileHandleText,
  offloadedImageText,
  textOnlyImageText,
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
} from '@mutantcat/dsh-llm'
import { deepFreeze } from '@mutantcat/dsh-util-values'
import type {
  ContentBlock, FinishReason, GenerateOptions, ImageAttachmentAccessResolver,
  LlmImageRequestPricing, Message, RequestMessage, TokenUsage, ToolSchema,
} from '@mutantcat/dsh-llm'
import type { Agent } from '@mutantcat/dsh-agent'
import type { EpochHeader } from '@mutantcat/dsh-session'

type FileAttachmentRef = Extract<ContentBlock, { type: 'file' }>['attachment']

interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
}

/** One route-policy and capacity resolution reused for the whole compaction transaction. */
export interface SummaryPlan {
  readonly target: { readonly provider: string; readonly model: string }
  readonly maxTokens: number
  readonly inputBudget?: number
  readonly estimateContext?: SummarizationEstimateContext
}

/**
 * Resolve the exact auxiliary request target without starting a model call.
 * @param config - compaction backend configuration with optional explicit target fields.
 * @param agent - agent whose routed model fields provide the fallback target.
 * @param header - latest epoch header, whose config takes precedence over the agent fallback.
 * @returns provider/model pair that will receive the summarization request.
 */
export function resolveSummarizationTarget(
  config: SummaryConfig,
  agent: Agent,
  header?: EpochHeader,
): Pick<GenerateOptions, 'provider' | 'model'> {
  const latest = header?.config
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const agentTarget = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
    )
  }
  return target
}

/**
 * Conservatively price the complete auxiliary request, including its fixed
 * instruction, tool schemas, and every message block, before any provider
 * request is sent. Text is counted per code point: ASCII at 3.5 characters per
 * token and non-ASCII at one character per token, so CJK and escaped JSON do
 * not inherit the token meter's optimistic four-character density.
 * @param input - replayed conversation prefix to condense.
 * @returns heuristic input tokens, reserving headroom for tokenizer variance.
 */
export function estimateSummarizationInput(input: SummarizationInput): number {
  return estimateSummarizationInputWith(input, undefined)
}

/** Route-owned request projections used to price a soon-to-be-sent summary. */
export interface SummarizationEstimateContext {
  /** Exact image pricing for the resolved summary route, when it declares one. */
  readonly imageRequestPricing?: LlmImageRequestPricing
  /** Exact file-handle text for the mounted execution environment. */
  readonly fileRequestText?: (ref: FileAttachmentRef) => string
  /** Current access resolver for offloaded image placeholders. */
  readonly resolveImageAccess?: ImageAttachmentAccessResolver
}

/**
 * Price the complete auxiliary request under one resolved route policy.
 * @param input - replayed conversation prefix to condense.
 * @param context - optional exact route image/file projections.
 * @returns estimated input tokens, including fixed request framing.
 */
export function estimateSummarizationInputWith(
  input: SummarizationInput,
  context: SummarizationEstimateContext | undefined,
): number {
  let tokens = estimateText(COMPACTION_INSTRUCTION) + MESSAGE_OVERHEAD
  if (input.tools !== undefined) {
    tokens += TOOLS_OVERHEAD
    for (const tool of input.tools) tokens += estimateToolSchema(tool)
  }
  const images: Extract<ContentBlock, { type: 'image' }>[] = []
  for (const message of input.messages) {
    for (const block of message.content) {
      if (block.type !== 'image') continue
      images.push(block)
    }
  }
  const imagePrices = context?.imageRequestPricing?.priceImages(images) ?? []
  if (context?.imageRequestPricing !== undefined && imagePrices.length !== images.length) {
    throw new Error(
      `compaction: route image pricing answered ${imagePrices.length} prices for ${images.length} occurrences`,
    )
  }
  let imageCursor = 0
  let contentBlocks = 0
  for (const message of input.messages) {
    tokens += MESSAGE_OVERHEAD + estimateText(messageRoleFraming(message.role))
    if (message.content.length > 0) {
      tokens += CONTENT_OVERHEAD
      contentBlocks += message.content.length
    }
    for (const block of message.content) {
      if (block.type !== 'image') {
        tokens += estimateContentBlock(block, context)
        continue
      }
      const price = context?.imageRequestPricing === undefined
        ? undefined
        : imagePrices[imageCursor]
      imageCursor += 1
      if (price !== undefined) {
        tokens += price.visualTokens + estimateText(price.text) + BLOCK_OVERHEAD
        continue
      }
      tokens += estimateContentBlock(block, context)
    }
  }
  return tokens + Math.ceil(contentBlocks * 0.5)
}

/** Conservative character density for printable ASCII text. */
const ASCII_CHARS_PER_TOKEN = 3.5

/** Image safety ceiling used when no exact provider price is available at preflight. */
const IMAGE_TOKEN_CEILING = 1_600

/** JSON and message-role framing overhead, in tokens. */
const MESSAGE_OVERHEAD = 8

/** Tool-array and schema framing overhead, in tokens. */
const TOOLS_OVERHEAD = 12

/** Content-array framing overhead for one non-empty message. */
const CONTENT_OVERHEAD = 6

/** Per-block structural overhead for type tags, JSON keys, and delimiters. */
const BLOCK_OVERHEAD = 8

/** Monotonic increase: tokenization variance is estimated once per block. */
function estimateText(text: string): number {
  let ascii = 0
  let nonAscii = 0
  for (const character of text) {
    if (character.charCodeAt(0) <= 0x7f) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN) + nonAscii
}

/** Role framing sent alongside a typed message. */
function messageRoleFraming(role: Message['role']): string {
  return role
}

/** Conservative price for one tool schema, including escaped JSON property text. */
function estimateToolSchema(tool: ToolSchema): number {
  let tokens = BLOCK_OVERHEAD
  tokens += estimateText(tool.name) + estimateText(tool.description)
  tokens += tool.deferLoading === true ? 1 : 0
  tokens += estimateJsonValue(tool.parameters)
  return tokens
}

/**
 * Recursively price a JSON-compatible value without materializing its whole
 * serialized form. Keys, punctuation, and numeric literals all pay the ASCII
 * density; non-ASCII string content pays one token per code point.
 */
function estimateJsonValue(value: unknown): number {
  if (typeof value === 'string') return estimateText(JSON.stringify(value))
  if (value === null || typeof value === 'boolean') return 1
  if (typeof value === 'number') return Math.max(1, estimateText(String(value)))
  if (Array.isArray(value)) {
    let tokens = 2
    for (const item of value) tokens += 1 + estimateJsonValue(item)
    return tokens
  }
  if (typeof value === 'object') {
    let tokens = 2
    for (const [key, item] of Object.entries(value)) {
      tokens += 2 + estimateText(JSON.stringify(key)) + estimateJsonValue(item)
    }
    return tokens
  }
  return 1
}

/** Conservative price for one typed content block. */
function estimateContentBlock(
  block: ContentBlock,
  context: SummarizationEstimateContext | undefined,
): number {
  if (block.type === 'text' || block.type === 'reasoning') {
    return BLOCK_OVERHEAD + estimateText(block.text)
  }
  if (block.type === 'tool-call') {
    return BLOCK_OVERHEAD
      + estimateText(block.id)
      + estimateText(block.name)
      + estimateText(block.arguments)
  }
  if (block.type === 'tool-addition' || block.type === 'tool-removal') {
    return BLOCK_OVERHEAD + estimateText(JSON.stringify(block))
  }
  if (block.type === 'file') {
    const text = context?.fileRequestText === undefined
      ? fileHandleText(block.attachment, undefined)
      : context.fileRequestText(block.attachment)
    return BLOCK_OVERHEAD + estimateText(text)
  }
  if (block.offloaded === true) {
    return BLOCK_OVERHEAD + estimateText(
      offloadedImageText(block.attachment, context?.resolveImageAccess?.(block.attachment)),
    )
  }
  const ref = block.attachment
  const identity = ref.name === undefined ? String(ref.attachmentId) : `${JSON.stringify(ref.name)} (${ref.attachmentId})`
  return IMAGE_TOKEN_CEILING
    + BLOCK_OVERHEAD
    + estimateText(identity)
    + estimateText(textOnlyImageText(ref))
}

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * The summarization directive, delivered as the FINAL user message after the
 * replayed conversation rather than as a distinct summarizer system prompt.
 * Keeping the conversation's own system prompt, tools, and message prefix in
 * front of it makes the auxiliary call a genuine prefix of the last routed
 * request, so the provider's KV cache is reused instead of invalidated.
 */
const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface SummarizationInput {
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /** The derived system head, when present, followed by the shadowed region in surface order. */
  readonly messages: readonly Message[]
}

/** Safe summary content plus the exact auxiliary call envelope recorded with it. */
export type SummaryResult = {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  /** Provider-reported usage for this summarization request. */
  usage?: TokenUsage
} & (
  | {
    /** Complete provider output before the text-only summary projection. */
    rawOutput: ContentBlock[]
    /** Identifies exactly one call through this context's `ctx.llm.stream()`. */
    llmStreamCall: true
  }
  | {
    /** Optional complete output from an unmarked template, remote, or other summarizer. */
    rawOutput?: ContentBlock[]
    /** An unmarked result does not identify a call through this context's LLM seam. */
    llmStreamCall?: never
  }
)

/**
 * A default summarization request reached its output cap before completing
 * the checkpoint. Region transactions may retry it with a smaller balanced
 * prefix; custom summarizer failures with the same public code do not qualify.
 */
export class SummaryTokenCapError extends Error {
  /** Stable public failure code shared with other output-cap failures. */
  readonly code = 'MAX_TOKENS'

  constructor() {
    super('summarization truncated at the token cap (incomplete checkpoint)')
    this.name = 'SummaryTokenCapError'
  }
}

/**
 * Run the default cache-reusing `ctx.llm.stream()` summarization call: replay
 * the conversation prefix, then append the compaction instruction as the final
 * user message so the provider's warm prefix cache is reused.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies routed-model history, fallback model, and session id.
 * @param signal - optional cancellation forwarded to the adapter.
 * @param header - exact effective request header chosen for this compaction.
 * @param plan - precomputed route and capacity plan reused for this compaction transaction.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  signal?: AbortSignal,
  header?: EpochHeader,
  plan?: SummaryPlan,
): Promise<SummaryResult> {
  const target = plan?.target ?? resolveSummarizationTarget(config, agent, header)
  const maxTokens = plan?.maxTokens ?? config.maxTokens

  const assembler = new BlockAssembler()
  const messages: RequestMessage[] = [
    ...input.messages,
    deepFreeze({
      role: 'user',
      content: [{ type: 'text', text: COMPACTION_INSTRUCTION }],
    }),
  ]
  const options: GenerateOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    ...input.tools === undefined ? {} : { tools: [...input.tools] },
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish, assembler.usage, maxTokens)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing.
 * @param summary - safe text-only model output.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(summary: readonly ContentBlock[]): ContentBlock[] {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(
  finish: FinishReason,
  usage: TokenUsage | undefined,
  maxTokens: number,
): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      return new LlmError(finish.failure.message, finish.failure.code, finish.failure)
    }
    case 'max-tokens': {
      if (maxTokens >= 1024 && usage !== undefined && usage.outputTokens <= 16) {
        return new LlmError(
          'summarization input truncated the model output before reaching the token cap',
          CONTEXT_WINDOW_EXCEEDED_CODE,
        )
      }
      return new SummaryTokenCapError()
    }
    default:
      return undefined
  }
}

/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
