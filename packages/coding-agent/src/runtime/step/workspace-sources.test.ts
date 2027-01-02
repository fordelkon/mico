import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RECOMMENDED_GUIDANCE_MAX_BYTES } from '../../workspace/project-guidance'
import { prepareWorkspaceSources } from './workspace-sources'

const temporaryPaths: string[] = []

async function createTemporaryWorkspace(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporaryPaths.push(path)
  return path
}

async function removeTemporaryPaths(): Promise<void> {
  await Promise.all(
    temporaryPaths.splice(0).map((path) =>
      rm(path, {
        force: true,
        recursive: true,
        maxRetries: process.platform === 'win32' ? 10 : 0,
        retryDelay: 100
      })
    )
  )
}

describe('prepareWorkspaceSources', () => {
  afterEach(removeTemporaryPaths)

  it('user selects a private home when one source is disabled, then the other remains available', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    const userHome = join(cwd, 'home')
    const base = join(userHome, '.agents', 'skills', 'review')
    await mkdir(base, { recursive: true })
    await writeFile(join(base, 'SKILL.md'), 'Private review instructions')
    await writeFile(join(cwd, 'AGENTS.md'), 'Project guidance')

    const skillsOnly = await prepareWorkspaceSources(cwd, { userHome, discoverGuidance: false })
    expect(skillsOnly.projectInstructions).toBeNull()
    expect(await skillsOnly.loadInvokedSkill('user-agents:review', 'review')).toContain(
      'Private review instructions'
    )

    const guidanceOnly = await prepareWorkspaceSources(cwd, { userHome, discoverSkills: false })
    expect(guidanceOnly.skills).toBeUndefined()
    expect(guidanceOnly.projectInstructions).toContain('Project guidance')
  })

  it('user supplies guidance when empty or outside a workspace, then discovery respects the override', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    await writeFile(join(cwd, 'AGENTS.md'), 'Project guidance')
    const empty = await prepareWorkspaceSources(cwd, { projectGuidance: '', discoverSkills: false })
    expect(empty.projectInstructions).toBe('')

    const detached = await prepareWorkspaceSources(null, {
      projectGuidance: 'Explicit guidance',
      discoverGuidance: false
    })
    expect(detached.projectInstructions).toBe('Explicit guidance')
    expect(detached.skills).toBeUndefined()
  })

  it('user changes guidance when a snapshot exists, then its captured sources remain stable', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    const base = join(cwd, '.agents', 'skills', 'review')
    await mkdir(base, { recursive: true })
    const path = join(base, 'SKILL.md')
    await writeFile(
      path,
      '---\nname: review\ndescription: Original description\n---\nOriginal body'
    )
    await writeFile(join(cwd, 'AGENTS.md'), 'Original guidance')
    const turn = await prepareWorkspaceSources(cwd)
    await writeFile(path, '---\nname: review\ndescription: Changed description\n---\nChanged body')
    await writeFile(join(cwd, 'AGENTS.md'), 'Changed guidance')

    expect(turn.projectInstructions).toContain('Original guidance')
    expect(turn.skills.skills.find((skill) => skill.name === 'review')?.description).toBe(
      'Original description'
    )
    expect(await turn.loadInvokedSkill('project-agents:review', 'review')).toContain(
      'Original body'
    )
    expect(await turn.skills.load('project-agents:review')).toContain('Original body')
    const refreshed = await prepareWorkspaceSources(cwd)
    expect(refreshed.projectInstructions).toContain('Changed guidance')
    expect(await refreshed.loadInvokedSkill('project-agents:review', 'review')).toContain(
      'Changed body'
    )
  })

  it('user selects a stale name when a skill is model-only, then invocation stays forbidden', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    const base = join(cwd, '.agents', 'skills', 'hidden')
    await mkdir(base, { recursive: true })
    await writeFile(
      join(base, 'SKILL.md'),
      '---\nname: hidden\ndescription: Model only\nuser-invocable: false\n---\nInstructions'
    )
    const turn = await prepareWorkspaceSources(cwd, { userHome: join(cwd, 'home') })
    await expect(turn.loadInvokedSkill('project-agents:hidden', 'old')).rejects.toThrow(
      'cannot be invoked by users'
    )
  })

  it('user invokes a stale identity when a turn starts, then names cannot select another skill', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    const base = join(cwd, '.agents', 'skills', 'review')
    await mkdir(base, { recursive: true })
    await writeFile(
      join(base, 'SKILL.md'),
      '---\nname: review\ndescription: Review\n---\nInstructions'
    )
    const turn = await prepareWorkspaceSources(cwd)

    await expect(turn.loadInvokedSkill('review', 'review')).rejects.toThrow('Unknown skill')
    await expect(turn.loadInvokedSkill('project-agents:review', 'renamed')).rejects.toThrow(
      'The selected skill identity changed.'
    )
  })

  it('user prepares workspace sources when guidance exceeds 32 KiB, then root guidance byte diagnostics are reported', async () => {
    const cwd = await createTemporaryWorkspace('mico-sources-')
    const compact = 'Compact map'
    await writeFile(join(cwd, 'AGENTS.md'), compact)

    const smallSources = await prepareWorkspaceSources(cwd, { userHome: join(cwd, 'home') })
    expect(smallSources.rootGuidanceBytes).toBe(Buffer.byteLength(compact, 'utf8'))
    expect(smallSources.rootGuidanceExceedsRecommended).toBe(false)

    const oversized = 'G'.repeat(RECOMMENDED_GUIDANCE_MAX_BYTES + 128)
    await writeFile(join(cwd, 'AGENTS.md'), oversized)
    const largeSources = await prepareWorkspaceSources(cwd, { userHome: join(cwd, 'home') })
    expect(largeSources.rootGuidanceBytes).toBe(RECOMMENDED_GUIDANCE_MAX_BYTES + 128)
    expect(largeSources.rootGuidanceExceedsRecommended).toBe(true)

    const overridden = await prepareWorkspaceSources(cwd, {
      discoverSkills: false,
      projectGuidance: oversized
    })
    expect(overridden.rootGuidanceBytes).toBe(RECOMMENDED_GUIDANCE_MAX_BYTES + 128)
    expect(overridden.rootGuidanceExceedsRecommended).toBe(true)

    const disabled = await prepareWorkspaceSources(cwd, {
      discoverSkills: false,
      discoverGuidance: false
    })
    expect(disabled.rootGuidanceBytes).toBe(0)
    expect(disabled.rootGuidanceExceedsRecommended).toBe(false)
  })
})
