import { chmod, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  buildVerdictReceipt,
  verifyVerdictReceipt,
  type VerdictReceiptCheck
} from '../../../verification/receipt'
import { WorkspaceSnapshotStore } from '../../../workspace/snapshot'
import { computeWorkspaceTreeHash } from '../worktree-pool'
import {
  createDefaultVerifyCommandRunner,
  hashSinglePath,
  runExtractAndSecurityGate,
  withWorkspaceMergeLock
} from './security-gate'
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
} from './types'

/**
 * Five-stage atomic patch transaction merging isolated worktree changes into `mainCwd`:
 * 1. Extract & Security Gate (diff extraction, workspace escape, protected paths, file leases, added-line anti-cheat).
 * 2. Base Currency Check (PlanFence verifying touched files in `mainCwd` still match `baseFileHashes`).
 * 3. Backup Snapshot (`WorkspaceSnapshotStore` shadow-git backup of `mainCwd`).
 * 4. Staged Apply & Deterministic Verification (apply mutations + run `verifyCommand` requiring exit 0 & non-empty output).
 * 5. Commit or Atomic Rollback (restore `mainCwd` byte-for-byte on failure while preserving `worktreePath`; seal `RuntimeVerdictReceipt` on success).
 */
async function executePatchTransaction(
  input: ExecutePatchTransactionInput
): Promise<PatchTransactionResult> {
  const mainCwd = resolve(input.mainCwd)
  const worktreePath = resolve(input.worktreePath)
  const now = input.now ?? (() => Date.now())
  const verifyTimeoutMs = Math.max(
    1_000,
    Math.floor(input.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS)
  )
  const runVerify =
    input.runVerifyCommand ??
    createDefaultVerifyCommandRunner({
      sandbox: input.verifySandboxMode ?? 'auto',
      failClosed: input.verifySandboxFailClosed ?? false,
      denyNetwork: input.verifyDenyNetwork ?? true
    })

  // Stage 1: Extract diff vs baseFileHashes & run Security Gate.
  const stage1 = await runExtractAndSecurityGate(mainCwd, worktreePath, input)
  if (!stage1.ok) {
    return stage1.rejection
  }
  const { added, modified, deleted, touchedFiles } = stage1

  // Stages 2-5 execute under a FIFO per-canonical-mainCwd merge lock matching WorktreeMergeGate.tla
  // so concurrent workers never interleave PlanFence checks, shadow-git backups, apply, or rollback.
  return withWorkspaceMergeLock(mainCwd, async () => {
    // Stage 2: Base Currency Check (PlanFence).
    const conflicts: string[] = []
    for (const relPath of touchedFiles) {
      const expectedHash = input.baseFileHashes.get(relPath) ?? null
      const currentHash = await hashSinglePath(join(mainCwd, relPath))
      if (currentHash !== expectedHash) {
        conflicts.push(relPath)
      }
    }
    if (conflicts.length > 0) {
      return {
        committed: false,
        rolledBack: false,
        stage: 'base_currency_check',
        reason: `Patch transaction rejected due to base drift in main workspace for: ${conflicts.join(', ')}.`,
        appliedFiles: [],
        conflicts,
        worktreePreserved: true
      }
    }

    // Stage 3: Backup Snapshot via shadow-git WorkspaceSnapshotStore.
    const snapshotStore = new WorkspaceSnapshotStore(mainCwd, {
      gitExecutable: input.gitExecutable
    })
    let backupSnapshot
    try {
      backupSnapshot = await snapshotStore.capture()
    } catch (error) {
      await snapshotStore.dispose()
      return {
        committed: false,
        rolledBack: false,
        stage: 'backup_snapshot',
        reason:
          error instanceof Error
            ? `Failed to capture backup snapshot before apply: ${error.message}`
            : 'Failed to capture backup snapshot before apply.',
        appliedFiles: [],
        worktreePreserved: true
      }
    }

    // Stage 4 & Stage 5: Staged Apply, Deterministic Verification, and Commit or Atomic Rollback.
    const rollback = async (
      stage: PatchTransactionFailureStage,
      reason: string,
      verifyResult?: PatchVerifyCommandResult
    ): Promise<PatchTransactionResult> => {
      await snapshotStore.restore(backupSnapshot)
      const failure: Extract<PatchTransactionResult, { committed: false }> = {
        committed: false,
        rolledBack: true,
        stage,
        reason,
        appliedFiles: [],
        worktreePreserved: true
      }
      if (verifyResult !== undefined) {
        return { ...failure, verifyResult }
      }
      return failure
    }

    try {
      // Stage 4a: Apply mutations cleanly into mainCwd.
      try {
        for (const relPath of [...added, ...modified]) {
          const src = join(worktreePath, relPath)
          const dest = join(mainCwd, relPath)
          const srcStat = await lstat(src)
          await mkdir(dirname(dest), { recursive: true })
          if (srcStat.isSymbolicLink()) {
            const target = await readlink(src)
            await rm(dest, { recursive: true, force: true })
            await symlink(target, dest)
          } else {
            const content = await readFile(src)
            try {
              const destStat = await lstat(dest)
              if (destStat.isSymbolicLink() || destStat.isDirectory()) {
                await rm(dest, { recursive: true, force: true })
              }
            } catch {
              // Destination does not exist yet.
            }
            await writeFile(dest, content)
            if (process.platform !== 'win32') {
              await chmod(dest, srcStat.mode & 0o777).catch(() => {})
            }
          }
        }
        for (const relPath of deleted) {
          await rm(join(mainCwd, relPath), { force: true })
        }
      } catch (error) {
        const reason =
          error instanceof Error
            ? `Failed while applying patch changes into main workspace: ${error.message}`
            : 'Failed while applying patch changes into main workspace.'
        return await rollback('apply_failed', reason)
      }

      // Stage 4b: Optional Deterministic Verification.
      const requiredChecks =
        input.requiredChecks !== undefined
          ? [...input.requiredChecks]
          : input.verifyCommand !== undefined
            ? ['verify']
            : []
      const observedChecks: VerdictReceiptCheck[] = []
      let verifyResult: PatchVerifyCommandResult | undefined

      if (input.verifyCommand !== undefined) {
        const trimmedCommand = input.verifyCommand.trim()
        if (!trimmedCommand) {
          return await rollback(
            'verify_failed',
            'Verification command must be non-empty when specified.'
          )
        }
        try {
          verifyResult = await runVerify(trimmedCommand, mainCwd, verifyTimeoutMs)
        } catch (error) {
          const reason =
            error instanceof Error
              ? `Verification command threw an error: ${error.message}`
              : 'Verification command threw an error.'
          return await rollback('verify_failed', reason)
        }

        if (verifyResult.timedOut) {
          return await rollback(
            'verify_failed',
            `Verification command timed out after ${verifyTimeoutMs}ms.`,
            verifyResult
          )
        }
        if (verifyResult.exitCode !== 0) {
          const detail = (verifyResult.stderr.trim() || verifyResult.stdout.trim()).slice(0, 400)
          return await rollback(
            'verify_failed',
            `Verification command failed with exit code ${String(verifyResult.exitCode)}${detail ? `: ${detail}` : '.'}`,
            verifyResult
          )
        }
        const combinedOutput = `${verifyResult.stdout}\n${verifyResult.stderr}`.trim()
        if (combinedOutput.length === 0) {
          return await rollback(
            'verify_failed',
            'Verification command exited 0 but produced empty output; deterministic verification requires non-empty output.',
            verifyResult
          )
        }

        const checkNames = requiredChecks.length > 0 ? requiredChecks : ['verify']
        for (const checkName of checkNames) {
          observedChecks.push({
            name: checkName,
            status: 'pass',
            command: trimmedCommand,
            exitCode: 0,
            detail: combinedOutput.slice(0, 240)
          })
        }
      }

      // Stage 5: Seal RuntimeVerdictReceipt and verify invariants before commit.
      const testedTreeSha = await computeWorkspaceTreeHash(mainCwd)
      const receipt = buildVerdictReceipt({
        scenarioId: input.scenarioId ?? 'patch-transaction',
        verdict: 'PASS',
        claimedTreeSha: testedTreeSha,
        testedTreeSha,
        requiredChecks,
        observedChecks,
        tamperedFiles: [],
        strayFiles: [],
        issuedAt: new Date(now()).toISOString()
      })

      const verification = verifyVerdictReceipt(receipt, requiredChecks)
      if (!verification.valid) {
        return await rollback(
          'receipt_invalid',
          `Sealed verdict receipt failed validation: ${verification.reasons.join(' ')}`,
          verifyResult
        )
      }

      if (verifyResult !== undefined) {
        return {
          committed: true,
          rolledBack: false,
          stage: 'committed',
          appliedFiles: touchedFiles,
          addedFiles: added,
          modifiedFiles: modified,
          deletedFiles: deleted,
          receipt,
          verifyResult
        }
      }
      return {
        committed: true,
        rolledBack: false,
        stage: 'committed',
        appliedFiles: touchedFiles,
        addedFiles: added,
        modifiedFiles: modified,
        deletedFiles: deleted,
        receipt
      }
    } finally {
      await snapshotStore.dispose()
    }
  })
}

export { executePatchTransaction }
