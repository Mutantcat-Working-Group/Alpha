/** Deterministic Skill catalog setup for recorded-session replay. */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Whether a Session fixture records a model-visible Skill catalog message.
 * @param content - Serialized Session JSONL records.
 * @returns whether any user message is a Skill catalog.
 */
export function fixturePublishesSkillCatalog(content: string): boolean {
  return content.split('\n').some((line) => {
    if (line.trim().length === 0) return false
    const record = JSON.parse(line) as Record<string, unknown>
    const data = record['data'] as Record<string, unknown> | undefined
    const source = data?.['source'] as Record<string, unknown> | undefined
    return record['type'] === 'user/message' && source?.['kind'] === 'skill-catalog'
  })
}

/**
 * Seed the project Skill whose normalized catalog appears in a recorded fixture.
 * @param cwd - Isolated scenario workspace.
 */
export async function seedSnapshotSkill(cwd: string): Promise<void> {
  const target = join(cwd, '.dsh', 'skills', 'snapshot-fixture', 'SKILL.md')
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, [
    '---',
    'name: snapshot-fixture',
    'description: Deterministic skill catalog fixture for recorded-session replay.',
    '---',
    '',
    'This skill only makes skill discovery independent of the host environment.',
    '',
  ].join('\n'))
}

/**
 * Read whether the selected Session fixture records a model-visible Skill catalog.
 * @param file - Selected Session JSONL fixture path.
 * @returns whether any user message is a Skill catalog.
 */
export async function fixtureFilePublishesSkillCatalog(file: string): Promise<boolean> {
  return fixturePublishesSkillCatalog(await readFile(file, 'utf8'))
}
