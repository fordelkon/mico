import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WorkspaceFilePreviewSchema,
  WorkspaceFileTreeSchema,
  WorkspaceGitChangesSchema,
  WorkspaceGitFileDiffSchema
} from '@shared/ipc/schemas/workspace-inspector'
import { afterEach, describe, expect, it } from 'vitest'

import { Workspaces } from './index'
import {
  getWorkspaceGitChanges,
  getWorkspaceGitFileDiff,
  listWorkspaceFiles,
  readWorkspaceFilePreview
} from './inspector'
import { MAX_GIT_CHANGES } from './inspector/changes-tracker'
import { MAX_PREVIEW_BYTES } from './inspector/file-tree'
import { MAX_DIFF_BYTES } from './inspector/git-diff'
import { probeGitWorkspace } from './inspector/git-runner'

const FAKE_ANTHROPIC_KEY = 'sk-ant-api03-1234567890abcdef1234567890'
const FAKE_GOOGLE_KEY = 'AIzaSyD1234567890abcdefghijklmnopqrstuv'

function runGitIn(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue
      if (key.toUpperCase().startsWith('GIT_')) continue
      env[key] = value
    }
    env.GIT_TERMINAL_PROMPT = '0'
    env.LC_ALL = 'C'
    execFile(
      'git',
      ['-C', cwd, ...args],
      { env, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        if (error) rejectPromise(error)
        else resolvePromise(stdout)
      }
    )
  })
}

async function initGitRepo(repoDir: string): Promise<void> {
  await runGitIn(repoDir, ['-c', 'init.defaultBranch=main', 'init', '--quiet'])
  await runGitIn(repoDir, ['config', 'user.name', 'Test User'])
  await runGitIn(repoDir, ['config', 'user.email', 'test@example.com'])
}

describe('workspace-inspector', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createTempDir(prefix = 'mico-inspector-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it('user lists workspace files when noisy dirs and symlinks exist, then skips them in preorder', async () => {
    const parent = await createTempDir()
    const root = join(parent, 'workspace')
    const outsideFile = join(parent, 'outside.txt')
    await mkdir(join(root, '.git'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(root, 'dist'), { recursive: true })
    await mkdir(join(root, 'src', 'utils'), { recursive: true })
    await writeFile(outsideFile, 'outside secret')
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    await writeFile(join(root, 'dist', 'bundle.js'), 'console.log(1)\n')
    await writeFile(join(root, '.DS_Store'), 'junk')
    await writeFile(
      join(root, 'src', 'utils', 'math.ts'),
      'export const add = (a: number, b: number) => a + b\n'
    )
    await writeFile(join(root, 'src', 'index.ts'), 'export * from "./utils/math"\n')
    await writeFile(join(root, 'README.md'), '# Demo\n')
    await symlink(outsideFile, join(root, 'escape-link.txt'))

    const result = await listWorkspaceFiles(root)

    expect(result.truncated).toBe(false)
    expect(result.entries.map((entry) => `${entry.kind}:${entry.depth}:${entry.path}`)).toEqual([
      'directory:0:src',
      'directory:1:src/utils',
      'file:2:src/utils/math.ts',
      'file:1:src/index.ts',
      'file:0:README.md'
    ])
    const readme = result.entries.find((entry) => entry.path === 'README.md')
    expect(readme?.size).toBe(Buffer.byteLength('# Demo\n', 'utf8'))
  })

  it('user lists a large workspace when caps apply, then entries truncate cleanly with breadth priority', async () => {
    const root = await createTempDir()
    await mkdir(join(root, 'alpha', 'nested', 'too-deep'), { recursive: true })
    await mkdir(join(root, 'zeta'), { recursive: true })
    await writeFile(join(root, 'alpha', 'a1.txt'), '1')
    await writeFile(join(root, 'alpha', 'a2.txt'), '2')
    await writeFile(join(root, 'alpha', 'nested', 'n1.txt'), '3')
    await writeFile(join(root, 'alpha', 'nested', 'too-deep', 'hidden.txt'), '4')
    await writeFile(join(root, 'zeta', 'z1.txt'), '5')
    await writeFile(join(root, 'top.md'), 'top')

    const capped = await listWorkspaceFiles(root, { maxEntries: 4, maxDepth: 2 })
    expect(capped.truncated).toBe(true)
    expect(capped.entries).toHaveLength(4)
    expect(capped.entries.map((entry) => entry.path)).toContain('alpha')
    expect(capped.entries.map((entry) => entry.path)).toContain('zeta')
    expect(capped.entries.map((entry) => entry.path)).toContain('top.md')

    const depthCapped = await listWorkspaceFiles(root, { maxEntries: 50, maxDepth: 2 })
    expect(depthCapped.truncated).toBe(true)
    expect(depthCapped.entries.every((entry) => entry.depth <= 2)).toBe(true)
    expect(depthCapped.entries.some((entry) => entry.path.includes('hidden.txt'))).toBe(false)
    const deep = await listWorkspaceFiles(root, { maxEntries: 1, query: 'HIDDEN' })
    expect(deep.truncated).toBe(false)
    expect(deep.entries.map((entry) => entry.path)).toEqual(['alpha/nested/too-deep/hidden.txt'])
    const touched = await listWorkspaceFiles(root, { maxEntries: 1, paths: ['zeta/z1.txt'] })
    expect(touched.entries.map((entry) => entry.path)).toEqual(['zeta/z1.txt'])
  })

  it('user previews a text file when secrets are present, then keys are redacted and language is inferred', async () => {
    const root = await createTempDir()
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(
      join(root, 'src', 'config.ts'),
      `export const anthropic = '${FAKE_ANTHROPIC_KEY}'\nexport const google = '${FAKE_GOOGLE_KEY}'\n`
    )

    const preview = await readWorkspaceFilePreview(root, 'src/config.ts')
    const validated = WorkspaceFilePreviewSchema.parse(preview)

    expect(validated.path).toBe('src/config.ts')
    expect(validated.isBinary).toBe(false)
    expect(validated.truncated).toBe(false)
    expect(validated.language).toBe('ts')
    expect(validated.redactedSecretsCount).toBe(2)
    expect(validated.text).toContain('[REDACTED_SECRET]')
    expect(validated.text).not.toContain(FAKE_ANTHROPIC_KEY)
    expect(validated.text).not.toContain(FAKE_GOOGLE_KEY)
  })

  it('user previews a file exceeding the byte cap when reading, then output is cleanly truncated', async () => {
    const root = await createTempDir()
    const totalBytes = MAX_PREVIEW_BYTES + 4096
    await writeFile(join(root, 'large.txt'), 'a'.repeat(totalBytes), 'utf8')

    const preview = await readWorkspaceFilePreview(root, 'large.txt')

    expect(preview.truncated).toBe(true)
    expect(preview.rawBytes).toBe(totalBytes)
    expect(Buffer.byteLength(preview.text, 'utf8')).toBe(MAX_PREVIEW_BYTES)
    expect(preview.isBinary).toBe(false)
    expect(preview.language).toBe('txt')
  })

  it('user previews a binary file when null bytes appear, then binary mode returns empty text', async () => {
    const root = await createTempDir()
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0x1a, 0x0a])
    await writeFile(join(root, 'logo.png'), payload)

    const preview = await readWorkspaceFilePreview(root, 'logo.png')

    expect(preview).toEqual({
      path: 'logo.png',
      text: '',
      rawBytes: payload.length,
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    })
  })

  it('user previews a path outside the workspace when using traversal or symlinks, then access is rejected', async () => {
    const parent = await createTempDir()
    const root = join(parent, 'workspace')
    const outsideDir = join(parent, 'outside-dir')
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(parent, 'outside.txt'), 'classified')
    await writeFile(join(outsideDir, 'secret.txt'), 'classified-dir')
    await symlink(join(parent, 'outside.txt'), join(root, 'file-link.txt'))
    await symlink(outsideDir, join(root, 'dir-link'))
    await symlink(join(parent, 'missing-target.txt'), join(root, 'dangling-link.txt'))

    await expect(readWorkspaceFilePreview(root, '../outside.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
    await expect(readWorkspaceFilePreview(root, 'src/../../outside.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
    await expect(readWorkspaceFilePreview(root, '/etc/hosts')).rejects.toThrow(
      'Workspace path must be relative.'
    )
    await expect(readWorkspaceFilePreview(root, 'src/a\0b.ts')).rejects.toThrow(
      'Invalid workspace relative path.'
    )
    await expect(readWorkspaceFilePreview(root, 'file-link.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
    await expect(readWorkspaceFilePreview(root, 'dir-link/secret.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
    await expect(readWorkspaceFilePreview(root, 'dangling-link.txt')).rejects.toThrow(/ENOENT/)
    await expect(getWorkspaceGitFileDiff(root, 'dangling-link.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
  })

  it('user inspects git state when outside a git repo, then empty non-repo results are returned', async () => {
    const root = await createTempDir()
    await writeFile(join(root, 'plain.txt'), 'hello\n')

    const changes = await getWorkspaceGitChanges(root)
    expect(changes).toEqual({
      isGitRepo: false,
      branch: null,
      files: [],
      truncated: false
    })

    const diff = await getWorkspaceGitFileDiff(root, 'plain.txt')
    expect(diff).toEqual({
      path: 'plain.txt',
      diff: '',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    })
  })

  it('user opens Changes when Git metadata is invalid, then the failure is distinct from a non-repository and hides raw paths', async () => {
    const root = await createTempDir()
    await writeFile(join(root, '.git'), 'invalid metadata')
    await writeFile(join(root, 'draft.txt'), 'draft')
    for (const request of [
      () => getWorkspaceGitChanges(root),
      () => getWorkspaceGitFileDiff(root, 'draft.txt')
    ]) {
      await expect(request()).rejects.toThrow(
        /^Git could not inspect this workspace\. Check the repository and retry\.$/
      )
    }
  })

  it('user opens several diffs when a probe is pending, then only concurrent requests share the result', async () => {
    const root = await createTempDir()
    const first = probeGitWorkspace(root)
    expect(probeGitWorkspace(root)).toBe(first)
    expect(await first).toBeNull()
    await initGitRepo(root)
    expect(await probeGitWorkspace(root)).toEqual({ prefix: '', branch: null, hasHead: false })
  })

  it('user inspects a git repo when files change across states, then status and unified diffs match', async () => {
    const repo = await createTempDir('mico-git-')
    await initGitRepo(repo)
    await writeFile(join(repo, 'tracked.ts'), 'export const value = 1\n')
    await writeFile(join(repo, 'to-delete.ts'), 'export const obsolete = true\n')
    await writeFile(join(repo, 'to-rename.ts'), 'export const moved = "yes"\n')
    await runGitIn(repo, ['add', '.'])
    await runGitIn(repo, ['commit', '-m', 'initial', '--quiet'])

    await writeFile(join(repo, 'tracked.ts'), 'export const value = 2\n')
    await writeFile(join(repo, 'staged.ts'), 'export const added = 3\n')
    await runGitIn(repo, ['add', 'staged.ts'])
    await runGitIn(repo, ['mv', 'to-rename.ts', 'renamed.ts'])
    await rm(join(repo, 'to-delete.ts'))
    await writeFile(
      join(repo, 'untracked.ts'),
      `const secret = '${FAKE_ANTHROPIC_KEY}'\nconsole.log(secret)\n`
    )

    const changes = await getWorkspaceGitChanges(repo)
    expect(changes.isGitRepo).toBe(true)
    expect(changes.branch).toBe('main')
    expect(changes.truncated).toBe(false)
    expect(changes.files).toEqual(
      expect.arrayContaining([
        { path: 'tracked.ts', status: 'modified', staged: false, unstaged: true },
        { path: 'staged.ts', status: 'added', staged: true, unstaged: false },
        {
          path: 'renamed.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          originalPath: 'to-rename.ts'
        },
        { path: 'to-delete.ts', status: 'deleted', staged: false, unstaged: true },
        { path: 'untracked.ts', status: 'untracked', staged: false, unstaged: true }
      ])
    )

    const modifiedDiff = await getWorkspaceGitFileDiff(repo, 'tracked.ts')
    expect(modifiedDiff.isBinary).toBe(false)
    expect(modifiedDiff.diff).toContain('-export const value = 1')
    expect(modifiedDiff.diff).toContain('+export const value = 2')

    const deletedDiff = await getWorkspaceGitFileDiff(repo, 'to-delete.ts')
    expect(deletedDiff.isBinary).toBe(false)
    expect(deletedDiff.diff).toContain('-export const obsolete = true')

    const untrackedDiff = await getWorkspaceGitFileDiff(repo, 'untracked.ts')
    expect(untrackedDiff.isBinary).toBe(false)
    expect(untrackedDiff.redactedSecretsCount).toBe(1)
    expect(untrackedDiff.diff).toContain('+++ b/untracked.ts')
    expect(untrackedDiff.diff).toContain("+const secret = '[REDACTED_SECRET]'")
    expect(untrackedDiff.diff).not.toContain(FAKE_ANTHROPIC_KEY)
  })

  it('user inspects git diffs when tracked files contain secrets or binary data, then secrets redact and binaries flag', async () => {
    const repo = await createTempDir('mico-git-secrets-')
    await initGitRepo(repo)
    await writeFile(join(repo, 'secrets.env'), 'TOKEN=placeholder\n')
    await writeFile(join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    await runGitIn(repo, ['add', '.'])
    await runGitIn(repo, ['commit', '-m', 'seed', '--quiet'])

    await writeFile(
      join(repo, 'secrets.env'),
      `ANTHROPIC=${FAKE_ANTHROPIC_KEY}\nGOOGLE=${FAKE_GOOGLE_KEY}\n`
    )
    await writeFile(join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe]))

    const secretDiff = await getWorkspaceGitFileDiff(repo, 'secrets.env')
    expect(secretDiff.isBinary).toBe(false)
    expect(secretDiff.redactedSecretsCount).toBe(2)
    expect(secretDiff.diff).toContain('[REDACTED_SECRET]')
    expect(secretDiff.diff).not.toContain(FAKE_ANTHROPIC_KEY)
    expect(secretDiff.diff).not.toContain(FAKE_GOOGLE_KEY)

    const binaryDiff = await getWorkspaceGitFileDiff(repo, 'blob.bin')
    expect(binaryDiff).toEqual({
      path: 'blob.bin',
      diff: '',
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    })
  })

  it('user inspects a git diff when changes exceed 128 KiB, then diff truncates at the byte cap', async () => {
    const repo = await createTempDir('mico-git-huge-diff-')
    await initGitRepo(repo)
    await writeFile(join(repo, 'huge.txt'), 'initial\n')
    await runGitIn(repo, ['add', 'huge.txt'])
    await runGitIn(repo, ['commit', '-m', 'seed', '--quiet'])

    const bigBody = Array.from({ length: 3000 }, (_, i) => `line-${i}-${'x'.repeat(60)}`).join('\n')
    await writeFile(join(repo, 'huge.txt'), `${bigBody}\n`)

    const result = await getWorkspaceGitFileDiff(repo, 'huge.txt')
    expect(result.truncated).toBe(true)
    expect(result.isBinary).toBe(false)
    expect(Buffer.byteLength(result.diff, 'utf8')).toBeLessThanOrEqual(MAX_DIFF_BYTES)
    expect(result.diff).toContain('diff --git a/huge.txt b/huge.txt')
  })

  it('user inspects an unborn git repository when no commit exists, then branch is null and diffs still render', async () => {
    const repo = await createTempDir('mico-git-unborn-')
    await initGitRepo(repo)
    await writeFile(join(repo, 'staged.ts'), 'export const unborn = true\n')
    await runGitIn(repo, ['add', 'staged.ts'])
    await writeFile(join(repo, 'draft.ts'), 'export const draft = 1\n')

    const changes = await getWorkspaceGitChanges(repo)
    expect(changes.isGitRepo).toBe(true)
    expect(changes.branch).toBeNull()
    expect(changes.files).toEqual(
      expect.arrayContaining([
        { path: 'staged.ts', status: 'added', staged: true, unstaged: false },
        { path: 'draft.ts', status: 'untracked', staged: false, unstaged: true }
      ])
    )

    const stagedDiff = await getWorkspaceGitFileDiff(repo, 'staged.ts')
    expect(stagedDiff.diff).toContain('+export const unborn = true')

    const draftDiff = await getWorkspaceGitFileDiff(repo, 'draft.ts')
    expect(draftDiff.diff).toContain('+export const draft = 1')
  })

  it('user inspects a workspace subdir when nested in a git repo, then sibling files and pathspec magic stay blocked', async () => {
    const repo = await createTempDir('mico-git-sub-')
    await initGitRepo(repo)
    const appDir = join(repo, 'packages', 'app')
    await mkdir(appDir, { recursive: true })
    await writeFile(join(repo, 'parent-secret.txt'), `key=${FAKE_ANTHROPIC_KEY}\n`)
    await writeFile(join(appDir, 'index.ts'), 'export const ok = 1\n')
    await runGitIn(repo, ['add', '.'])
    await runGitIn(repo, ['commit', '-m', 'init', '--quiet'])

    await writeFile(join(repo, 'parent-secret.txt'), `key=${FAKE_GOOGLE_KEY}\n`)
    await writeFile(join(appDir, 'index.ts'), 'export const ok = 2\n')

    const changes = await getWorkspaceGitChanges(appDir)
    expect(changes.isGitRepo).toBe(true)
    expect(changes.files).toEqual([
      { path: 'index.ts', status: 'modified', staged: false, unstaged: true }
    ])

    // Pathspec magic :(top) must be treated literally and never read files outside appDir.
    const magicDiff = await getWorkspaceGitFileDiff(appDir, ':(top)parent-secret.txt')
    expect(magicDiff.diff).toBe('')
    await expect(getWorkspaceGitFileDiff(appDir, '../../parent-secret.txt')).rejects.toThrow(
      'Path escapes workspace root.'
    )
  })

  it('user inspects git status when changed files exceed the cap, then output truncates at 200 files', async () => {
    const repo = await createTempDir('mico-git-cap-')
    await initGitRepo(repo)
    const totalFiles = MAX_GIT_CHANGES + 5
    await Promise.all(
      Array.from({ length: totalFiles }, (_, index) =>
        writeFile(join(repo, `file-${String(index).padStart(3, '0')}.txt`), `n=${index}\n`)
      )
    )

    const changes = await getWorkspaceGitChanges(repo)
    expect(changes.isGitRepo).toBe(true)
    expect(changes.files).toHaveLength(MAX_GIT_CHANGES)
    expect(changes.truncated).toBe(true)
  })

  it('user invokes inspector wrappers on Workspaces when passing a projectId, then schema-valid data is returned', async () => {
    const userDataPath = await createTempDir('mico-workspaces-userdata-')
    const projectDir = await createTempDir('mico-workspaces-project-')
    await initGitRepo(projectDir)
    await writeFile(join(projectDir, 'app.ts'), 'export const version = 1\n')
    await runGitIn(projectDir, ['add', 'app.ts'])
    await runGitIn(projectDir, ['commit', '-m', 'init', '--quiet'])
    await writeFile(join(projectDir, 'app.ts'), 'export const version = 2\n')

    const workspaces = new Workspaces({
      getUserDataPath: () => userDataPath,
      createId: () => 'proj-inspector'
    })
    await workspaces.initialize()
    const project = await workspaces.addProject(projectDir)

    const tree = WorkspaceFileTreeSchema.parse(await workspaces.listFiles(project.id))
    expect(tree.projectId).toBe(project.id)
    expect(tree.entries.map((entry) => entry.path)).toEqual(['app.ts'])

    const preview = WorkspaceFilePreviewSchema.parse(
      await workspaces.readFilePreview(project.id, 'app.ts')
    )
    expect(preview.text).toBe('export const version = 2\n')

    const gitChanges = WorkspaceGitChangesSchema.parse(await workspaces.gitChanges(project.id))
    expect(gitChanges.projectId).toBe(project.id)
    expect(gitChanges.files).toEqual([
      { path: 'app.ts', status: 'modified', staged: false, unstaged: true }
    ])

    const gitDiff = WorkspaceGitFileDiffSchema.parse(
      await workspaces.gitFileDiff(project.id, 'app.ts')
    )
    expect(gitDiff.diff).toContain('+export const version = 2')

    await expect(workspaces.listFiles(projectDir)).rejects.toThrow('Project does not exist.')
    await expect(workspaces.readFilePreview(projectDir, 'app.ts')).rejects.toThrow(
      'Project does not exist.'
    )
    await expect(workspaces.gitChanges(projectDir)).rejects.toThrow('Project does not exist.')
    await expect(workspaces.gitFileDiff(projectDir, 'app.ts')).rejects.toThrow(
      'Project does not exist.'
    )
  })
})
