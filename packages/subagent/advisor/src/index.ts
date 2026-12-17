/**
 * Optional advisor tool over the existing spawn provider. The advisor route
 * lives in Host settings; spawning a child never changes the parent route.
 * @module @mutantcat/dsh-advisor
 */

import type { Context } from '@mutantcat/cordis'
import { defineTool } from '@mutantcat/dsh-tools'
import { ReasoningEffortId, type ContentBlock } from '@mutantcat/dsh-llm'
import type { SubagentResult, SubagentRun } from '@mutantcat/dsh-subagent'
import {
  ADVISOR_SETTINGS_NAMESPACE, AdvisorSettingsSchema, type AdvisorSettings,
} from '@mutantcat/dsh-advisor-mode'
import type {} from '@mutantcat/dsh-settings'

export const name = 'advisor'
export const inject = ['tools', 'subagents', 'settings']

interface AskAdvisorArgs {
  question: string
  context?: string
}

function advisorSettings(ctx: Context): Partial<AdvisorSettings> {
  return (ctx.settings.get(ADVISOR_SETTINGS_NAMESPACE) ?? {})
}

/**
 * Keep only a reasoning effort the advisor route advertises. A stale saved
 * effort must not prevent the advisor from starting after the model changes.
 */
async function advisorOptions(
  ctx: Context,
  provider: string,
  model: string,
  effort: string | undefined,
) {
  let resolvedEffort = effort
  if (resolvedEffort !== undefined) {
    const llm = ctx.get('llm')
    try {
      const info = llm === undefined ? undefined : await llm.resolveModelInfo(provider, model)
      if (info !== undefined && info.reasoning?.efforts.some(level => level.id === resolvedEffort) !== true) {
        resolvedEffort = undefined
      }
    } catch {
      // Provider readiness owns the failure; keep the saved effort when no
      // capability answer exists so a missing adapter cannot silently drop it.
    }
  }
  return {
    provider,
    model,
    ...resolvedEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(resolvedEffort) },
  }
}

function outputText(result: SubagentResult): string {
  return result.output
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function failure(result: SubagentResult): string {
  const reason = result.stopReason === 'completed' ? undefined : `advisor run ended: ${result.stopReason}`
  if (reason === undefined) return ''
  const diagnostic = result.diagnostic === undefined ? '' : `\nDiagnostic: ${result.diagnostic}`
  const partial = outputText(result)
  return `${reason}${diagnostic}${partial === '' ? '' : `\nPartial output:\n${partial}`}`
}

async function settle(run: SubagentRun): Promise<string> {
  let result: SubagentResult
  try {
    result = await run.result
  } finally {
    await run.dispose()
  }
  const error = failure(result)
  if (error !== '') throw new Error(error)
  return outputText(result)
}

function promptOf(args: AskAdvisorArgs): ContentBlock[] {
  return [{
    type: 'text',
    text: args.context === undefined
      ? `Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\n${args.question}`
      : `Advise the executor on this question. Return advice only; do not change files.\n\nQuestion:\n${args.question}\n\nContext:\n${args.context}`,
  }]
}

/**
 * Register ask_advisor only while advisor mode has a configured model.
 * @param ctx - Host context owning the settings, subagent, and tool services.
 */
export function apply(ctx: Context): void {
  ctx.settings.register(ADVISOR_SETTINGS_NAMESPACE, AdvisorSettingsSchema)
  let disposeTool: (() => void) | undefined
  ctx.effect(() => () => {
    disposeTool?.()
    disposeTool = undefined
  }, 'advisor: tool lifetime')
  const reconcile = (): void => {
    const settings = advisorSettings(ctx)
    const available = settings.enabled === true && settings.model !== undefined
      && ctx.subagents.getProvider('spawn') !== undefined
    if (!available) {
      disposeTool?.()
      disposeTool = undefined
      return
    }
    if (disposeTool !== undefined) return
    disposeTool = ctx.tools.register(defineTool({
      name: 'ask_advisor',
      description: 'Ask the configured advisor model for guidance. The advisor runs separately and does not change the executor model or session route.',
      parameters: {
        question: { type: 'string', required: true, description: 'The question for the advisor.' },
        context: { type: 'string', description: 'Relevant code, constraints, or prior findings; the advisor does not inherit this conversation.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: (value).text }],
      },
      isConcurrencySafe: () => true,
      async execute(raw, exec) {
        const args = raw
        const current = advisorSettings(ctx)
        const model = current.model
        if (current.enabled !== true || model === undefined) {
          throw new Error('advisor mode is disabled or has no advisor model')
        }
        const parent = exec.agent
        if (parent === undefined) throw new Error('ask_advisor requires a calling agent')
        exec.signal.throwIfAborted()
        const run = await ctx.subagents.start('spawn', {
          label: 'Advisor',
          prompt: promptOf(args),
          parent,
          signal: exec.signal,
          agentOptions: await advisorOptions(ctx, model.provider, model.model, model.reasoningEffort),
          toolFilter: { deny: ['ask_advisor'] },
        })
        return { text: await settle(run) }
      },
    }))
  }
  ctx.on('settings/updated', (namespace) => {
    if (namespace === ADVISOR_SETTINGS_NAMESPACE) reconcile()
  })
  ctx.on('subagent/provider-added', (provider) => {
    if (provider.name === 'spawn') reconcile()
  })
  ctx.on('subagent/provider-removed', (provider) => {
    if (provider === 'spawn') reconcile()
  })
  reconcile()
}
