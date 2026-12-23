import { fileURLToPath } from 'node:url'
import { agentEvents, type Agent } from '@mutantcat/dsh-agent'
import { ToolCallId } from '@mutantcat/dsh-llm'
import { boot, loadOverlayPatches } from '@mutantcat/dsh-app-boot'
import { SessionId } from '@mutantcat/dsh-session'
import type {} from '@mutantcat/dsh-skill'
import type {} from '@mutantcat/dsh-tools'
import { unsupportedInbox } from '@mutantcat/dsh-agent-loop-testkit'

const overlayPath = process.argv[2]
if (overlayPath === undefined) throw new Error('dsh-badge snapshot requires an overlay path')
const rootConfigPath = fileURLToPath(new URL('../../../../../packages/bundle/base/tests/fixtures/root.cordis.yml', import.meta.url))
const basePatchPath = fileURLToPath(new URL('../../../../../packages/bundle/base/cordis.patch.yml', import.meta.url))
const ctx = await boot('dsh-badge-snapshot', rootConfigPath, [
  ...loadOverlayPatches('dsh-badge-snapshot', basePatchPath),
  ...loadOverlayPatches('dsh-badge-snapshot', overlayPath),
])

try {
  const agentId = SessionId('dsh-badge-snapshot')
  const session = ctx.sessions.create(agentId, { meta: { cwd: process.cwd() } })
  const agent: Agent = {
    ctx,
    id: agentId,
    options: {},
    session,
    inbox: unsupportedInbox(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    steerPending: () => {}, steerPendingBatch: () => {},
    inject: () => { throw new Error('dsh-badge snapshot must receive the catalog at the step boundary') },
    cancel: () => {},
    interruptModelStep: () => false,
    pause: () => {},
    resume: () => {},
    wake: () => {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { messages: [], turn: 1, step: 1, signal: new AbortController().signal, inboxPreserved: false },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
  const catalog = decision.kind === 'enter'
    ? decision.messages.find(message => message.role === 'user'
      && message.source.kind === 'skill-catalog')?.content
    : undefined
  const summary = (await ctx.skills.list()).find(skill => skill.name === 'alpha-badge')
  const result = await ctx.tools.execute({
    callId: ToolCallId('dsh-badge-snapshot'),
    name: 'skill',
    arguments: { name: 'alpha-badge' },
    signal: new AbortController().signal,
  })
  process.stdout.write(`${JSON.stringify({ catalog: catalog ?? null, summary: summary ?? null, result })}\n`)
} finally {
  await ctx.fiber.dispose()
}
