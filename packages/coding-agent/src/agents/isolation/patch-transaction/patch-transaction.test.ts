import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyVerdictReceipt } from '../../../governance/verification/receipt'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import { computeWorkspaceTreeHash, WorktreePool } from '../worktree-pool'
import { executePatchTransaction, type PatchTransactionResult } from './index'

afterEach(removeTemporaryPaths)

function expectRejected(
  result: PatchTransactionResult
): Extract<PatchTransactionResult, { committed: false }> {
  if (result.committed) {
    throw new Error(
      `Expected patch transaction rejection, but committed: ${result.appliedFiles.join(', ')}`
    )
  }
  return result
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('Five-stage atomic patch transaction', () => {
  it('user merges a verified patch when the fallback backup is incomplete, then no edits reach the workspace', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-backup-main-')
    const worktreePath = await createTemporaryWorkspace('mico-ptx-backup-worker-')
    const largeFile = join(mainCwd, 'local.bin')
    const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 42)
    await writeFile(largeFile, bytes)
    await writeFile(join(worktreePath, 'new.ts'), 'export const value = 1')

    const result = await executePatchTransaction({
      mainCwd,
      worktreePath,
      baseFileHashes: new Map(),
      ownedPaths: ['new.ts'],
      gitExecutable: join(mainCwd, 'missing-git'),
      verifyCommand: 'pnpm test',
      runVerifyCommand: async () => ({ exitCode: 0, stdout: 'verified', stderr: '' })
    })

    expect(result).toMatchObject({
      committed: false,
      stage: 'backup_snapshot',
      rolledBack: false,
      worktreePreserved: true
    })
    expect(await pathExists(join(mainCwd, 'new.ts'))).toBe(false)
    expect((await readFile(largeFile)).equals(bytes)).toBe(true)
  })

  it('user merges worktree edits when verification passes, then changes commit with a verified receipt', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-ok-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-ok-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(
      join(mainCwd, 'src', 'math.ts'),
      'export function add(a: number, b: number) { return a + b }\n'
    )
    await writeFile(join(mainCwd, 'src', 'obsolete.ts'), 'export const old = 1\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('worker-merge-1')
      await writeFile(
        join(lease.worktreePath, 'src', 'math.ts'),
        'export function add(a: number, b: number): number {\n  return a + b\n}\n'
      )
      await writeFile(
        join(lease.worktreePath, 'src', 'mul.ts'),
        'export function mul(a: number, b: number): number {\n  return a * b\n}\n'
      )
      await rm(join(lease.worktreePath, 'src', 'obsolete.ts'))

      const result = await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['src/**'],
        verifyCommand: 'node -e "console.log(\'verify-ok\')"',
        verifySandboxMode: 'none',
        requiredChecks: ['unit-tests'],
        scenarioId: 'merge-test-1',
        now: () => 1_700_000_000_000
      })

      expect(result.committed).toBe(true)
      expect(result.rolledBack).toBe(false)
      expect(result.stage).toBe('committed')
      expect(result.appliedFiles).toEqual(['src/math.ts', 'src/mul.ts', 'src/obsolete.ts'])
      expect(await readFile(join(mainCwd, 'src', 'mul.ts'), 'utf8')).toContain('return a * b')
      expect(await pathExists(join(mainCwd, 'src', 'obsolete.ts'))).toBe(false)

      if (!result.committed) {
        throw new Error(`Expected commit, got ${result.reason}`)
      }
      const verified = verifyVerdictReceipt(result.receipt, ['unit-tests'])
      expect(verified.valid).toBe(true)
      expect(result.receipt.claimedTreeSha).toBe(await computeWorkspaceTreeHash(mainCwd))
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user submits protected, out-of-lease, symlink-escape, or anti-cheat edits when Stage 1 runs, then main stays untouched', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-sec-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-sec-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'app.ts'), 'export const value = 1\n')
    await writeFile(join(mainCwd, 'package.json'), '{"name":"demo","version":"1.0.0"}\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      // 1. Tier-0 protected path blocked even when explicitly leased.
      const protLease = await pool.acquire('w-prot')
      await writeFile(join(protLease.worktreePath, '.env'), 'SECRET=1\n')
      const protRes = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: protLease.worktreePath,
          baseFileHashes: protLease.baseFileHashes,
          ownedPaths: ['.env']
        })
      )
      expect(protRes.stage).toBe('extract_security_gate')
      expect(protRes.protectedPaths).toEqual(['.env'])

      // 2. Tier-1 manifest blocked under overbroad wildcard `**`.
      const tier1Lease = await pool.acquire('w-tier1')
      await writeFile(
        join(tier1Lease.worktreePath, 'package.json'),
        '{"name":"demo","version":"2.0.0"}\n'
      )
      const tier1Res = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: tier1Lease.worktreePath,
          baseFileHashes: tier1Lease.baseFileHashes,
          ownedPaths: ['**']
        })
      )
      expect(tier1Res.stage).toBe('extract_security_gate')
      expect(tier1Res.protectedPaths).toEqual(['package.json'])

      // 3. Out-of-lease blocked.
      const leaseWorker = await pool.acquire('w-lease')
      await writeFile(join(leaseWorker.worktreePath, 'src', 'app.ts'), 'export const value = 2\n')
      const leaseRes = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: leaseWorker.worktreePath,
          baseFileHashes: leaseWorker.baseFileHashes,
          ownedPaths: ['docs/**']
        })
      )
      expect(leaseRes.stage).toBe('extract_security_gate')
      expect(leaseRes.outOfLeasePaths).toEqual(['src/app.ts'])

      // 4. Built-in incremental anti-cheat scanner blocks newly added violations.
      const cheatWorker = await pool.acquire('w-cheat')
      await writeFile(
        join(cheatWorker.worktreePath, 'src', 'app.ts'),
        'export const value = 1\n// @ts-ignore\nexport const hack = 2\n'
      )
      const cheatRes = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: cheatWorker.worktreePath,
          baseFileHashes: cheatWorker.baseFileHashes,
          ownedPaths: ['src/**']
        })
      )
      expect(cheatRes.stage).toBe('extract_security_gate')
      expect(cheatRes.antiCheatViolations?.length).toBeGreaterThan(0)

      // 5. External symlink blocked.
      const symWorker = await pool.acquire('w-sym')
      await symlink('/etc/hosts', join(symWorker.worktreePath, 'src', 'escape-link'))
      const symRes = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: symWorker.worktreePath,
          baseFileHashes: symWorker.baseFileHashes,
          ownedPaths: ['src/**']
        })
      )
      expect(symRes.stage).toBe('extract_security_gate')
      expect(symRes.reason).toContain('outside workspace')

      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user verifies a patch when custom runVerifyCommand fails or passes, then failure rolls back and pass commits', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-verify-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-verify-pool-')
    await writeFile(join(mainCwd, 'app.ts'), 'export const v = 1\n')
    const originalTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('w-verify')
      await writeFile(join(lease.worktreePath, 'app.ts'), 'export const v = 2\n')

      const failed = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['app.ts'],
          verifyCommand: 'pnpm test',
          runVerifyCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'test failed' })
        })
      )
      expect(failed.stage).toBe('verify_failed')
      expect(failed.rolledBack).toBe(true)
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)

      const passed = await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['app.ts'],
        verifyCommand: 'pnpm test',
        runVerifyCommand: async () => ({ exitCode: 0, stdout: 'verified\n', stderr: '' })
      })
      expect(passed.committed).toBe(true)
      expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user merges worktree edits when main drifted or persistMerge throws, then drift rejects and rollback restores files', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-drift-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-drift-pool-')
    await writeFile(join(mainCwd, 'shared.ts'), 'export const version = 1\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('w-rollback')
      await writeFile(join(lease.worktreePath, 'shared.ts'), 'export const version = 2\n')
      await writeFile(join(lease.worktreePath, 'added.ts'), 'export const added = true\n')

      // persistMerge throwing triggers targeted pre-image rollback.
      await expect(
        executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['shared.ts', 'added.ts'],
          persistMerge: async () => {
            throw new Error('simulated durability failure')
          }
        })
      ).rejects.toThrow('simulated durability failure')
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)
      expect(await pathExists(join(mainCwd, 'added.ts'))).toBe(false)

      // Mutating mainCwd causes PlanFence base_currency_check rejection.
      await writeFile(join(mainCwd, 'shared.ts'), 'export const version = 999\n')
      const driftResult = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['shared.ts', 'added.ts']
        })
      )
      expect(driftResult.stage).toBe('base_currency_check')
      expect(driftResult.rolledBack).toBe(false)
      expect(driftResult.conflicts).toEqual(['shared.ts'])
    } finally {
      await pool.cleanupAll()
    }
  })
})
