import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createEditTool } from '../../tools/filesystem/edit-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { defaultEditOperations, defaultWriteOperations } from '../../tools/operations'
import { isPathDeniedForRead, resolveWorkspacePath } from './path-policy'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'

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

  it('user configures deniedReadPaths when resolving workspace paths, then matching files, directories, aliases, and ADS are flagged', async () => {
    const workspace = await createWorkspace()
    await mkdir(join(workspace, 'secrets'), { recursive: true })
    await mkdir(join(workspace, 'secrets-public'), { recursive: true })
    await writeFile(join(workspace, 'secrets', 'api.key'), 'secret')
    await writeFile(join(workspace, 'secrets-public', 'readme.md'), 'public')
    await symlink(join(workspace, 'secrets', 'api.key'), join(workspace, 'alias.txt'))

    const denied = ['secrets', join(workspace, 'providers.db')]

    const inDeniedDir = await resolveWorkspacePath(workspace, 'secrets/api.key', {
      deniedReadPaths: denied
    })
    expect(inDeniedDir.isDeniedRead).toBe(true)

    const viaAlias = await resolveWorkspacePath(workspace, 'alias.txt', {
      deniedReadPaths: denied
    })
    expect(viaAlias.isDeniedRead).toBe(true)

    const adsDenied = await resolveWorkspacePath(workspace, 'providers.db:$DATA', {
      allowMissing: true,
      deniedReadPaths: denied
    })
    expect(adsDenied.isDeniedRead).toBe(true)

    const siblingDir = await resolveWorkspacePath(workspace, 'secrets-public/readme.md', {
      deniedReadPaths: denied
    })
    expect(siblingDir.isDeniedRead).toBe(false)
    expect(await isPathDeniedForRead(workspace, siblingDir, denied)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')(
    'user faces a symlink swap on canonical target when writing or editing, then O_NOFOLLOW and queued revalidation reject it',
    async () => {
      const workspace = await createWorkspace()
      const outsideFile = join(workspace, '..', 'outside-target.txt')
      await writeFile(outsideFile, 'outside-original')
      const symlinkPath = join(workspace, 'swapped-link.txt')
      await symlink(outsideFile, symlinkPath)

      await expect(defaultWriteOperations.writeFile(symlinkPath, 'pwned')).rejects.toThrow(/ELOOP/)
      await expect(defaultEditOperations.readFile(symlinkPath)).rejects.toThrow(/ELOOP/)
      expect(await readFile(outsideFile, 'utf8')).toBe('outside-original')

      // Legitimate in-workspace symlink still works via canonical path resolution.
      const realTarget = join(workspace, 'real.txt')
      await writeFile(realTarget, 'hello world')
      const localLink = join(workspace, 'local-link.txt')
      await symlink(realTarget, localLink)
      const signal = new AbortController().signal

      await createEditTool().execute(
        { file_path: 'local-link.txt', old_string: 'hello', new_string: 'hi' },
        { cwd: workspace, toolCallId: 'edit-link', signal }
      )
      expect(await readFile(realTarget, 'utf8')).toBe('hi world')

      // Revalidation inside withFileMutationQueue blocks a symlink swap during Write before writing.
      let writeCalledAfterSwap = false
      const writeTool = createWriteTool({
        operations: {
          async exists() {
            return true
          },
          async mkdir() {
            await unlink(localLink)
            await symlink(outsideFile, localLink)
          },
          async writeFile(targetPath, content) {
            writeCalledAfterSwap = true
            await defaultWriteOperations.writeFile(targetPath, content)
          }
        }
      })

      await expect(
        writeTool.execute(
          { file_path: 'local-link.txt', content: 'pwned-via-write' },
          { cwd: workspace, toolCallId: 'w-swap', signal }
        )
      ).rejects.toThrow(/changed|inside the session workspace/)
      expect(writeCalledAfterSwap).toBe(false)
      expect(await readFile(outsideFile, 'utf8')).toBe('outside-original')

      // Restore in-workspace symlink and verify Edit revalidation blocks a swap between read and write.
      await unlink(localLink)
      await symlink(realTarget, localLink)
      let editWriteCalledAfterSwap = false
      const editTool = createEditTool({
        operations: {
          async readFile(targetPath) {
            const content = await defaultEditOperations.readFile(targetPath)
            await unlink(localLink)
            await symlink(outsideFile, localLink)
            return content
          },
          async writeFile(targetPath, content) {
            editWriteCalledAfterSwap = true
            await defaultEditOperations.writeFile(targetPath, content)
          }
        }
      })

      await expect(
        editTool.execute(
          { file_path: 'local-link.txt', old_string: 'hi', new_string: 'pwned' },
          { cwd: workspace, toolCallId: 'e-swap', signal }
        )
      ).rejects.toThrow(/changed|inside the session workspace/)
      expect(editWriteCalledAfterSwap).toBe(false)
      expect(await readFile(realTarget, 'utf8')).toBe('hi world')
      expect(await readFile(outsideFile, 'utf8')).toBe('outside-original')
    }
  )
})
