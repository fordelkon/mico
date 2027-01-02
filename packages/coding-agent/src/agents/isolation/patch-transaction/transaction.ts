import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
  writeFile
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { WorkspaceSnapshotStore } from '../../../workspace/snapshot'
import { DEFAULT_IO_CONCURRENCY, mapConcurrent } from '../worktree-pool/hash'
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

type TargetedPreImageEntry =
  | { readonly kind: 'missing'; readonly createdDirs: readonly string[] }
  | { readonly kind: 'file'; readonly content: Buffer; readonly mode: number }
  | { readonly kind: 'symlink'; readonly target: string }

interface TargetedRollbackHandle {
  readonly restore: () => Promise<void>
  readonly dispose: () => Promise<void>
}

async function collectMissingParentDirs(mainCwd: string, relPath: string): Promise<string[]> {
  const missing: string[] = []
  let cursor = dirname(relPath)
  while (cursor && cursor !== '.') {
    try {
      await lstat(join(mainCwd, cursor))
      break
    } catch {
      missing.push(cursor)
      cursor = dirname(cursor)
    }
  }
  return missing
}

/**
 * Captures an `O(|touchedFiles|)` in-memory pre-image snapshot when no external `verifyCommand`
 * runs against `mainCwd`. Returns `null` if any target path is currently a directory so the
 * caller falls back transparently to `WorkspaceSnapshotStore`.
 */
async function captureTargetedRollback(
  mainCwd: string,
  touchedFiles: readonly string[]
): Promise<TargetedRollbackHandle | null> {
  const captured = await mapConcurrent(
    touchedFiles,
    DEFAULT_IO_CONCURRENCY,
    async (relPath): Promise<readonly [string, TargetedPreImageEntry | 'directory-conflict']> => {
      const fullPath = join(mainCwd, relPath)
      try {
        const info = await lstat(fullPath)
        if (info.isDirectory()) {
          return [relPath, 'directory-conflict']
        }
        if (info.isSymbolicLink()) {
          return [relPath, { kind: 'symlink', target: await readlink(fullPath) }]
        }
        if (info.isFile()) {
          return [
            relPath,
            {
              kind: 'file',
              content: await readFile(fullPath),
              mode: info.mode & 0o777
            }
          ]
        }
        return [relPath, 'directory-conflict']
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          const createdDirs = await collectMissingParentDirs(mainCwd, relPath)
          return [relPath, { kind: 'missing', createdDirs }]
        }
        throw error
      }
    }
  )

  const entries = new Map<string, TargetedPreImageEntry>()
  const createdDirsSet = new Set<string>()
  for (const [relPath, entry] of captured) {
    if (entry === 'directory-conflict') return null
    entries.set(relPath, entry)
    if (entry.kind === 'missing') {
      for (const dir of entry.createdDirs) createdDirsSet.add(dir)
    }
  }

  const dirsDeepestFirst = [...createdDirsSet].sort((left, right) => {
    const depthDelta = right.split('/').length - left.split('/').length
    return depthDelta !== 0 ? depthDelta : right.length - left.length
  })

  return {
    async restore(): Promise<void> {
      for (const [relPath, entry] of entries.entries()) {
        const dest = join(mainCwd, relPath)
        if (entry.kind === 'missing') {
          await rm(dest, { recursive: true, force: true })
          continue
        }
        await mkdir(dirname(dest), { recursive: true })
        if (entry.kind === 'symlink') {
          await rm(dest, { recursive: true, force: true })
          await symlink(entry.target, dest)
        } else {
          try {
            const existing = await lstat(dest)
            if (existing.isSymbolicLink() || existing.isDirectory()) {
              await rm(dest, { recursive: true, force: true })
            }
          } catch {
            // File does not exist yet.
          }
          await writeFile(dest, entry.content)
          if (process.platform !== 'win32') {
            await chmod(dest, entry.mode).catch(() => {})
          }
        }
      }
      for (const relDir of dirsDeepestFirst) {
        await rmdir(join(mainCwd, relDir)).catch(() => {})
      }
    },
    async dispose(): Promise<void> {}
  }
}

/**
 * Atomic patch transaction merging isolated worktree changes into `mainCwd`:
 * 1. Extract & Security Gate (diff extraction, workspace escape, protected paths, file leases, added-line anti-cheat).
 * 2. Base Currency Check (PlanFence verifying touched files in `mainCwd` still match `baseFileHashes`).
 * 3. Backup Snapshot (`O(|touchedFiles|)` pre-image or `WorkspaceSnapshotStore` shadow-git backup of `mainCwd`).
 * 4. Staged Apply, Deterministic Verification (`verifyCommand` requiring exit 0 & non-empty output), and Commit or Atomic Rollback.
 */
async function executePatchTransaction(
  input: ExecutePatchTransactionInput
): Promise<PatchTransactionResult> {
  const mainCwd = resolve(input.mainCwd)
  const worktreePath = resolve(input.worktreePath)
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

  // Stages 2-4 execute under a FIFO per-canonical-mainCwd merge lock matching WorktreeMergeGate.tla
  // so concurrent workers never interleave PlanFence checks, backups, apply, or rollback.
  return withWorkspaceMergeLock(mainCwd, async () => {
    // Stage 2: Base Currency Check (PlanFence).
    const currencyChecks = await mapConcurrent(
      touchedFiles,
      DEFAULT_IO_CONCURRENCY,
      async (relPath) => {
        const expectedHash = input.baseFileHashes.get(relPath) ?? null
        const currentHash = await hashSinglePath(join(mainCwd, relPath))
        return currentHash !== expectedHash ? relPath : null
      }
    )
    const conflicts = currencyChecks.filter((relPath): relPath is string => relPath !== null)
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

    // Stage 3: Backup Snapshot (`O(|touchedFiles|)` pre-image fast-path when no shell verification runs;
    // shadow-git `WorkspaceSnapshotStore` when `verifyCommand` can touch arbitrary workspace files).
    let rollbackHandle: TargetedRollbackHandle
    try {
      const targeted =
        input.verifyCommand === undefined
          ? await captureTargetedRollback(mainCwd, touchedFiles)
          : null
      if (targeted !== null) {
        rollbackHandle = targeted
      } else {
        const sharedStore = input.gitExecutable === undefined ? input.snapshotStore : undefined
        const ownsStore = sharedStore === undefined
        const snapshotStore =
          sharedStore ??
          new WorkspaceSnapshotStore(mainCwd, {
            gitExecutable: input.gitExecutable
          })
        try {
          const backupSnapshot = await snapshotStore.capture()
          rollbackHandle = {
            restore: () => snapshotStore.restore(backupSnapshot),
            dispose: () => (ownsStore ? snapshotStore.dispose() : Promise.resolve())
          }
        } catch (error) {
          if (ownsStore) await snapshotStore.dispose()
          throw error
        }
      }
    } catch (error) {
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

    // Stage 4: Staged Apply, Deterministic Verification, and Commit or Atomic Rollback.
    const rollback = async (
      stage: PatchTransactionFailureStage,
      reason: string,
      verifyResult?: PatchVerifyCommandResult
    ): Promise<PatchTransactionResult> => {
      await rollbackHandle.restore()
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
      }

      try {
        await input.persistMerge?.(touchedFiles)
      } catch (error) {
        await rollbackHandle.restore()
        throw error
      }
      const committed: Extract<PatchTransactionResult, { committed: true }> = {
        committed: true,
        rolledBack: false,
        stage: 'committed',
        appliedFiles: touchedFiles,
        addedFiles: added,
        modifiedFiles: modified,
        deletedFiles: deleted
      }
      return verifyResult === undefined ? committed : { ...committed, verifyResult }
    } finally {
      await rollbackHandle.dispose()
    }
  })
}

export { executePatchTransaction }
