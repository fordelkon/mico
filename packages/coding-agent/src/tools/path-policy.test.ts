import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveWorkspacePath } from './path-policy'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

describe('resolveWorkspacePath', () => {
  afterEach(() => removeTemporaryPaths())

  async function createWorkspace(): Promise<string> {
    const workspace = join(await createTemporaryWorkspace('mico-tool-path-'), 'workspace')
    await mkdir(workspace)
    return workspace
  }

  it.each([
    {
      label: 'lexical parent traversal',
      setup: async () => ({ requestedPath: '../secret.txt', allowMissing: false })
    },
    {
      label: 'file symlink escaping workspace',
      setup: async (workspace: string) => {
        const outside = join(workspace, '..', 'outside.txt')
        await writeFile(outside, 'secret')
        await symlink(outside, join(workspace, 'outside-link'))
        return { requestedPath: 'outside-link', allowMissing: false }
      }
    },
    {
      label: 'parent directory symlink escaping workspace',
      setup: async (workspace: string) => {
        const outsideDirectory = join(workspace, '..', 'outside')
        await mkdir(outsideDirectory)
        await symlink(outsideDirectory, join(workspace, 'linked-directory'))
        return { requestedPath: 'linked-directory/new.txt', allowMissing: true }
      }
    },
    {
      label: 'dangling symlink pointing outside workspace',
      setup: async (workspace: string) => {
        const outsideDirectory = join(workspace, '..', 'outside')
        await mkdir(outsideDirectory)
        await symlink(join(outsideDirectory, 'new.txt'), join(workspace, 'alias.txt'))
        return { requestedPath: 'alias.txt', allowMissing: true }
      }
    },
    {
      label: 'relative symlink with parent traversal escaping workspace',
      setup: async (workspace: string) => {
        const outsideDirectory = join(workspace, '..', 'outside')
        await mkdir(join(outsideDirectory, 'child'), { recursive: true })
        await symlink(join(outsideDirectory, 'child'), join(workspace, 'pivot'))
        await symlink('pivot/../new.txt', join(workspace, 'alias.txt'))
        return { requestedPath: 'alias.txt', allowMissing: true }
      }
    },
    {
      label: 'outside alias pointing back into workspace on read',
      setup: async (workspace: string) => {
        const outsideAlias = join(workspace, '..', 'outside-alias')
        await writeFile(join(workspace, 'file.txt'), 'contents')
        await symlink(workspace, outsideAlias, process.platform === 'win32' ? 'junction' : 'dir')
        return { requestedPath: join(outsideAlias, 'file.txt'), allowMissing: false }
      }
    },
    {
      label: 'outside alias pointing back into workspace on create',
      setup: async (workspace: string) => {
        const outsideAlias = join(workspace, '..', 'outside-alias')
        await symlink(workspace, outsideAlias, process.platform === 'win32' ? 'junction' : 'dir')
        return { requestedPath: join(outsideAlias, 'new.txt'), allowMissing: true }
      }
    },
    {
      label: 'chained parent traversals after dangling symlink',
      setup: async (workspace: string) => {
        const outsideRoot = join(workspace, '..', 'outside-chain')
        await symlink(join(outsideRoot, 'missing', 'deep'), join(workspace, 'dangling-pivot'))
        await symlink('dangling-pivot/../../escape.txt', join(workspace, 'alias.txt'))
        return { requestedPath: 'alias.txt', allowMissing: true }
      }
    }
  ])(
    'user resolves $label when accessing workspace paths, then escape is rejected',
    async ({ setup }) => {
      const workspace = await createWorkspace()
      const { requestedPath, allowMissing } = await setup(workspace)

      await expect(
        resolveWorkspacePath(workspace, requestedPath, { allowMissing })
      ).rejects.toThrow('Path must be inside the session workspace.')
    }
  )

  it('user opens an absolute path when workspace uses an alias, then the equivalent path is accepted', async () => {
    const root = await createTemporaryWorkspace('mico-tool-path-')
    const workspace = join(root, 'workspace')
    const workspaceAlias = join(root, 'workspace-alias')
    await mkdir(workspace)
    await symlink(workspace, workspaceAlias, process.platform === 'win32' ? 'junction' : 'dir')
    const filePath = join(workspaceAlias, 'file.txt')
    await writeFile(join(workspace, 'file.txt'), 'contents')

    await expect(resolveWorkspacePath(workspaceAlias, filePath)).resolves.toMatchObject({
      path: filePath
    })
  })

  it('user accesses ADS-suffixed or skill-root paths when resolving policy, then protected and credential flags hold', async () => {
    const workspace = await createWorkspace()

    const adsAgents = await resolveWorkspacePath(workspace, 'AGENTS.md:$DATA', {
      allowMissing: true
    })
    expect(adsAgents.isProtected).toBe(true)

    const adsNpmrc = await resolveWorkspacePath(workspace, '.npmrc :stream', {
      allowMissing: true
    })
    expect(adsNpmrc.isProtected).toBe(true)
    expect(adsNpmrc.isSensitiveCredential).toBe(true)

    const adsProtected = await resolveWorkspacePath(workspace, 'package.json:$DATA', {
      allowMissing: true
    })
    expect(adsProtected.isProtected).toBe(true)

    const skillDirTrailingSpace = await resolveWorkspacePath(workspace, 'skills /demo/SKILL.md', {
      allowMissing: true
    })
    expect(skillDirTrailingSpace.isProtected).toBe(true)

    const cargoConfig = await resolveWorkspacePath(workspace, 'crates/app/.cargo/config.toml', {
      allowMissing: true
    })
    expect(cargoConfig.isProtected).toBe(true)

    await writeFile(join(workspace, '.env.production'), 'KEY=1')
    await symlink(join(workspace, '.env.production'), join(workspace, 'public-alias.txt'))
    const viaAlias = await resolveWorkspacePath(workspace, 'public-alias.txt')
    expect(viaAlias.isSensitiveCredential).toBe(true)
    expect(viaAlias.canonical).toContain('.env.production')
  })

  it('user resolves DESIGN.md or nested AGENTS.md when checking write policy, then both are marked protected', async () => {
    const workspace = await createWorkspace()
    await mkdir(join(workspace, 'packages', 'foo'), { recursive: true })
    await writeFile(join(workspace, 'DESIGN.md'), '---\nbrand: "#000"\n---\n')
    await writeFile(join(workspace, 'packages', 'foo', 'AGENTS.md'), 'Scoped rules')
    await writeFile(join(workspace, 'packages', 'foo', 'notes.md'), 'Ordinary notes')

    const rootDesign = await resolveWorkspacePath(workspace, 'DESIGN.md')
    expect(rootDesign.isProtected).toBe(true)

    const nestedDesign = await resolveWorkspacePath(workspace, 'packages/ui/DESIGN.md', {
      allowMissing: true
    })
    expect(nestedDesign.isProtected).toBe(true)

    const adsDesign = await resolveWorkspacePath(workspace, 'DESIGN.md:$DATA', {
      allowMissing: true
    })
    expect(adsDesign.isProtected).toBe(true)

    const nestedAgents = await resolveWorkspacePath(workspace, 'packages/foo/AGENTS.md')
    expect(nestedAgents.isProtected).toBe(true)

    const ordinaryDoc = await resolveWorkspacePath(workspace, 'packages/foo/notes.md')
    expect(ordinaryDoc.isProtected).toBe(false)
  })
})
