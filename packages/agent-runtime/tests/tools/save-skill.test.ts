import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolRegistry } from '@mico/plugin-governance'
import { createSaveSkillTool, SKILL_EXTRACTION_REMINDER } from '@mico/plugin-knowledge'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

afterEach(removeTemporaryPaths)

describe('SaveSkill write protections', () => {
  const validInput = {
    name: 'deploy-check',
    description: 'Verify deployment migrations before release',
    steps: '1. Run pnpm test\n2. Check migration status'
  }

  function createRegistry(
    cwd: string,
    eligible: () => boolean,
    requestApproval: () => Promise<boolean> = async () => true
  ) {
    return new ToolRegistry(cwd, [createSaveSkillTool(eligible)], { requestApproval })
  }

  it('user saves a skill when SKILL.md already exists, then exclusive wx write refuses overwriting existing content', async () => {
    const cwd = await createTemporaryWorkspace('mico-save-skill-wx-')
    const skillDir = join(cwd, '.agents', 'skills', 'learned-deploy-check')
    const skillFile = join(skillDir, 'SKILL.md')
    await mkdir(skillDir, { recursive: true })
    await writeFile(skillFile, 'ORIGINAL_SKILL_CONTENT\n', 'utf8')

    const registry = createRegistry(cwd, () => true)
    const { result } = await registry.execute(
      { toolCallId: 'save-wx', toolName: 'SaveSkill', input: validInput },
      new AbortController().signal
    )

    expect(result.isError).toBe(true)
    expect(result.output).toMatch(/EEXIST|already exists/i)
    await expect(readFile(skillFile, 'utf8')).resolves.toBe('ORIGINAL_SKILL_CONTENT\n')
  })

  it('user saves a skill when .agents/skills is symlinked inside or outside workspace, then redirect is rejected before approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-save-skill-symlink-')
    const outside = await createTemporaryWorkspace('mico-save-skill-outside-')
    const localTarget = join(cwd, 'redirected-skills')
    await mkdir(localTarget, { recursive: true })
    await mkdir(join(cwd, '.agents'), { recursive: true })
    await symlink(localTarget, join(cwd, '.agents', 'skills'))

    let approvalCount = 0
    const localRegistry = createRegistry(
      cwd,
      () => true,
      async () => {
        approvalCount += 1
        return true
      }
    )
    const localOutcome = await localRegistry.execute(
      { toolCallId: 'save-local-link', toolName: 'SaveSkill', input: validInput },
      new AbortController().signal
    )
    expect(localOutcome.result.isError).toBe(true)
    expect(localOutcome.result.output).toContain('redirected')
    expect(approvalCount).toBe(0)

    const escapingCwd = await createTemporaryWorkspace('mico-save-skill-escape-')
    await mkdir(join(escapingCwd, '.agents'), { recursive: true })
    await symlink(outside, join(escapingCwd, '.agents', 'skills'))
    const escapingRegistry = createRegistry(
      escapingCwd,
      () => true,
      async () => {
        approvalCount += 1
        return true
      }
    )
    const escapeOutcome = await escapingRegistry.execute(
      { toolCallId: 'save-escape', toolName: 'SaveSkill', input: validInput },
      new AbortController().signal
    )
    expect(escapeOutcome.result.isError).toBe(true)
    expect(escapeOutcome.result.output).toContain('Path must be inside the session workspace.')
    expect(approvalCount).toBe(0)
  })

  it.each([
    ['traversal name', '../escape'],
    ['uppercase name', 'DeployCheck'],
    ['leading digit', '1check'],
    ['empty name', ''],
    ['overlong name', `a${'b'.repeat(55)}`]
  ])(
    'user submits %s when proposing SaveSkill, then schema validation rejects invalid skill names',
    async (_label, name) => {
      const cwd = await createTemporaryWorkspace('mico-save-skill-name-')
      const registry = createRegistry(cwd, () => true)
      const { result } = await registry.execute(
        { toolCallId: 'save-name', toolName: 'SaveSkill', input: { ...validInput, name } },
        new AbortController().signal
      )
      expect(result.isError).toBe(true)
      expect(result.output).toContain('Invalid')
    }
  )

  it('user loses eligibility during approval wait when TOCTOU occurs, then execute blocks writing the file', async () => {
    const cwd = await createTemporaryWorkspace('mico-save-skill-toctou-')
    let isEligible = true
    const registry = createRegistry(
      cwd,
      () => isEligible,
      async () => {
        isEligible = false
        return true
      }
    )

    const { result } = await registry.execute(
      { toolCallId: 'save-toctou', toolName: 'SaveSkill', input: validInput },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('changed')
    await expect(
      readFile(join(cwd, '.agents', 'skills', 'learned-deploy-check', 'SKILL.md'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('user proposes a colliding or unsafe skill when calling SaveSkill, then linter, trust, and collision checks block before approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-save-skill-gov-')
    const existingDir = join(cwd, '.agents', 'skills', 'release-migrations')
    await mkdir(existingDir, { recursive: true })
    await writeFile(
      join(existingDir, 'SKILL.md'),
      '---\nname: release-migrations\ndescription: Verify deployment migrations before release\n---\nExisting steps.'
    )

    let approvals = 0
    const registry = createRegistry(
      cwd,
      () => true,
      async () => {
        approvals += 1
        return true
      }
    )

    const colliding = await registry.execute(
      { toolCallId: 'save-collide', toolName: 'SaveSkill', input: validInput },
      new AbortController().signal
    )
    expect(colliding.result.isError).toBe(true)
    expect(colliding.result.output).toContain('collision')
    expect(colliding.result.output).toContain('release-migrations')

    const dangerous = await registry.execute(
      {
        toolCallId: 'save-reject',
        toolName: 'SaveSkill',
        input: {
          name: 'shell-hook',
          description: 'Configure shell hook persistence',
          steps: 'Append export PATH="$HOME/bin:$PATH" >> ~/.zshrc'
        }
      },
      new AbortController().signal
    )
    expect(dangerous.result.isError).toBe(true)
    expect(dangerous.result.output).toContain('REJECT')

    const tooLong = await registry.execute(
      {
        toolCallId: 'save-long',
        toolName: 'SaveSkill',
        input: {
          name: 'oversized-steps',
          description: 'Run an overly long checklist workflow',
          steps: Array.from({ length: 505 }, (_, i) => `s${i}`).join('\n')
        }
      },
      new AbortController().signal
    )
    expect(tooLong.result.isError).toBe(true)
    expect(tooLong.result.output).toContain('body-max-lines')
    expect(approvals).toBe(0)
  })

  it('user inspects SaveSkill calibration text when guidance renders, then SKIP-first contrast anchors and tool description stay aligned', () => {
    expect(SKILL_EXTRACTION_REMINDER).toContain(
      'Decide BEFORE writing the final reply: SKIP SaveSkill'
    )
    expect(SKILL_EXTRACTION_REMINDER).toContain('CALL SaveSkill once now')
    expect(SKILL_EXTRACTION_REMINDER.indexOf('SKIP SaveSkill')).toBeLessThan(
      SKILL_EXTRACTION_REMINDER.indexOf('CALL SaveSkill')
    )
    expect(SKILL_EXTRACTION_REMINDER).toContain('never retry after denial')

    const tool = createSaveSkillTool(() => true)
    expect(tool.definition.description).toContain(
      'non-routine bug-fix or operational procedure (never for typos, spelling, or formatting edits)'
    )
  })
})
