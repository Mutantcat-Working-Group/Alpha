/**
 * The globally named `send_message`, `interrupt_agent`, and `wait_agent`
 * tools: thin model-facing adapters over `ctx.subagents.sendMessage()`,
 * `ctx.subagents.interrupt()`, and the live Agent inbox. They perform no
 * lifecycle routing of their own — residency, cold resume, interrupt
 * authorization, and inbox delivery belong to the agent and subagent services
 * — and they live apart from the provider-bound `@mutantcat/dsh-tool-subagent`
 * instances so multiple delegation tools share one control API.
 * @module @mutantcat/dsh-tool-subagent-control
 */

import type { Context } from '@mutantcat/cordis'
import { defineTool } from '@mutantcat/dsh-tools'
import type { ContentBlock } from '@mutantcat/dsh-llm'
import { SessionId } from '@mutantcat/dsh-session'
import type {} from '@mutantcat/dsh-subagent'
import { SubagentError } from '@mutantcat/dsh-subagent'
import { markAdjacentAgentSendMessageTool } from '@mutantcat/dsh-subagent/internal'
import { registerWaitAgent } from './wait-agent.ts'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents', 'agents']

/**
 * Register the `send_message`, `interrupt_agent`, and `wait_agent` tools.
 * @param ctx - context carrying the tool registry, subagent service, and live Agent registry.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(markAdjacentAgentSendMessageTool(defineTool({
    name: 'send_message',
    description:
      'Send a message to a direct continuable child by its name or agent id. If you are a resident continuable child, '
      + 'you may also target your direct parent. If the target is still working, the message steers its nearest step; '
      + 'if it is idle, the message starts a turn. This call returns no answer from the agent — only confirmation '
      + 'that the message was delivered. A failure means the message was NOT delivered.',
    parameters: {
      agent_id: {
        type: 'string',
        required: true,
        description: 'The name or agent id of your direct continuable child, or your direct parent when you are a resident continuable child.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the agent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message delivered to agent ${args.agent_id}`,
      }],
    },
    async execute(args, exec) {
      const sender = exec.agent
      if (!sender) {
        throw new Error('send_message requires a calling agent (exec.agent was undefined)')
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const messageId = await ctx.subagents.sendMessage(
        sender,
        await ctx.subagents.resolveName(sender, args.agent_id, exec.signal),
        message,
        { signal: exec.signal },
      )
      return { messageId }
    },
  })))

  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    description:
      'Request cancellation of a background agent\'s current turn by its name or agent id. The target may be your '
      + 'direct child or a deeper agent created under you. Only the current turn stops: messages already '
      + 'queued for the agent stay parked until a later send_message, agents it started keep running, and '
      + 'the agent itself stays available for follow-ups. This call returns as soon as the stop request is '
      + 'accepted, so the target may keep running briefly; interrupting an agent that already finished is '
      + 'an accepted no-op.',
    parameters: {
      agent_id: {
        type: 'string',
        required: true,
        description: 'The name or agent id of the running agent to interrupt.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for agent ${args.agent_id}`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new Error('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      let targetId: SessionId
      try {
        targetId = await ctx.subagents.resolveName(caller, args.agent_id, exec.signal)
      }
      catch (error: unknown) {
        // The runtime treats an absent durable id as an accepted no-op.
        if (!(error instanceof SubagentError) || error.code !== 'NOT_RESUMABLE') throw error
        targetId = SessionId(args.agent_id)
      }
      ctx.subagents.interrupt(targetId, { kind: 'ancestor', agent: caller })
      return Promise.resolve({ accepted: true })
    },
  }))

  registerWaitAgent(ctx)
}
