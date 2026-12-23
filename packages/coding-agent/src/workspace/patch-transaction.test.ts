import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { verifyVerdictReceipt } from '../verification/receipt'
import {
  computeWorkspaceTreeHash,
  executePatchTransaction,
  type PatchTransactionResult
} from './patch-transaction'
import { WorktreePool } from './worktree-pool'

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
  it('user merges worktree edits when security, currency, and verification pass, then changes commit with a sealed verdict receipt', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-ok-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-ok-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(
      join(mainCwd, 'src', 'math.ts'),
      'export function add(a: number, b: number) { return a + b }\n'
    )
    await writeFile(join(mainCwd, 'src', 'obsolete.ts'), 'export const old = 1\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-merge-1')

    // Worker modifies, adds, and deletes files inside its leased directory.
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

    // Sealed RuntimeVerdictReceipt passes strict cryptographic verification.
    if (!result.committed) {
      throw new Error(`Expected committed patch transaction, got: ${result.reason}`)
    }
    const check = verifyVerdictReceipt(result.receipt, ['unit-tests'])
    expect(check.valid).toBe(true)
    expect(result.receipt.claimedTreeSha).toBe(await computeWorkspaceTreeHash(mainCwd))

    await pool.cleanupAll()
  })

  it('user submits protected, out-of-lease, symlink-escape, or anti-cheat edits when Stage 1 runs, then main workspace stays untouched', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-sec-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-sec-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'app.ts'), 'export const value = 1\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })

    // 1. Protected path rejection (.env)
    const protectedLease = await pool.acquire('worker-prot')
    await writeFile(join(protectedLease.worktreePath, '.env'), 'SECRET=1\n')
    const protResult = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: protectedLease.worktreePath,
        baseFileHashes: protectedLease.baseFileHashes
      })
    )
    expect(protResult.committed).toBe(false)
    expect(protResult.stage).toBe('extract_security_gate')
    expect(protResult.reason).toContain('.env')

    // 2. Out-of-lease rejection
    const leaseWorker = await pool.acquire('worker-lease')
    await writeFile(join(leaseWorker.worktreePath, 'src', 'app.ts'), 'export const value = 2\n')
    const leaseResult = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: leaseWorker.worktreePath,
        baseFileHashes: leaseWorker.baseFileHashes,
        ownedPaths: ['docs/**']
      })
    )
    expect(leaseResult.committed).toBe(false)
    expect(leaseResult.stage).toBe('extract_security_gate')
    expect(leaseResult.reason).toContain('out-of-lease')

    // 3. Added-line anti-cheat violation (`@ts-ignore` / `as any`)
    const cheatWorker = await pool.acquire('worker-cheat')
    await writeFile(
      join(cheatWorker.worktreePath, 'src', 'app.ts'),
      'export const value = 1\n// @ts-ignore\nexport const hack = (1 as any)\n'
    )
    const cheatResult = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: cheatWorker.worktreePath,
        baseFileHashes: cheatWorker.baseFileHashes,
        ownedPaths: ['src/**']
      })
    )
    expect(cheatResult.committed).toBe(false)
    expect(cheatResult.stage).toBe('extract_security_gate')
    expect(cheatResult.reason).toContain('anti-cheat')

    // 4. Symlink escaping workspace
    const symWorker = await pool.acquire('worker-sym')
    await symlink('/etc/hosts', join(symWorker.worktreePath, 'src', 'escape-link'))
    const symResult = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: symWorker.worktreePath,
        baseFileHashes: symWorker.baseFileHashes,
        ownedPaths: ['src/**']
      })
    )
    expect(symResult.committed).toBe(false)
    expect(symResult.stage).toBe('extract_security_gate')
    expect(symResult.reason).toContain('outside workspace')

    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)
    await pool.cleanupAll()
  })

  it('user merges worktree edits when main workspace drifted since worktree creation, then PlanFence rejects with exact conflict list', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-drift-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-drift-pool-')
    await writeFile(join(mainCwd, 'shared.ts'), 'export const version = 1\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-drift')

    // Worker edits in worktree while main workspace concurrently drifts.
    await writeFile(join(lease.worktreePath, 'shared.ts'), 'export const version = 2\n')
    await writeFile(join(mainCwd, 'shared.ts'), 'export const version = 999 // drifted\n')

    const result = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['shared.ts']
      })
    )

    expect(result.committed).toBe(false)
    expect(result.rolledBack).toBe(false)
    expect(result.stage).toBe('base_currency_check')
    expect(result.reason).toContain('shared.ts')
    // Main workspace keeps its drifted content untouched.
    expect(await readFile(join(mainCwd, 'shared.ts'), 'utf8')).toBe(
      'export const version = 999 // drifted\n'
    )
    await pool.cleanupAll()
  })

  it('user merges worktree edits when verification fails or produces empty output, then atomic rollback restores main workspace byte-for-byte', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-rollback-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-rollback-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'core.ts'), 'export const original = "safe"\n')
    const originalTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-rollback')

    await writeFile(
      join(lease.worktreePath, 'src', 'core.ts'),
      'export const original = "broken"\n'
    )
    await writeFile(join(lease.worktreePath, 'src', 'extra.ts'), 'export const stray = true\n')

    // Case 1: Non-zero verification exit code triggers rollback.
    const failVerify = await executePatchTransaction({
      mainCwd,
      worktreePath: lease.worktreePath,
      baseFileHashes: lease.baseFileHashes,
      ownedPaths: ['src/**'],
      verifyCommand: 'node -e "console.error(\'test failed\'); process.exit(1)"'
    })

    expect(failVerify.committed).toBe(false)
    expect(failVerify.rolledBack).toBe(true)
    expect(failVerify.stage).toBe('verify_failed')
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)
    expect(await readFile(join(mainCwd, 'src', 'core.ts'), 'utf8')).toBe(
      'export const original = "safe"\n'
    )
    expect(await pathExists(join(mainCwd, 'src', 'extra.ts'))).toBe(false)
    // Worktree is preserved for post-mortem inspection.
    expect(await readFile(join(lease.worktreePath, 'src', 'core.ts'), 'utf8')).toBe(
      'export const original = "broken"\n'
    )

    // Case 2: Silent empty-output verification command also triggers rollback.
    const emptyVerify = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['src/**'],
        verifyCommand: 'true',
        runVerifyCommand: async () => ({ exitCode: 0, stdout: '   ', stderr: '' })
      })
    )
    expect(emptyVerify.committed).toBe(false)
    expect(emptyVerify.rolledBack).toBe(true)
    expect(emptyVerify.stage).toBe('verify_failed')
    expect(emptyVerify.reason).toContain('empty output')
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)

    await pool.cleanupAll()
  })
})
