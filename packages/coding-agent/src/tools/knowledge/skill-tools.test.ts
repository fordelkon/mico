import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createSkillSnapshot } from '../../knowledge/skills/snapshot'
import { skillDiscovery } from '../../runtime/step/skill-discovery'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import type { ToolCall } from '@mico/agent-core'

afterEach(removeTemporaryPaths)

describe('skill tools', () => {
  it('user asks in Chinese when a relevant skill sorts last, then only eligible matches are suggested', async () => {
    const cwd = await createTemporaryWorkspace('mico-shortlist-')
    const home = await createTemporaryWorkspace('mico-home-')
    for (const name of [
      'private',
      'z-audit',
      ...Array.from({ length: 8 }, (_, i) => 'other' + i)
    ]) {
      const base = join(cwd, '.agents/skills', name)
      await mkdir(base, { recursive: true })
      const description = name.startsWith('other') ? 'unrelated '.repeat(95) : '检查数据库迁移'
      await writeFile(
        join(base, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: ${name === 'private'}\n---\nPrivate body`
      )
    }
    const discovery = skillDiscovery(await createSkillSnapshot(cwd, home))
    expect(discovery.summary).toContain('SearchSkills')
    expect(discovery.summary).not.toContain('unrelated')
    const suggestion = discovery.suggest('请检查数据库迁移是否安全')
    expect(suggestion).toContain('project-agents:z-audit')
    expect(suggestion).not.toMatch(/private|Private body|unrelated/)
    expect(discovery.suggest('Explain how the app works')).toBe('')
    expect(discovery.suggest('Use $z-audit')).toContain('project-agents:z-audit')
  })

  it('user searches when the catalog spans pages, then exact matches lead and manual skills stay hidden', async () => {
    const cwd = await createTemporaryWorkspace('mico-catalog-')
    const home = await createTemporaryWorkspace('mico-home-')
    for (const name of ['hidden', 'review', ...Array.from({ length: 12 }, (_, i) => 'other' + i)]) {
      const base = join(cwd, '.agents/skills', name)
      await mkdir(base, { recursive: true })
      await writeFile(
        join(base, 'SKILL.md'),
        `---\nname: ${name}\ndescription: review ${'例'.repeat(950)}\ndisable-model-invocation: ${name === 'hidden'}\n---\nPrivate body`
      )
    }
    const registry = createWorkspaceTools(cwd, { skills: await createSkillSnapshot(cwd, home) })
    const ids: string[] = []
    let offset = 0
    do {
      const { result } = await registry.execute(
        {
          toolName: 'SearchSkills',
          toolCallId: 'search',
          input: { query: 'review', offset }
        },
        new AbortController().signal
      )
      expect(result.isError).toBe(false)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
      expect(result.output).not.toContain('Private body')
      expect(result.output).not.toContain('baseDirectory')
      const page = JSON.parse(result.output)
      for (const skill of page.skills) ids.push(skill.id)
      offset = page.nextOffset
    } while (offset && ids.length <= 13)
    expect(ids[0]).toBe('project-agents:review')
    expect(ids).not.toContain('project-agents:hidden')
    expect(new Set(ids).size).toBe(13)
    expect(ids).toHaveLength(13)
  })

  it('user selects a manual skill when tools run, then only that request gains access', async () => {
    const cwd = await createTemporaryWorkspace('mico-manual-skill-')
    const home = await createTemporaryWorkspace('mico-manual-home-')
    const base = join(cwd, '.agents/skills/manual')
    await mkdir(base, { recursive: true })
    await writeFile(
      join(base, 'SKILL.md'),
      '---\nname: manual\ndescription: Manual\ndisable-model-invocation: true\n---\nPrivate instructions'
    )
    await writeFile(join(base, 'reference.md'), 'Manual reference')
    const snapshot = await createSkillSnapshot(cwd, home)
    const signal = new AbortController().signal
    const blocked = createWorkspaceTools(cwd, { skills: snapshot })
    const authorized = createWorkspaceTools(cwd, {
      skills: snapshot,
      authorizedSkillIds: ['project-agents:manual']
    })
    const calls: ToolCall[] = [
      { toolCallId: 'load', toolName: 'LoadSkill', input: { skill_id: 'manual' } },
      {
        toolCallId: 'resource',
        toolName: 'ReadSkillResource',
        input: { skill_id: 'manual', relative_path: 'reference.md' }
      }
    ]
    for (const call of calls) {
      expect((await blocked.execute(call, signal)).result).toMatchObject({
        isError: true,
        output: expect.stringContaining('explicit user invocation')
      })
      expect((await authorized.execute(call, signal)).result).toMatchObject({ isError: false })
      expect((await blocked.execute(call, signal)).result.isError).toBe(true)
    }
  })

  it('user registers skill tools when entering a workspace, then their history allowance exceeds the default', async () => {
    const cwd = await createTemporaryWorkspace('mico-skill-budget-')
    const home = await createTemporaryWorkspace('mico-skill-home-')
    const snapshot = await createSkillSnapshot(cwd, home)
    const registry = createWorkspaceTools(cwd, { skills: snapshot })

    const budgets = registry.historyBudgets
    expect(budgets.get('LoadSkill')).toBe(256 * 1024)
    expect(budgets.get('ReadSkillResource')).toBe(256 * 1024)
    expect(budgets.get('Read')).toBe(64 * 1024)
  })

  it('user invokes a skill when it lives outside the workspace, then only scoped resources are readable', async () => {
    const cwd = await createTemporaryWorkspace('mico-skill-workspace-')
    const home = await createTemporaryWorkspace('mico-skill-home-')
    const base = join(home, '.agents', 'skills', 'review')
    await mkdir(base, { recursive: true })
    await writeFile(
      join(base, 'SKILL.md'),
      '---\nname: review\ndescription: Review code\n---\nInspect before editing.'
    )
    await writeFile(join(base, 'reference.md'), 'Reference text')
    const snapshot = await createSkillSnapshot(cwd, home)
    const registry = createWorkspaceTools(cwd, { skills: snapshot })
    const signal = new AbortController().signal
    const [loaded, resource] = await registry.executeBatch({
      calls: [
        { toolCallId: 'load', toolName: 'LoadSkill', input: { skill_id: 'user-agents:review' } },
        {
          toolCallId: 'resource',
          toolName: 'ReadSkillResource',
          input: { skill_id: 'user-agents:review', relative_path: 'reference.md' }
        }
      ],
      signal
    })
    const generic = await registry.execute(
      { toolCallId: 'generic', toolName: 'Read', input: { file_path: join(base, 'reference.md') } },
      signal
    )
    const escape = await registry.execute(
      {
        toolCallId: 'escape',
        toolName: 'ReadSkillResource',
        input: { skill_id: 'user-agents:review', relative_path: '../private.md' }
      },
      signal
    )
    expect(loaded.result).toMatchObject({
      isError: false,
      output: expect.stringContaining('Inspect before editing.')
    })
    expect(resource.result).toMatchObject({
      isError: false,
      output: expect.stringContaining('Reference text')
    })
    expect(generic.result.isError).toBe(true)
    expect(escape.result.isError).toBe(true)
  })

  it('user searches skills with facets, negative triggers, and missing queries when browsing, then ranking and abstention stay accurate', async () => {
    const cwd = await createTemporaryWorkspace('mico-skill-facets-')
    const home = await createTemporaryWorkspace('mico-skill-facets-home-')
    await mkdir(join(cwd, '.agents/skills/web-style'), { recursive: true })
    await writeFile(
      join(cwd, '.agents/skills/web-style/SKILL.md'),
      '---\nname: web-style\ndomain: frontend\ndescription: Use for CSS layouts. Do not use for SQL migrations — use db-migrate instead.\n---\nStyle guide.'
    )
    await mkdir(join(home, '.agents/skills/db-migrate'), { recursive: true })
    await writeFile(
      join(home, '.agents/skills/db-migrate/SKILL.md'),
      '---\nname: db-migrate\ndomain: database\ndescription: Use when verifying SQL database migrations. Do not use for CSS.\n---\nMigration steps.'
    )

    const snapshot = await createSkillSnapshot(cwd, home)
    const registry = createWorkspaceTools(cwd, { skills: snapshot })
    const signal = new AbortController().signal

    const projectOnly = JSON.parse(
      (
        await registry.execute(
          { toolCallId: 's1', toolName: 'SearchSkills', input: { scope: 'project' } },
          signal
        )
      ).result.output
    )
    expect(projectOnly.skills.map((s: { name: string }) => s.name)).toEqual(['web-style'])

    const dbOnly = JSON.parse(
      (
        await registry.execute(
          {
            toolCallId: 's2',
            toolName: 'SearchSkills',
            input: { query: 'SQL migrations', domain: 'database' }
          },
          signal
        )
      ).result.output
    )
    expect(dbOnly.skills.map((s: { name: string }) => s.name)).toEqual(['db-migrate'])

    const missing = JSON.parse(
      (
        await registry.execute(
          { toolCallId: 's3', toolName: 'SearchSkills', input: { query: 'quantum compiler' } },
          signal
        )
      ).result.output
    )
    expect(missing.skills).toEqual([])
    expect(missing.abstained).toBe(true)
    expect(missing.corpusMissing).toBe(true)
    expect(missing.unmatchedTerms).toEqual(['quantum', 'compiler'])

    const loaded = await registry.execute(
      { toolCallId: 'l1', toolName: 'LoadSkill', input: { skill_id: 'db-migrate' } },
      signal
    )
    expect(loaded.result.isError).toBe(false)
    expect(loaded.result.output).toContain('Check scope/preconditions')
    expect(loaded.result.output).toContain('Migration steps.')
  })
})
