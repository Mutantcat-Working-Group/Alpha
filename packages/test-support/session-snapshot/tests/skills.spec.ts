import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixtureFilePublishesSkillCatalog, fixturePublishesSkillCatalog, seedSnapshotSkill } from '../src/skills.ts'

describe('recorded Skill catalog setup', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  it('detects catalog presence without depending on host skills', async () => {
    const record = { type: 'user/message', data: { source: { kind: 'skill-catalog', entries: [] } } }
    expect(fixturePublishesSkillCatalog(JSON.stringify(record))).toBe(true)
    expect(fixturePublishesSkillCatalog(JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' } } }))).toBe(false)
    expect(fixturePublishesSkillCatalog('')).toBe(false)

    const root = await mkdtemp(join(tmpdir(), 'dsh-snapshot-skill-'))
    roots.push(root)
    const file = join(root, 'session.jsonl')
    await writeFile(file, `${JSON.stringify(record)}\n`)
    expect(await fixtureFilePublishesSkillCatalog(file)).toBe(true)
  })

  it('seeds one valid project skill with stable contents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-snapshot-skill-'))
    roots.push(root)
    await seedSnapshotSkill(root)
    await seedSnapshotSkill(root)
    expect(await readFile(join(root, '.dsh', 'skills', 'snapshot-fixture', 'SKILL.md'), 'utf8')).toBe([
      '---',
      'name: snapshot-fixture',
      'description: Deterministic skill catalog fixture for recorded-session replay.',
      '---',
      '',
      'This skill only makes skill discovery independent of the host environment.',
      '',
    ].join('\n'))
  })
})
