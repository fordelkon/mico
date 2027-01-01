import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyVerdictReceipt } from '../../../governance/verification/receipt'
import { resolveActiveBashSandbox } from '../../../tools/operations/process/bash'
import { isSeatbeltAvailable } from '../../../tools/operations/sandbox/seatbelt'
import type { PatchTransactionResult } from './types'
import { computeWorkspaceTreeHash } from '../worktree-pool/hash'
import { executePatchTransaction } from './transaction'
import { WorktreePool } from '../worktree-pool/pool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'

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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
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

  it('user merges concurrent worktrees when targeting the same main workspace, then merges serialize without state corruption', async () => {
    const rootDir = await createTemporaryWorkspace('mico-ptx-lock-root-')
    const mainCwd = join(rootDir, 'main')
    const mainAlias = join(rootDir, 'main-alias')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-lock-pool-')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'alpha.ts'), 'export const alpha = "orig"\n')
    await writeFile(join(mainCwd, 'src', 'beta.ts'), 'export const beta = "orig"\n')
    await symlink(mainCwd, mainAlias)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const leaseA = await pool.acquire('worker-a')
    const leaseB = await pool.acquire('worker-b')

    await writeFile(join(leaseA.worktreePath, 'src', 'alpha.ts'), 'export const alpha = "bad"\n')
    await writeFile(join(leaseB.worktreePath, 'src', 'beta.ts'), 'export const beta = "good"\n')

    const events: string[] = []
    const workerAEntered = Promise.withResolvers<void>()
    const releaseWorkerA = Promise.withResolvers<void>()
    let betaDuringWorkerAVerify = ''
    let alphaDuringWorkerBVerify = ''

    const txA = executePatchTransaction({
      mainCwd,
      worktreePath: leaseA.worktreePath,
      baseFileHashes: leaseA.baseFileHashes,
      ownedPaths: ['src/alpha.ts'],
      verifyCommand: 'verify-a',
      runVerifyCommand: async () => {
        events.push('A:verify-start')
        workerAEntered.resolve()
        await releaseWorkerA.promise
        betaDuringWorkerAVerify = await readFile(join(mainCwd, 'src', 'beta.ts'), 'utf8')
        events.push('A:verify-fail')
        return { exitCode: 1, stdout: '', stderr: 'worker-a failed' }
      }
    })

    await workerAEntered.promise

    // Worker B targets mainCwd via a symlink alias to verify canonical merge-lock serialization.
    const txB = executePatchTransaction({
      mainCwd: mainAlias,
      worktreePath: leaseB.worktreePath,
      baseFileHashes: leaseB.baseFileHashes,
      ownedPaths: ['src/beta.ts'],
      verifyCommand: 'verify-b',
      runVerifyCommand: async () => {
        events.push('B:verify-start')
        alphaDuringWorkerBVerify = await readFile(join(mainCwd, 'src', 'alpha.ts'), 'utf8')
        events.push('B:verify-pass')
        return { exitCode: 0, stdout: 'worker-b ok', stderr: '' }
      }
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['A:verify-start'])

    releaseWorkerA.resolve()
    const [resultA, resultB] = await Promise.all([txA, txB])

    expect(resultA.committed).toBe(false)
    expect(resultA.rolledBack).toBe(true)
    expect(resultA.stage).toBe('verify_failed')
    expect(resultB.committed).toBe(true)
    expect(resultB.appliedFiles).toEqual(['src/beta.ts'])
    expect(events).toEqual(['A:verify-start', 'A:verify-fail', 'B:verify-start', 'B:verify-pass'])
    // Worker B never applied while Worker A held the merge lock, and Worker A rolled back cleanly before B entered.
    expect(betaDuringWorkerAVerify).toBe('export const beta = "orig"\n')
    expect(alphaDuringWorkerBVerify).toBe('export const alpha = "orig"\n')
    expect(await readFile(join(mainCwd, 'src', 'alpha.ts'), 'utf8')).toBe(
      'export const alpha = "orig"\n'
    )
    expect(await readFile(join(mainCwd, 'src', 'beta.ts'), 'utf8')).toBe(
      'export const beta = "good"\n'
    )

    await pool.cleanupAll()
  })

  it('user merges overlapping worktrees concurrently when first commits, then second waits and rejects with PlanFence base drift', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-overlap-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-overlap-pool-')
    await writeFile(join(mainCwd, 'shared.ts'), 'export const value = 0\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease1 = await pool.acquire('worker-1')
    const lease2 = await pool.acquire('worker-2')

    await writeFile(join(lease1.worktreePath, 'shared.ts'), 'export const value = 1\n')
    await writeFile(join(lease2.worktreePath, 'shared.ts'), 'export const value = 2\n')

    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const tx1 = executePatchTransaction({
      mainCwd,
      worktreePath: lease1.worktreePath,
      baseFileHashes: lease1.baseFileHashes,
      ownedPaths: ['shared.ts'],
      verifyCommand: 'verify-1',
      runVerifyCommand: async () => {
        firstEntered.resolve()
        await releaseFirst.promise
        return { exitCode: 0, stdout: 'ok-1', stderr: '' }
      }
    })

    await firstEntered.promise

    const tx2 = executePatchTransaction({
      mainCwd,
      worktreePath: lease2.worktreePath,
      baseFileHashes: lease2.baseFileHashes,
      ownedPaths: ['shared.ts'],
      verifyCommand: 'verify-2',
      runVerifyCommand: async () => ({ exitCode: 0, stdout: 'ok-2', stderr: '' })
    })

    releaseFirst.resolve()
    const [result1, result2] = await Promise.all([tx1, tx2])

    expect(result1.committed).toBe(true)
    const rejected2 = expectRejected(result2)
    expect(rejected2.stage).toBe('base_currency_check')
    expect(rejected2.rolledBack).toBe(false)
    expect(rejected2.conflicts).toEqual(['shared.ts'])
    expect(await readFile(join(mainCwd, 'shared.ts'), 'utf8')).toBe('export const value = 1\n')

    await pool.cleanupAll()
  })

  it('user runs default patch verification when host secrets are set or command times out, then secrets scrub and process tree terminates', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-verify-hardened-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-verify-hardened-pool-')
    await writeFile(join(mainCwd, 'value.ts'), 'export const v = 1\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const secretLease = await pool.acquire('worker-secret-scrub')
    await writeFile(join(secretLease.worktreePath, 'value.ts'), 'export const v = 2\n')

    const prevOpenAiKey = process.env.OPENAI_API_KEY
    const prevGithubToken = process.env.GITHUB_TOKEN
    process.env.OPENAI_API_KEY = 'sk-test-secret-should-be-scrubbed'
    process.env.GITHUB_TOKEN = 'ghp_test_token_should_be_scrubbed'

    let scrubResult: PatchTransactionResult
    try {
      const envCheckScript =
        'console.log(JSON.stringify({ openai: process.env.OPENAI_API_KEY ?? null, github: process.env.GITHUB_TOKEN ?? null }))'
      scrubResult = await executePatchTransaction({
        mainCwd,
        worktreePath: secretLease.worktreePath,
        baseFileHashes: secretLease.baseFileHashes,
        ownedPaths: ['value.ts'],
        verifyCommand: `node -e ${JSON.stringify(envCheckScript)}`
      })
    } finally {
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAiKey
      if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = prevGithubToken
    }

    expect(scrubResult.committed).toBe(true)
    expect(JSON.parse(scrubResult.verifyResult?.stdout.trim() ?? '{}')).toEqual({
      openai: null,
      github: null
    })

    // Timeout with spawned grandchild process triggers process-group tree cleanup and atomic rollback.
    const preTimeoutTreeHash = await computeWorkspaceTreeHash(mainCwd)
    const timeoutLease = await pool.acquire('worker-timeout-cleanup')
    await writeFile(join(timeoutLease.worktreePath, 'value.ts'), 'export const v = 3\n')

    const spawnGrandchildScript = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)']);",
      "console.log('GRANDCHILD_PID=' + child.pid);",
      'setInterval(() => {}, 10000);'
    ].join(' ')

    const timeoutResult = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: timeoutLease.worktreePath,
        baseFileHashes: timeoutLease.baseFileHashes,
        ownedPaths: ['value.ts'],
        verifyCommand: `node -e ${JSON.stringify(spawnGrandchildScript)}`,
        verifyTimeoutMs: 1_000
      })
    )

    const pidMatch = /GRANDCHILD_PID=(\d+)/.exec(timeoutResult.verifyResult?.stdout ?? '')
    const grandchildPid = pidMatch ? Number(pidMatch[1]) : Number.NaN
    const activeSandbox = resolveActiveBashSandbox('auto')
    const orphanAlive =
      activeSandbox === 'bwrap' || Number.isNaN(grandchildPid)
        ? false
        : isProcessAlive(grandchildPid)
    if (!Number.isNaN(grandchildPid) && activeSandbox !== 'bwrap') {
      try {
        process.kill(grandchildPid, 'SIGKILL')
      } catch {
        // Already terminated by process-group cleanup.
      }
    }

    expect(timeoutResult.stage).toBe('verify_failed')
    expect(timeoutResult.rolledBack).toBe(true)
    expect(timeoutResult.verifyResult?.timedOut).toBe(true)
    expect(pidMatch).not.toBeNull()
    expect(orphanAlive).toBe(false)
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(preTimeoutTreeHash)

    await pool.cleanupAll()
  })

  it.runIf(isSeatbeltAvailable())(
    'user runs default patch verification when network isolation is default on Seatbelt, then socket binding fails and rolls back',
    async () => {
      const mainCwd = await createTemporaryWorkspace('mico-ptx-net-main-')
      const poolRootDir = await createTemporaryWorkspace('mico-ptx-net-pool-')
      await writeFile(join(mainCwd, 'net.ts'), 'export const net = 1\n')
      const originalTreeHash = await computeWorkspaceTreeHash(mainCwd)

      const pool = new WorktreePool({ mainCwd, poolRootDir })
      const lease = await pool.acquire('worker-net')
      await writeFile(join(lease.worktreePath, 'net.ts'), 'export const net = 2\n')

      const bindSocketScript = [
        "const net = require('node:net');",
        'const srv = net.createServer();',
        "srv.on('error', (err) => { console.error(err.code || err.message); process.exit(2); });",
        "srv.listen(0, '127.0.0.1', () => { console.log('bound'); srv.close(() => process.exit(0)); });"
      ].join(' ')
      const command = `node -e ${JSON.stringify(bindSocketScript)}`

      // Default verifyDenyNetwork (true) blocks network and rolls back cleanly.
      const blocked = expectRejected(
        await executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['net.ts'],
          verifyCommand: command
        })
      )
      expect(blocked.stage).toBe('verify_failed')
      expect(blocked.rolledBack).toBe(true)
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)

      // Opting out of verifyDenyNetwork permits the socket check and commits.
      const allowed = await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['net.ts'],
        verifyCommand: command,
        verifyDenyNetwork: false
      })
      expect(allowed.committed).toBe(true)

      await pool.cleanupAll()
    }
  )

  it('user enables fail-closed patch verification when requested OS sandbox is unavailable, then transaction rolls back safely', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-failclosed-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-failclosed-pool-')
    await writeFile(join(mainCwd, 'app.ts'), 'export const safe = true\n')
    const originalTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-fc')
    await writeFile(join(lease.worktreePath, 'app.ts'), 'export const safe = false\n')

    const unavailableSandbox = process.platform === 'darwin' ? 'bwrap' : 'seatbelt'
    const result = expectRejected(
      await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['app.ts'],
        verifyCommand: 'echo ok',
        verifySandboxMode: unavailableSandbox,
        verifySandboxFailClosed: true
      })
    )

    expect(result.stage).toBe('verify_failed')
    expect(result.rolledBack).toBe(true)
    expect(result.reason).toContain('failClosed')
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(originalTreeHash)

    await pool.cleanupAll()
  })

  it('user merges git worktree edits without a verify command when persistMerge fails, then targeted pre-image rollback restores the workspace', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ptx-gitfast-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ptx-gitfast-pool-')
    const { buildHardenedGitEnv, runGit } = await import('../../../workspace/snapshot')
    const env = buildHardenedGitEnv()
    await runGit('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd: mainCwd, env })
    await runGit('git', ['config', 'user.email', 'test@mico.local'], { cwd: mainCwd, env })
    await runGit('git', ['config', 'user.name', 'Mico Test'], { cwd: mainCwd, env })

    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'keep.ts'), 'export const keep = 1\n')
    await writeFile(join(mainCwd, 'src', 'modify.ts'), 'export const mod = "v1"\n')
    await writeFile(join(mainCwd, 'src', 'remove.ts'), 'export const rem = true\n')
    await runGit('git', ['add', '.'], { cwd: mainCwd, env })
    await runGit('git', ['commit', '-m', 'init', '--quiet'], { cwd: mainCwd, env })

    const baselineTreeSha = await computeWorkspaceTreeHash(mainCwd)
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('worker-targeted-rollback')
      expect(lease.backend).toBe('git-worktree')

      await writeFile(join(lease.worktreePath, 'src', 'modify.ts'), 'export const mod = "v2"\n')
      await writeFile(join(lease.worktreePath, 'src', 'added.ts'), 'export const added = 42\n')
      await rm(join(lease.worktreePath, 'src', 'remove.ts'))

      // 1. No verifyCommand + persistMerge failure -> targeted in-memory pre-image rollback restores byte-for-byte state!
      await expect(
        executePatchTransaction({
          mainCwd,
          worktreePath: lease.worktreePath,
          baseFileHashes: lease.baseFileHashes,
          ownedPaths: ['src/**'],
          persistMerge: async () => {
            throw new Error('simulated durability failure')
          }
        })
      ).rejects.toThrow('simulated durability failure')
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(baselineTreeSha)
      expect(await readFile(join(mainCwd, 'src', 'modify.ts'), 'utf8')).toBe(
        'export const mod = "v1"\n'
      )
      expect(await readFile(join(mainCwd, 'src', 'remove.ts'), 'utf8')).toBe(
        'export const rem = true\n'
      )
      expect(await pathExists(join(mainCwd, 'src', 'added.ts'))).toBe(false)

      // 2. Subsequent commit without verifyCommand succeeds and stat-cached computeWorkspaceTreeHash matches fresh computation.
      const committed = await executePatchTransaction({
        mainCwd,
        worktreePath: lease.worktreePath,
        baseFileHashes: lease.baseFileHashes,
        ownedPaths: ['src/**']
      })
      expect(committed.committed).toBe(true)
      if (!committed.committed) {
        throw new Error(committed.reason)
      }
      expect(committed.appliedFiles).toEqual(['src/added.ts', 'src/modify.ts', 'src/remove.ts'])
      const postCommitSha = await computeWorkspaceTreeHash(mainCwd)
      expect(postCommitSha).not.toBe(baselineTreeSha)
      expect(committed.receipt.claimedTreeSha).toBe(postCommitSha)
    } finally {
      await pool.cleanupAll()
    }
  })
})
