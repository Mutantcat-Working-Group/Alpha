import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@mutantcat/cordis'
import Loader from '@mutantcat/cordis-plugin-loader'
import Include from '@mutantcat/cordis-plugin-include'
import AgentRegistry from '@mutantcat/dsh-agent'
import CommandRuntime from '@mutantcat/dsh-commands'
import SessionStore, { SessionId } from '@mutantcat/dsh-session'
import SessionProjectionRegistry from '@mutantcat/dsh-session-projection'
import SubagentRuntime from '@mutantcat/dsh-subagent'
import SystemPrompt from '@mutantcat/dsh-system-prompt'
import ToolRuntime from '@mutantcat/dsh-tools'
import * as swarm from '../src/index.ts'

let root: string | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('tool-swarm Loader composition', () => {
  it('loads required services, validates config, registers the command, and unloads the projection', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-swarm-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@mutantcat/dsh-session'",
      "- name: '@mutantcat/dsh-session-projection'",
      "- name: '@mutantcat/dsh-system-prompt'",
      "- name: '@mutantcat/dsh-tools'",
      "- name: '@mutantcat/dsh-commands'",
      "- name: '@mutantcat/dsh-subagent'",
      "- name: '@mutantcat/dsh-agent'",
      "- name: '@mutantcat/dsh-tool-swarm'",
      '  config:',
      "    provider: 'spawn'",
      '    maxConcurrency: 2',
      '    maxItems: 4',
      '',
    ].join('\n'))
    ctx = new Context()
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@mutantcat/dsh-session', SessionStore],
      ['@mutantcat/dsh-session-projection', SessionProjectionRegistry],
      ['@mutantcat/dsh-system-prompt', SystemPrompt],
      ['@mutantcat/dsh-tools', ToolRuntime],
      ['@mutantcat/dsh-commands', CommandRuntime],
      ['@mutantcat/dsh-subagent', SubagentRuntime],
      ['@mutantcat/dsh-agent', AgentRegistry],
      ['@mutantcat/dsh-tool-swarm', swarm],
    ])
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    const session = ctx.sessions.create(SessionId('loader-swarm'))
    expect(ctx.sessionProjections.stateOf(session, 'swarm')).toMatchObject({ active: false })
    expect([...ctx.loader.entries()].filter(entry => entry.fiber !== undefined && !entry.disabled)).not.toHaveLength(0)
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.name === '@mutantcat/dsh-tool-swarm')
    expect(entry?.fiber).toBeDefined()
    await entry?.fiber?.dispose()
    expect(ctx.sessionProjections.stateOf(session, 'swarm')).toBeUndefined()
  })
})
