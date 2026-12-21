/** The shipped headless patch must retain every service the runner reads. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@mutantcat/cordis'
import Loader from '@mutantcat/cordis-plugin-loader'
import Include, { entryListSchema } from '@mutantcat/cordis-plugin-include'
import { afterEach, expect, it } from 'vitest'
import * as yaml from 'js-yaml'

interface Observed {
  inject: string[]
  hasLlm: boolean
  config?: unknown
}

const disposers: (() => Promise<void>)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('boots the shipped patch with the runner dependencies and lazy startup config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-headless-composition-'))
  tempDirs.push(dir)
  const observed: Observed = { inject: [], hasLlm: false }
  const parsed = yaml.load(
    readFileSync(resolve(import.meta.dirname, '../cordis.patch.yml'), 'utf8'),
    { schema: entryListSchema },
  )
  if (!Array.isArray(parsed)) throw new TypeError('headless patch must parse to a patch list')
  const rows = parsed.flatMap((patch): Record<string, unknown>[] =>
    typeof patch === 'object' && patch !== null
      ? (patch as { insert?: Record<string, unknown>[] }).insert ?? []
      : [],
  )
  const runnerRow = rows.find(row => row.id === 'headless-runner')
  if (runnerRow === undefined) throw new Error('headless patch must mount headless-runner')
  const runnerInject = runnerRow.inject
  if (!Array.isArray(runnerInject)) throw new TypeError('headless-runner inject must be an array')
  const globals = globalThis as unknown as { __headlessComposition: Observed }
  globals.__headlessComposition = observed
  writeFileSync(join(dir, 'base.mjs'), 'export function apply() {}\n')
  writeFileSync(join(dir, 'startup.mjs'), `
export function apply(ctx) { ctx.provide('headlessStartup', { task: 'composition task', json: true }) }
`)
  globals.__headlessComposition.inject = runnerInject.filter((name): name is string => typeof name === 'string')
  writeFileSync(join(dir, 'runner.mjs'), `
export const inject = globalThis.__headlessComposition.inject
export function apply(ctx, config) {
  globalThis.__headlessComposition.hasLlm = ctx.llm !== undefined
  globalThis.__headlessComposition.config = config
}
`)
  writeFileSync(join(dir, 'cordis.yml'), [
    '- id: system-prompt',
    `  name: ${pathToFileURL(join(dir, 'base.mjs')).href}`,
    '- id: tools',
    `  name: ${pathToFileURL(join(dir, 'base.mjs')).href}`,
    '- id: hmr',
    `  name: ${pathToFileURL(join(dir, 'base.mjs')).href}`,
    '',
  ].join('\n'))

  const ctx = new Context()
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.provide('agentDefaultModel', {} as never)
  ctx.provide('agents', {} as never)
  ctx.provide('sessions', {} as never)
  ctx.provide('llm', {} as never)
  await ctx.loader.create({
    name: 'cordis:include',
    config: {
      path: pathToFileURL(join(dir, 'cordis.yml')).href,
      patches: [{
        insert: [
          { id: 'headless-startup', name: pathToFileURL(join(dir, 'startup.mjs')).href },
          { ...runnerRow, name: pathToFileURL(join(dir, 'runner.mjs')).href },
        ],
      }],
    },
  })
  await ctx.loader.await()
  disposers.push(async () => { await ctx.fiber.dispose() })

  expect(observed.hasLlm).toBe(true)
  expect(observed.inject).toEqual(expect.arrayContaining(['agentDefaultModel', 'agents', 'sessions', 'llm', 'headlessStartup']))
  expect(observed.config).toEqual({ task: 'composition task', sessionId: undefined, json: true })
})
