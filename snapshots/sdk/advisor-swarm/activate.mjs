/** Activate the optional modes before the recorded root's first model request. */
export const name = 'snapshot-advisor-swarm-activation'
export const inject = ['settings']
export { AGENT_SWARM } from '../../../packages/subagent/tool-swarm/lib/index.js'

import { apply as applySwarm, inject as swarmInject } from '../../../packages/subagent/tool-swarm/lib/index.js'

/** @param {import('@mutantcat/cordis').Context} ctx - Composed runtime services. */
export function apply(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.parentSession !== undefined) return
    agent.ctx.plugin(Object.assign((pluginCtx, config) => applySwarm(pluginCtx, config, agent.session), {
      inject: swarmInject,
    }), { provider: 'spawn', maxConcurrency: 1, maxItems: 8 })
    await ctx.settings.update('advisor-mode', {
      enabled: true,
      model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    })
    agent.session.append('swarm/mode', { active: true })
  })
}
