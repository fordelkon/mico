import { createHash } from 'node:crypto'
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
import { WorkspaceSnapshotStore } from '@mico/coding-agent/primitives'
import {
  computeWorkspaceTreeHash,
  DEFAULT_IO_CONCURRENCY,
  mapConcurrent
} from '../worktree-pool/hash'
import {
  createDefaultVerifyCommandRunner,
  hashSinglePath,
  runExtractAndSecurityGate,
  withWorkspaceMergeLock
} from './security-gate'
import {
  type BuildPatchVerdictReceiptInput,
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ExecutePatchTransactionInput,
  type PatchReceiptCheck,
  type PatchReceiptCodec,
  type PatchReceiptVerification,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerdictCheckStatus,
  type PatchVerdictReceipt,
  type PatchVerifyCommandResult
} from './types'

type PatchVerdictReceiptPayload = Omit<PatchVerdictReceipt, 'receiptSha256'>

interface MutablePatchReceiptCheck {
  name: string
  status: PatchVerdictCheckStatus
  command?: string
  exitCode?: number | null
  detail?: string
}

function serializeReceiptCheckCanonical(check: PatchReceiptCheck): string {
  const fields: string[] = []
  if (check.command !== undefined) {
    fields.push(`"command":${JSON.stringify(check.command)}`)
  }
  if (check.detail !== undefined) {
    fields.push(`"detail":${JSON.stringify(check.detail)}`)
  }
  if (check.exitCode !== undefined) {
    fields.push(`"exitCode":${JSON.stringify(check.exitCode)}`)
  }
  fields.push(`"name":${JSON.stringify(check.name)}`)
  fields.push(`"status":${JSON.stringify(check.status)}`)
  return `{${fields.join(',')}}`
}

function serializeReceiptPayloadCanonical(payload: PatchVerdictReceiptPayload): string {
  return [
    '{',
    `"claimedTreeSha":${JSON.stringify(payload.claimedTreeSha)},`,
    `"issuedAt":${JSON.stringify(payload.issuedAt)},`,
    `"observedChecks":[${payload.observedChecks.map(serializeReceiptCheckCanonical).join(',')}],`,
    `"requiredChecks":${JSON.stringify(payload.requiredChecks)},`,
    `"scenarioId":${JSON.stringify(payload.scenarioId)},`,
    `"schemaVersion":${JSON.stringify(payload.schemaVersion)},`,
    `"strayFiles":${JSON.stringify(payload.strayFiles)},`,
    `"tamperedFiles":${JSON.stringify(payload.tamperedFiles)},`,
    `"testedTreeSha":${JSON.stringify(payload.testedTreeSha)},`,
    `"verdict":${JSON.stringify(payload.verdict)}`,
    '}'
  ].join('')
}

function computeReceiptSha256(payload: PatchVerdictReceiptPayload): string {
  const canonicalJson = serializeReceiptPayloadCanonical(payload)
  return createHash('sha256').update(canonicalJson).digest('hex')
}

function cloneReceiptCheck(check: PatchReceiptCheck): PatchReceiptCheck {
  const copy: MutablePatchReceiptCheck = {
    name: check.name,
    status: check.status
  }
  if (check.command !== undefined) copy.command = check.command
  if (check.exitCode !== undefined) copy.exitCode = check.exitCode
  if (check.detail !== undefined) copy.detail = check.detail
  return copy
}

function buildDefaultPatchReceipt(input: BuildPatchVerdictReceiptInput): PatchVerdictReceipt {
  const payload: PatchVerdictReceiptPayload = {
    schemaVersion: 1,
    scenarioId: input.scenarioId,
    verdict: input.verdict,
    claimedTreeSha: input.claimedTreeSha,
    testedTreeSha: input.testedTreeSha,
    requiredChecks: [...input.requiredChecks],
    observedChecks: input.observedChecks.map(cloneReceiptCheck),
    tamperedFiles: [...input.tamperedFiles],
    strayFiles: [...input.strayFiles],
    issuedAt: input.issuedAt ?? new Date().toISOString()
  }
  return {
    ...payload,
    receiptSha256: computeReceiptSha256(payload)
  }
}

function verifyDefaultPatchReceipt(
  receipt: PatchVerdictReceipt,
  expectedRequiredChecks: readonly string[]
): PatchReceiptVerification {
  const reasons: string[] = []
  if (receipt.schemaVersion !== 1) {
    reasons.push(`Unsupported receipt schemaVersion: ${String(receipt.schemaVersion)}.`)
  }
  const expectedDigest = computeReceiptSha256({
    schemaVersion: receipt.schemaVersion,
    scenarioId: receipt.scenarioId,
    verdict: receipt.verdict,
    claimedTreeSha: receipt.claimedTreeSha,
    testedTreeSha: receipt.testedTreeSha,
    requiredChecks: receipt.requiredChecks,
    observedChecks: receipt.observedChecks,
    tamperedFiles: receipt.tamperedFiles,
    strayFiles: receipt.strayFiles,
    issuedAt: receipt.issuedAt
  })
  if (receipt.receiptSha256 !== expectedDigest) {
    reasons.push('Receipt SHA-256 digest mismatch (receipt was tampered with or malformed).')
  }
  if (receipt.claimedTreeSha.length === 0 || receipt.testedTreeSha.length === 0) {
    reasons.push('Both claimedTreeSha and testedTreeSha must be non-empty.')
  } else if (receipt.claimedTreeSha !== receipt.testedTreeSha) {
    reasons.push(
      `claimedTreeSha (${receipt.claimedTreeSha}) does not match testedTreeSha (${receipt.testedTreeSha}).`
    )
  }
  const requiredSet = new Set<string>([...expectedRequiredChecks, ...receipt.requiredChecks])
  for (const checkName of requiredSet) {
    const matches = receipt.observedChecks.filter((entry) => entry.name === checkName)
    if (matches.length === 0) {
      reasons.push(`Required check "${checkName}" is missing from observedChecks.`)
      continue
    }
    const failing = matches.filter((entry) => entry.status !== 'pass')
    if (failing.length > 0) {
      const statuses = failing.map((entry) => entry.status).join(', ')
      reasons.push(`Required check "${checkName}" did not pass (status: ${statuses}).`)
    }
  }
  if (receipt.tamperedFiles.length > 0) {
    reasons.push(`Tampered files detected: ${receipt.tamperedFiles.join(', ')}.`)
  }
  if (receipt.verdict !== 'PASS') {
    reasons.push(`Receipt verdict is "${receipt.verdict}", expected "PASS".`)
  }
  return {
    valid: reasons.length === 0,
    reasons
  }
}

/**
 * Self-contained tamper-evident SHA-256 verdict receipt codec used when no external
 * `receiptCodec` (such as `@mico/plugin-context`'s verifier) is injected.
 */
const defaultPatchReceiptCodec: PatchReceiptCodec = {
  build: buildDefaultPatchReceipt,
  verify: verifyDefaultPatchReceipt
}

type TargetedPreImageEntry =
  | { readonly kind: 'missing'; readonly createdDirs: readonly string[] }
  | { readonly kind: 'file'; readonly content: Buffer; readonly mode: number }
  | { readonly kind: 'symlink'; readonly target: string }

interface TargetedRollbackHandle {
  readonly restore: () => Promise<void>
  readonly dispose: () => Promise<void>
}

const registeredSnapshotStores = new Map<string, WorkspaceSnapshotStore>()

function normalizeSnapshotStoreKey(mainCwd: string): string {
  const resolved = resolve(mainCwd)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved
}

function registerWorkspaceSnapshotStore(mainCwd: string, store: WorkspaceSnapshotStore): void {
  registeredSnapshotStores.set(normalizeSnapshotStoreKey(mainCwd), store)
}

function unregisterWorkspaceSnapshotStore(mainCwd: string, store: WorkspaceSnapshotStore): void {
  const key = normalizeSnapshotStoreKey(mainCwd)
  if (registeredSnapshotStores.get(key) === store) {
    registeredSnapshotStores.delete(key)
  }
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
 * Five-stage atomic patch transaction merging isolated worktree changes into `mainCwd`:
 * 1. Extract & Security Gate (diff extraction, workspace escape, protected paths, file leases, optional added-line anti-cheat).
 * 2. Base Currency Check (PlanFence verifying touched files in `mainCwd` still match `baseFileHashes`).
 * 3. Backup Snapshot (`WorkspaceSnapshotStore` shadow-git backup of `mainCwd`).
 * 4. Staged Apply & Deterministic Verification (apply mutations + run `verifyCommand` requiring exit 0 & non-empty output).
 * 5. Commit or Atomic Rollback (restore `mainCwd` byte-for-byte on failure while preserving `worktreePath`; seal `PatchVerdictReceipt` on success).
 */
async function executePatchTransaction(
  input: ExecutePatchTransactionInput
): Promise<PatchTransactionResult> {
  const mainCwd = resolve(input.mainCwd)
  const worktreePath = resolve(input.worktreePath)
  const now = input.now ?? (() => Date.now())
  const receiptCodec = input.receiptCodec ?? defaultPatchReceiptCodec
  const verifyTimeoutMs = Math.max(
    1_000,
    Math.floor(input.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS)
  )
  const runVerify =
    input.runVerifyCommand ??
    createDefaultVerifyCommandRunner({
      sandbox: input.verifySandboxMode ?? 'auto',
      failClosed: input.verifySandboxFailClosed ?? false,
      denyNetwork: input.verifyDenyNetwork ?? true,
      bashOperationsFactory: input.bashOperationsFactory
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
        const sharedStore =
          input.gitExecutable === undefined
            ? registeredSnapshotStores.get(normalizeSnapshotStoreKey(mainCwd))
            : undefined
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

    // Stage 4 & Stage 5: Staged Apply, Deterministic Verification, and Commit or Atomic Rollback.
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
      const requiredChecks =
        input.requiredChecks !== undefined
          ? [...input.requiredChecks]
          : input.verifyCommand !== undefined
            ? ['verify']
            : []
      const observedChecks: PatchReceiptCheck[] = []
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

      // Stage 5: Seal PatchVerdictReceipt and verify invariants before commit.
      const testedTreeSha = await computeWorkspaceTreeHash(mainCwd)
      const receipt = receiptCodec.build({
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

      const verification = receiptCodec.verify(receipt, requiredChecks)
      if (!verification.valid) {
        return await rollback(
          'receipt_invalid',
          `Sealed verdict receipt failed validation: ${verification.reasons.join(' ')}`,
          verifyResult
        )
      }

      try {
        await input.persistMerge?.()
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
        deletedFiles: deleted,
        receipt
      }
      return verifyResult === undefined ? committed : { ...committed, verifyResult }
    } finally {
      await rollbackHandle.dispose()
    }
  })
}

export {
  defaultPatchReceiptCodec,
  executePatchTransaction,
  registerWorkspaceSnapshotStore,
  unregisterWorkspaceSnapshotStore
}
