import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createEditTool } from '../../tools/filesystem/edit-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { defaultEditOperations, defaultWriteOperations } from '../../tools/operations/filesystem'
import {
  getPathProtectionTier,
  isPathDeniedForRead,
  isSensitiveCredentialPath,
  isTier0ProtectedRelativePath,
  resolveWorkspacePath,
  SAFE_ENV_TEMPLATE_NAMES,
  type PathProtectionTier
} from './path-policy'
import { captureLockedTestBaselines } from '../../governance/verification/locked-tests'
import { captureWorkspaceSnapshot } from '../../governance/verification/workspace-hash'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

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

  it.each<[string, PathProtectionTier, boolean]>([
    ['.git/config', 0, false],
    ['.husky/pre-commit', 0, false],
    ['.mico/state.json', 0, false],
    ['.claude/settings.json', 0, false],
    ['.agents/helper.ts', 0, false],
    ['.cursor/rules.md', 0, false],
    ['.cursor/rules/inject.mdc', 0, false],
    ['.codex/config.toml', 0, false],
    ['.pi/settings.json', 0, false],
    ['.gemini/config.json', 0, false],
    ['.gemini/settings.json', 0, false],
    ['.vscode/settings.json', 0, false],
    ['.idea/workspace.xml', 0, false],
    ['.devcontainer/devcontainer.json', 0, false],
    ['.direnv/env', 0, false],
    ['skills/demo/SKILL.md', 0, false],
    ['.agents/skills/demo/SKILL.md', 0, false],
    ['.github/skills/demo/SKILL.md', 0, false],
    ['.github/skills/demo/reference.txt', 0, false],
    ['.cargo/config.toml', 0, false],
    ['crates/app/.cargo/config.toml', 0, false],
    ['.gitmodules', 0, false],
    ['.gitattributes', 0, false],
    ['.gitconfig', 0, false],
    ['.pre-commit-config.yaml', 0, false],
    ['.envrc', 0, false],
    ['.bashrc', 0, false],
    ['.bash_login', 0, false],
    ['.zshrc', 0, false],
    ['.zshenv', 0, false],
    ['.zlogin', 0, false],
    ['.profile', 0, false],
    ['config.fish', 0, false],
    ['.env', 0, true],
    ['.env.local', 0, true],
    ['.env.production', 0, true],
    ['.npmrc', 0, true],
    ['packages/core/.npmrc', 0, true],
    ['.yarnrc', 0, true],
    ['.yarnrc.yml', 0, true],
    ['.netrc', 0, true],
    ['.pypirc', 0, true],
    ['package.json', 1, false],
    ['packages/app/package.json', 1, false],
    ['pnpm-workspace.yaml', 1, false],
    ['Cargo.toml', 1, false],
    ['Makefile', 1, false],
    ['GNUmakefile', 1, false],
    ['justfile', 1, false],
    ['pyproject.toml', 1, false],
    ['setup.py', 1, false],
    ['setup.cfg', 1, false],
    ['conftest.py', 1, false],
    ['.github/workflows/ci.yml', 1, false],
    ['.github/workflows/release.yml', 1, false],
    ['AGENTS.md', 1, false],
    ['AGENTS.override.md', 1, false],
    ['CLAUDE.md', 1, false],
    ['DESIGN.md', 1, false],
    ['src/index.ts', 2, false],
    ['.env.example', 2, false],
    ['.env.sample', 2, false],
    ['.env.template', 2, false],
    ['.env.dist', 2, false],
    ['.env.defaults', 2, false],
    ['config/.env.example', 2, false],
    ['.ENV.EXAMPLE:$DATA', 2, false]
  ])(
    'user resolves %s when inspecting 3-tier path protection, then tier is %s and sensitive is %s',
    async (relativePath, expectedTier, expectedSensitive) => {
      const workspace = await createWorkspace()
      expect(getPathProtectionTier(relativePath)).toBe(expectedTier)
      expect(isTier0ProtectedRelativePath(relativePath)).toBe(expectedTier === 0)
      expect(isSensitiveCredentialPath(relativePath)).toBe(expectedSensitive)

      const resolved = await resolveWorkspacePath(workspace, relativePath, { allowMissing: true })
      expect(resolved.protectionTier).toBe(expectedTier)
      expect(resolved.isHardLocked).toBe(expectedTier === 0)
      expect(resolved.isProtected).toBe(expectedTier < 2)
      expect(resolved.isSensitiveCredential).toBe(expectedSensitive)
    }
  )

  it('user points an env template symlink at a real credential when resolving paths, then canonical target enforces Tier 0', async () => {
    const workspace = await createWorkspace()
    await writeFile(join(workspace, '.env'), 'SECRET=1\n')
    await writeFile(join(workspace, 'package.json'), '{"name":"demo"}\n')
    await symlink(join(workspace, '.env'), join(workspace, '.env.example'))
    await symlink(join(workspace, 'package.json'), join(workspace, 'manifest-alias.txt'))

    expect(SAFE_ENV_TEMPLATE_NAMES).toContain('.env.example')

    const disguisedSecret = await resolveWorkspacePath(workspace, '.env.example')
    expect(disguisedSecret.protectionTier).toBe(0)
    expect(disguisedSecret.isHardLocked).toBe(true)
    expect(disguisedSecret.isProtected).toBe(true)
    expect(disguisedSecret.isSensitiveCredential).toBe(true)

    const disguisedManifest = await resolveWorkspacePath(workspace, 'manifest-alias.txt')
    expect(disguisedManifest.protectionTier).toBe(1)
    expect(disguisedManifest.isHardLocked).toBe(false)
    expect(disguisedManifest.isProtected).toBe(true)
    expect(disguisedManifest.isSensitiveCredential).toBe(false)
  })

  it('user snapshots workspace and locks tests when Tier 1 manifests and Tier 0 secrets coexist, then manifests track and Tier 0 skips', async () => {
    const workspace = await createWorkspace()
    await mkdir(join(workspace, '.github', 'workflows'), { recursive: true })
    await mkdir(join(workspace, '.github', 'skills', 'demo'), { recursive: true })
    await mkdir(join(workspace, '.agents'), { recursive: true })
    await writeFile(join(workspace, 'package.json'), '{"name":"demo"}\n')
    await writeFile(join(workspace, 'Cargo.toml'), '[package]\nname = "demo"\n')
    await writeFile(join(workspace, 'Makefile'), 'test:\n\techo ok\n')
    await writeFile(join(workspace, 'conftest.py'), 'import pytest\n')
    await writeFile(join(workspace, '.env.example'), 'PORT=3000\n')
    await writeFile(join(workspace, '.env'), 'API_KEY=secret\n')
    await writeFile(join(workspace, '.agents', 'helper.ts'), 'export const x = 1\n')
    await writeFile(join(workspace, '.github', 'workflows', 'ci.yml'), 'name: ci\n')
    await writeFile(join(workspace, '.github', 'skills', 'demo', 'SKILL.md'), '# skill\n')

    const snapshot = await captureWorkspaceSnapshot(workspace, resolveWorkspacePath)
    expect(snapshot.entries.has('package.json')).toBe(true)
    expect(snapshot.entries.has('Cargo.toml')).toBe(true)
    expect(snapshot.entries.has('Makefile')).toBe(true)
    expect(snapshot.entries.has('conftest.py')).toBe(true)
    expect(snapshot.entries.has('.env.example')).toBe(true)
    expect(snapshot.entries.has('.github/workflows/ci.yml')).toBe(true)
    expect(snapshot.entries.has('.env')).toBe(false)
    expect(snapshot.entries.has('.agents/helper.ts')).toBe(false)
    expect(snapshot.entries.has('.github/skills/demo/SKILL.md')).toBe(false)

    const locked = new Map<string, { readonly fullPath: string; readonly sha256: string }>()
    await captureLockedTestBaselines(
      workspace,
      ['conftest.py', 'package.json', '.env', '.agents/helper.ts'],
      locked,
      resolveWorkspacePath
    )
    expect(locked.has('conftest.py')).toBe(true)
    expect(locked.has('package.json')).toBe(true)
    expect(locked.has('.env')).toBe(false)
    expect(locked.has('.agents/helper.ts')).toBe(false)
  })
})
