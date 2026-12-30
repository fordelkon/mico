import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { FileLeaseRegistry } from '../file-leases/registry'
import { inspectWorktreeDiff } from './diff'
import { computeWorkspaceTreeHash } from './hash'
import { executePatchTransaction } from '../patch-transaction/transaction'
import { WorktreePool } from './pool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'

afterEach(removeTemporaryPaths)

async function initGitRepo(cwd: string): Promise<void> {
  const env = buildHardenedGitEnv()
  await runGit('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd, env })
  await runGit('git', ['config', 'user.email', 'test@mico.local'], { cwd, env })
  await runGit('git', ['config', 'user.name', 'Mico Test'], { cwd, env })
  await writeFile(join(cwd, '.gitignore'), 'local-cache/\n*.local.json\n.env\nsecret-dir/\n')
  await writeFile(join(cwd, 'app.ts'), 'export const value = 1\n')
  await writeFile(join(cwd, 'package.json'), '{"name":"demo","version":"1.0.0"}\n')
  await runGit('git', ['add', '.gitignore', 'app.ts', 'package.json'], { cwd, env })
  await runGit('git', ['commit', '-m', 'init', '--quiet'], { cwd, env })
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('WorktreePool .worktreeinclude, non-mutating diff, manual merge/discard, and Tier-0/Tier-1 gate', () => {
  it('user configures .worktreeinclude when acquiring a worktree, then safe gitignored files copy while Tier-0 and escapes block', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-inc-main-')
    const outsideDir = await createTemporaryWorkspace('mico-wt-inc-outside-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-inc-pool-')
    await initGitRepo(mainCwd)

    await mkdir(join(mainCwd, 'local-cache'), { recursive: true })
    await writeFile(join(mainCwd, 'local-cache', 'fixtures.json'), '{"ok":true}\n')
    await writeFile(join(mainCwd, 'local-cache', 'skip.json'), '{"skip":true}\n')
    await writeFile(join(mainCwd, 'dev.local.json'), '{"mode":"dev"}\n')
    await writeFile(join(mainCwd, '.env'), 'SECRET_KEY=topsecret\n')
    await mkdir(join(mainCwd, 'secret-dir'), { recursive: true })
    await writeFile(join(mainCwd, 'secret-dir', 'private.txt'), 'classified\n')

    const outsideSecret = join(outsideDir, 'outside.txt')
    await writeFile(outsideSecret, 'outside-secret\n')
    await symlink(outsideSecret, join(mainCwd, 'local-cache', 'escape.local.json'))

    await writeFile(
      join(mainCwd, '.worktreeinclude'),
      [
        '# Include gitignored fixtures and local config',
        'local-cache/**',
        '!local-cache/skip.json',
        '*.local.json',
        '.env',
        '.git/HEAD',
        '../outside.txt',
        'secret-dir/**'
      ].join('\n')
    )

    const pool = new WorktreePool({
      mainCwd,
      poolRootDir,
      deniedReadPaths: ['secret-dir']
    })
    const lease = await pool.acquire('worker-include')

    expect(await readFile(join(lease.worktreePath, 'local-cache', 'fixtures.json'), 'utf8')).toBe(
      '{"ok":true}\n'
    )
    expect(await readFile(join(lease.worktreePath, 'dev.local.json'), 'utf8')).toBe(
      '{"mode":"dev"}\n'
    )
    // Negated rule respected.
    expect(await pathExists(join(lease.worktreePath, 'local-cache', 'skip.json'))).toBe(false)
    // Tier-0 .env blocked even though explicitly listed in .worktreeinclude.
    expect(await pathExists(join(lease.worktreePath, '.env'))).toBe(false)
    // External symlink blocked fail-closed.
    expect(await pathExists(join(lease.worktreePath, 'local-cache', 'escape.local.json'))).toBe(
      false
    )
    // deniedReadPaths blocked fail-closed.
    expect(await pathExists(join(lease.worktreePath, 'secret-dir', 'private.txt'))).toBe(false)

    await pool.cleanupAll()
  })

  it('user acquires a non-git worktree when .env and .worktreeinclude exist, then Tier-0 credentials stay excluded while local-cache fixtures copy', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-nongit-env-main-')
    const outsideDir = await createTemporaryWorkspace('mico-wt-nongit-env-outside-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-nongit-env-pool-')

    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await mkdir(join(mainCwd, 'local-cache'), { recursive: true })
    await mkdir(join(mainCwd, '.claude'), { recursive: true })
    await mkdir(join(mainCwd, 'secret-dir'), { recursive: true })

    await writeFile(join(mainCwd, 'src', 'app.ts'), 'export const value = 1\n')
    await writeFile(join(mainCwd, 'local-cache', 'fixture.json'), '{"multiplier":3}\n')
    await writeFile(join(mainCwd, '.env'), 'SECRET_TOKEN=must-never-copy\n')
    await writeFile(join(mainCwd, '.env.local'), 'LOCAL_SECRET=must-never-copy\n')
    await writeFile(join(mainCwd, '.env.example'), 'PUBLIC_EXAMPLE=safe\n')
    await writeFile(join(mainCwd, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n')
    await writeFile(join(mainCwd, '.netrc'), 'machine example.com password secret\n')
    await writeFile(join(mainCwd, '.claude', 'settings.json'), '{"token":"secret"}\n')
    await writeFile(join(mainCwd, 'secret-dir', 'private.txt'), 'classified\n')

    const outsideSecret = join(outsideDir, 'outside.txt')
    await writeFile(outsideSecret, 'outside-secret\n')
    await symlink(outsideSecret, join(mainCwd, 'local-cache', 'escape.json'))

    await writeFile(
      join(mainCwd, '.worktreeinclude'),
      ['local-cache/**', '.env', '.env.local', '.npmrc', '.netrc'].join('\n')
    )

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-nongit-env', {
      ownedPaths: ['src/app.ts']
    })

    expect(lease.backend).toBe('copy')
    // Non-secret fixture, safe .env template, and normal source file are copied.
    expect(await readFile(join(lease.worktreePath, 'local-cache', 'fixture.json'), 'utf8')).toBe(
      '{"multiplier":3}\n'
    )
    expect(await readFile(join(lease.worktreePath, '.env.example'), 'utf8')).toBe(
      'PUBLIC_EXAMPLE=safe\n'
    )
    expect(await readFile(join(lease.worktreePath, 'src', 'app.ts'), 'utf8')).toBe(
      'export const value = 1\n'
    )

    // Tier-0 credentials, Tier-0 directories, and external symlinks are never copied into non-git worktrees.
    expect(await pathExists(join(lease.worktreePath, '.env'))).toBe(false)
    expect(await pathExists(join(lease.worktreePath, '.env.local'))).toBe(false)
    expect(await pathExists(join(lease.worktreePath, '.npmrc'))).toBe(false)
    expect(await pathExists(join(lease.worktreePath, '.netrc'))).toBe(false)
    expect(await pathExists(join(lease.worktreePath, '.claude', 'settings.json'))).toBe(false)
    expect(await pathExists(join(lease.worktreePath, 'local-cache', 'escape.json'))).toBe(false)
    expect(lease.baseFileHashes.has('.env')).toBe(false)

    // Merging an authorized edit back to mainCwd succeeds without deleting mainCwd/.env.
    await writeFile(join(lease.worktreePath, 'src', 'app.ts'), 'export const value = 3\n')
    const merged = await pool.merge('worker-nongit-env')
    expect(merged.committed).toBe(true)
    expect(await readFile(join(mainCwd, 'src', 'app.ts'), 'utf8')).toBe('export const value = 3\n')
    expect(await readFile(join(mainCwd, '.env'), 'utf8')).toBe('SECRET_TOKEN=must-never-copy\n')

    // Restricted non-git copy (with deniedReadPaths) also excludes both denied paths and .env.
    const restrictedLease = await pool.acquire('worker-nongit-restricted', {
      deniedReadPaths: ['secret-dir']
    })
    expect(await pathExists(join(restrictedLease.worktreePath, '.env'))).toBe(false)
    expect(await pathExists(join(restrictedLease.worktreePath, 'secret-dir', 'private.txt'))).toBe(
      false
    )
    expect(
      await readFile(join(restrictedLease.worktreePath, 'local-cache', 'fixture.json'), 'utf8')
    ).toBe('{"multiplier":3}\n')

    await pool.cleanupAll()
  })

  it('user inspects worktree diff and manually merges or discards when manual mode is on, then mainCwd mutates only on merge', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-manual-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-manual-pool-')
    await initGitRepo(mainCwd)
    await writeFile(join(mainCwd, 'notes.txt'), 'line 1\nline 2\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })

    // Worker 1: edit, inspect diff non-mutatingly, then manually merge.
    fileLeases.acquire('worker-m1', ['app.ts', 'added.ts', 'notes.txt'])
    const lease1 = await pool.acquire('worker-m1', {
      keepAliveOnComplete: true,
      ownedPaths: ['app.ts', 'added.ts', 'notes.txt']
    })
    await writeFile(
      join(lease1.worktreePath, 'app.ts'),
      'export const value = 2\nexport const next = 3\n'
    )
    await writeFile(join(lease1.worktreePath, 'added.ts'), 'export const created = true\n')
    await rm(join(lease1.worktreePath, 'notes.txt'))
    const readyLease = pool.markReadyForMerge('worker-m1')
    expect(readyLease?.state).toBe('ready_for_merge')

    const fullDiff = await pool.diff('worker-m1')
    expect(fullDiff.diffStat.filesChanged).toBe(3)
    expect(fullDiff.diffStat.paths).toEqual(['added.ts', 'app.ts', 'notes.txt'])
    expect(fullDiff.diffStat.insertions).toBeGreaterThan(0)
    expect(fullDiff.diffStat.deletions).toBeGreaterThan(0)
    expect(fullDiff.diffText).toContain('diff --git a/app.ts b/app.ts')
    expect(fullDiff.diffText).toContain('+export const value = 2')

    const singleFileDiff = await inspectWorktreeDiff(lease1, { filePath: 'app.ts' })
    expect(singleFileDiff.files.map((f) => f.path)).toEqual(['app.ts'])
    // Non-mutating guarantee: mainCwd hash is completely unchanged after diff.
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)

    const mergeResult = await pool.merge('worker-m1')
    expect(mergeResult.committed).toBe(true)
    expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toContain('export const value = 2')
    expect(await pathExists(join(mainCwd, 'added.ts'))).toBe(true)
    expect(await pathExists(join(mainCwd, 'notes.txt'))).toBe(false)
    expect(fileLeases.getLeases('worker-m1')).toEqual([])
    expect(pool.get('worker-m1')).toBeUndefined()

    // Worker 2: edit, inspect diff, then manually discard -> releases leases and removes worktree without touching mainCwd.
    const postMergeHash = await computeWorkspaceTreeHash(mainCwd)
    fileLeases.acquire('worker-m2', ['app.ts'])
    const lease2 = await pool.acquire('worker-m2', {
      keepAliveOnComplete: true,
      ownedPaths: ['app.ts']
    })
    await writeFile(join(lease2.worktreePath, 'app.ts'), 'export const value = 999\n')
    pool.markReadyForMerge('worker-m2')

    const discarded = await pool.discard('worker-m2')
    expect(discarded).toBe(true)
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(postMergeHash)
    expect(fileLeases.getLeases('worker-m2')).toEqual([])
    expect(await pathExists(lease2.worktreeRoot)).toBe(false)
  })

  it('user submits Tier-0 and Tier-1 edits when merging a patch, then Tier-0 hard-blocks and Tier-1 commits only when leased', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-tier-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-tier-pool-')
    await mkdir(join(mainCwd, '.github', 'workflows'), { recursive: true })
    await writeFile(join(mainCwd, 'package.json'), '{"name":"demo","version":"1.0.0"}\n')
    await writeFile(join(mainCwd, 'AGENTS.md'), '# Rules\n')
    await writeFile(join(mainCwd, '.github', 'workflows', 'ci.yml'), 'name: CI\n')
    const pool = new WorktreePool({ mainCwd, poolRootDir })

    // 1. Tier-0 (.env) hard-blocked EVEN when explicitly named in ownedPaths.
    const tier0Lease = await pool.acquire('w-tier0')
    await writeFile(join(tier0Lease.worktreePath, '.env'), 'TOKEN=evil\n')
    const tier0Res = await executePatchTransaction({
      mainCwd,
      worktreePath: tier0Lease.worktreePath,
      baseFileHashes: tier0Lease.baseFileHashes,
      ownedPaths: ['.env']
    })
    expect(tier0Res.committed).toBe(false)
    expect(tier0Res.stage).toBe('extract_security_gate')

    // 2. Tier-1 (package.json) blocked when NOT explicitly leased (broad '**' wildcard rejected).
    const tier1BroadLease = await pool.acquire('w-tier1-broad')
    await writeFile(
      join(tier1BroadLease.worktreePath, 'package.json'),
      '{"name":"demo","version":"2.0.0"}\n'
    )
    const tier1BroadRes = await executePatchTransaction({
      mainCwd,
      worktreePath: tier1BroadLease.worktreePath,
      baseFileHashes: tier1BroadLease.baseFileHashes,
      ownedPaths: ['**']
    })
    expect(tier1BroadRes.committed).toBe(false)
    expect(tier1BroadRes.stage).toBe('extract_security_gate')

    // 3. Tier-1 manifests (package.json, AGENTS.md, .github/**) allowed when EXPLICITLY leased.
    const tier1ExplicitLease = await pool.acquire('w-tier1-explicit')
    await writeFile(
      join(tier1ExplicitLease.worktreePath, 'package.json'),
      '{"name":"demo","version":"2.0.0"}\n'
    )
    await writeFile(join(tier1ExplicitLease.worktreePath, 'AGENTS.md'), '# Rules v2\n')
    await writeFile(
      join(tier1ExplicitLease.worktreePath, '.github', 'workflows', 'ci.yml'),
      'name: CI v2\n'
    )
    const tier1ExplicitRes = await executePatchTransaction({
      mainCwd,
      worktreePath: tier1ExplicitLease.worktreePath,
      baseFileHashes: tier1ExplicitLease.baseFileHashes,
      ownedPaths: ['package.json', 'AGENTS.md', '.github/**']
    })
    expect(tier1ExplicitRes.committed).toBe(true)
    expect(await readFile(join(mainCwd, 'package.json'), 'utf8')).toContain('2.0.0')
    expect(await readFile(join(mainCwd, 'AGENTS.md'), 'utf8')).toContain('Rules v2')
    expect(await readFile(join(mainCwd, '.github', 'workflows', 'ci.yml'), 'utf8')).toContain(
      'CI v2'
    )

    await pool.cleanupAll()
  })
})
