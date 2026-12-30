import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { computeWorkspaceTreeHash, WorktreePool } from '../worktree-pool'
import {
  defaultPatchReceiptCodec,
  executePatchTransaction,
  type PatchAntiCheatScanner,
  type PatchBashOperationsOptions,
  type PatchTransactionResult
} from './index'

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

describe('Five-stage atomic patch transaction with decoupled verification ports', () => {
  it('user merges worktree edits when verification passes, then changes commit with a verified default receipt', async () => {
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
      const verified = defaultPatchReceiptCodec.verify(result.receipt, ['unit-tests'])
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

    const customAntiCheat: PatchAntiCheatScanner = (_beforeText, afterText, filePath) => {
      if (!afterText.includes('@ts-ignore')) return []
      return [
        {
          rule: 'no-ts-ignore',
          file: filePath,
          line: 2,
          addedSnippet: '// @ts-ignore',
          allowedFix: 'Resolve the type error directly.'
        }
      ]
    }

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

      // 4. Injected antiCheatScanner blocks added violations.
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
          ownedPaths: ['src/**'],
          antiCheatScanner: customAntiCheat
        })
      )
      expect(cheatRes.stage).toBe('extract_security_gate')
      expect(cheatRes.antiCheatViolations?.[0]?.rule).toBe('no-ts-ignore')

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

  it('user verifies a patch when sandbox factory is missing or injected, then missing factory fails closed and injected runs', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-verify-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-verify-pool-')
    await writeFile(join(mainCwd, 'app.ts'), 'export const v = 1\n')
    const originalTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('w-verify')
      await writeFile(join(lease.worktreePath, 'app.ts'), 'export const v = 2\n')

      // Without bashOperationsFactory, default `verifySandboxMode: 'auto'` fails closed and rolls back.
      const missingFactory = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['app.ts'],
          verifyCommand: 'echo ok',
          verifySandboxFailClosed: true
        })
      )
      expect(missingFactory.stage).toBe('verify_failed')
      expect(missingFactory.rolledBack).toBe(true)
      expect(missingFactory.reason).toContain('failClosed')
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)

      // With injected bashOperationsFactory, factory options propagate and commit succeeds.
      const observedFactoryOptions: PatchBashOperationsOptions[] = []
      const injectedResult = await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['app.ts'],
        verifyCommand: 'echo verified',
        verifySandboxMode: 'seatbelt',
        verifySandboxFailClosed: true,
        verifyDenyNetwork: true,
        bashOperationsFactory: (opts) => {
          observedFactoryOptions.push(opts)
          return {
            async exec(_command, _cwd, execOpts) {
              execOpts.onStdout('verified\n')
              return { exitCode: 0, timedOut: false }
            }
          }
        }
      })
      expect(injectedResult.committed).toBe(true)
      expect(observedFactoryOptions).toEqual([
        { sandbox: 'seatbelt', failClosed: true, denyNetwork: true, inheritEnv: false }
      ])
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

  it('user injects custom receiptCodec when validation rejects receipt, then transaction rolls back with receipt_invalid', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-ptx-rcpt-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-ptx-rcpt-pool-')
    await writeFile(join(mainCwd, 'file.ts'), 'export const x = 1\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('w-rcpt')
      await writeFile(join(lease.worktreePath, 'file.ts'), 'export const x = 2\n')

      const rejected = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['file.ts'],
          receiptCodec: {
            build: (input) => defaultPatchReceiptCodec.build(input),
            verify: () => ({ valid: false, reasons: ['custom receipt policy rejected'] })
          }
        })
      )
      expect(rejected.stage).toBe('receipt_invalid')
      expect(rejected.rolledBack).toBe(true)
      expect(rejected.reason).toContain('custom receipt policy rejected')
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)
    } finally {
      await pool.cleanupAll()
    }
  })
})
