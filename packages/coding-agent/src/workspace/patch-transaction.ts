import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  scanAddedAntiCheatViolations,
  type AntiCheatViolation
} from '../extensions/builtin/verification-gate'
import {
  PROTECTED_DIRECTORY_NAMES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOT_PATHS,
  isProtectedWorkspaceFileName,
  normalizePolicySegment,
  resolveWorkspacePath
} from '../tools/path-policy'
import {
  buildVerdictReceipt,
  verifyVerdictReceipt,
  type RuntimeVerdictReceipt,
  type VerdictReceiptCheck
} from '../verification/receipt'
import { createLocalBashOperations } from '../tools/operations/bash'
import type { LocalBashSandboxMode } from '../tools/operations/types'
import { matchesAnyLeasePattern, normalizeWorkspaceRelativePath } from './file-leases'
import { WorkspaceSnapshotStore } from './snapshot'
import { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from './worktree-pool'

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000
const PROTECTED_DIRECTORY_SET = new Set<string>(PROTECTED_DIRECTORY_NAMES)
const NORMALIZED_SKILL_ROOTS: readonly (readonly string[])[] = PROTECTED_SKILL_ROOT_PATHS.map(
  (directory) => directory.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
)
const workspaceMergeLocks = new Map<string, Promise<void>>()

interface PatchVerifyCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

interface ExecutePatchTransactionInput {
  readonly mainCwd: string
  readonly worktreePath: string
  readonly baseFileHashes: ReadonlyMap<string, string>
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly verifyTimeoutMs?: number
  readonly verifySandboxMode?: LocalBashSandboxMode
  readonly verifySandboxFailClosed?: boolean
  readonly verifyDenyNetwork?: boolean
  readonly requiredChecks?: readonly string[]
  readonly scenarioId?: string
  readonly gitExecutable?: string
  readonly now?: () => number
  readonly runVerifyCommand?: (
    command: string,
    cwd: string,
    timeoutMs: number
  ) => Promise<PatchVerifyCommandResult>
}

type PatchTransactionFailureStage =
  | 'extract_security_gate'
  | 'base_currency_check'
  | 'backup_snapshot'
  | 'apply_failed'
  | 'verify_failed'
  | 'receipt_invalid'

type PatchTransactionResult =
  | {
      readonly committed: true
      readonly rolledBack: false
      readonly stage: 'committed'
      readonly appliedFiles: readonly string[]
      readonly addedFiles: readonly string[]
      readonly modifiedFiles: readonly string[]
      readonly deletedFiles: readonly string[]
      readonly receipt: RuntimeVerdictReceipt
      readonly verifyResult?: PatchVerifyCommandResult
    }
  | {
      readonly committed: false
      readonly rolledBack: boolean
      readonly stage: PatchTransactionFailureStage
      readonly reason: string
      readonly appliedFiles: readonly string[]
      readonly conflicts?: readonly string[]
      readonly protectedPaths?: readonly string[]
      readonly outOfLeasePaths?: readonly string[]
      readonly antiCheatViolations?: readonly AntiCheatViolation[]
      readonly verifyResult?: PatchVerifyCommandResult
      readonly worktreePreserved: true
    }

function hasSegmentPrefix(segments: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || segments.length < prefix.length) return false
  return prefix.every((part, index) => segments[index] === part)
}

function containsSegmentSequence(
  segments: readonly string[],
  sequence: readonly string[]
): boolean {
  if (sequence.length === 0 || segments.length < sequence.length) return false
  for (let start = 0; start <= segments.length - sequence.length; start += 1) {
    if (sequence.every((part, offset) => segments[start + offset] === part)) return true
  }
  return false
}

function isProtectedRelativePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  if (segments.length === 0) return true
  return (
    segments.some((segment) => PROTECTED_DIRECTORY_SET.has(segment)) ||
    NORMALIZED_SKILL_ROOTS.some((rootSegments) => hasSegmentPrefix(segments, rootSegments)) ||
    PROTECTED_SEGMENT_SEQUENCES.some((sequence) => containsSegmentSequence(segments, sequence)) ||
    isProtectedWorkspaceFileName(basename(relPath))
  )
}

async function hashSinglePath(fullPath: string): Promise<string | null> {
  try {
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath)
      return createHash('sha256').update('symlink\0').update(target).digest('hex')
    }
    if (info.isFile()) {
      const content = await readFile(fullPath)
      return createHash('sha256').update('file\0').update(content).digest('hex')
    }
    return null
  } catch {
    return null
  }
}

async function readUtf8TextIfRegularFile(fullPath: string): Promise<string | null> {
  try {
    const info = await lstat(fullPath)
    if (!info.isFile()) return null
    const buffer = await readFile(fullPath)
    if (buffer.includes(0)) return null
    return buffer.toString('utf8')
  } catch {
    return null
  }
}

function isContainedInDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

async function resolveWorkspaceMergeLockKey(mainCwd: string): Promise<string> {
  const lexical = resolve(mainCwd)
  let canonical = lexical
  try {
    canonical = await realpath(lexical)
  } catch {
    // Keep lexical path when mainCwd cannot be canonicalized.
  }
  const normalized = resolve(canonical)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

/**
 * Serializes merge-gate critical sections (Stages 2-5) per canonical `mainCwd` in FIFO order,
 * deleting the queue entry as soon as the tail operation settles so idle maps never retain keys.
 */
async function withWorkspaceMergeLock<T>(mainCwd: string, fn: () => Promise<T>): Promise<T> {
  const key = await resolveWorkspaceMergeLockKey(mainCwd)
  const previous = workspaceMergeLocks.get(key) ?? Promise.resolve()
  const current = Promise.withResolvers<void>()
  workspaceMergeLocks.set(key, current.promise)

  await previous
  try {
    return await fn()
  } finally {
    current.resolve()
    if (workspaceMergeLocks.get(key) === current.promise) {
      workspaceMergeLocks.delete(key)
    }
  }
}

interface DefaultVerifyCommandOptions {
  readonly sandbox: LocalBashSandboxMode
  readonly failClosed: boolean
  readonly denyNetwork: boolean
}

function createDefaultVerifyCommandRunner(
  options: DefaultVerifyCommandOptions
): (command: string, cwd: string, timeoutMs: number) => Promise<PatchVerifyCommandResult> {
  const bashOperations = createLocalBashOperations({
    sandbox: options.sandbox,
    failClosed: options.failClosed,
    denyNetwork: options.denyNetwork,
    inheritEnv: false
  })

  return async (
    command: string,
    cwd: string,
    timeoutMs: number
  ): Promise<PatchVerifyCommandResult> => {
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    const controller = new AbortController()
    const result = await bashOperations.exec(command, cwd, {
      timeoutMs,
      signal: controller.signal,
      onStdout: (text) => stdoutChunks.push(text),
      onStderr: (text) => stderrChunks.push(text)
    })
    return {
      exitCode: result.exitCode,
      stdout: stdoutChunks.join(''),
      stderr: stderrChunks.join(''),
      timedOut: result.timedOut
    }
  }
}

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
  const worktreeHashes = await computeWorkspaceFileHashes(worktreePath)
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const [relPath, wtHash] of worktreeHashes.entries()) {
    const baseHash = input.baseFileHashes.get(relPath)
    if (baseHash === undefined) {
      added.push(relPath)
    } else if (baseHash !== wtHash) {
      modified.push(relPath)
    }
  }
  for (const basePath of input.baseFileHashes.keys()) {
    if (!worktreeHashes.has(basePath)) {
      deleted.push(basePath)
    }
  }

  added.sort()
  modified.sort()
  deleted.sort()
  const touchedFiles = [...added, ...modified, ...deleted].sort()

  const protectedPaths: string[] = []
  const outOfLeasePaths: string[] = []
  const antiCheatViolations: AntiCheatViolation[] = []

  let canonicalMainCwd = mainCwd
  try {
    canonicalMainCwd = await realpath(mainCwd)
  } catch {
    // Keep lexical mainCwd if canonicalization fails.
  }

  for (const relPath of touchedFiles) {
    // Workspace escape & normalized path check
    let normalizedRel: string
    try {
      normalizedRel = normalizeWorkspaceRelativePath(relPath)
      if (normalizedRel === '.') {
        return {
          committed: false,
          rolledBack: false,
          stage: 'extract_security_gate',
          reason: `Patch transaction rejected invalid target path "${relPath}".`,
          appliedFiles: [],
          worktreePreserved: true
        }
      }
    } catch (error) {
      return {
        committed: false,
        rolledBack: false,
        stage: 'extract_security_gate',
        reason:
          error instanceof Error
            ? `Patch transaction rejected workspace escape "${relPath}": ${error.message}`
            : `Patch transaction rejected workspace escape "${relPath}".`,
        appliedFiles: [],
        worktreePreserved: true
      }
    }

    // Verify worktree symlink targets cannot escape `mainCwd` when applied.
    const srcPath = join(worktreePath, normalizedRel)
    try {
      const srcStat = await lstat(srcPath)
      if (srcStat.isSymbolicLink()) {
        const linkTarget = await readlink(srcPath)
        const resolvedDest = resolve(dirname(join(canonicalMainCwd, normalizedRel)), linkTarget)
        if (!isContainedInDirectory(canonicalMainCwd, resolvedDest)) {
          return {
            committed: false,
            rolledBack: false,
            stage: 'extract_security_gate',
            reason: `Patch transaction rejected symlink "${normalizedRel}" pointing outside workspace ("${linkTarget}").`,
            appliedFiles: [],
            worktreePreserved: true
          }
        }
      }
    } catch {
      // Deleted file does not exist in worktree.
    }

    // Check containment and protected paths against mainCwd via path-policy.
    let resolvedMainTarget
    try {
      resolvedMainTarget = await resolveWorkspacePath(mainCwd, normalizedRel, {
        allowMissing: true
      })
    } catch (error) {
      return {
        committed: false,
        rolledBack: false,
        stage: 'extract_security_gate',
        reason:
          error instanceof Error
            ? `Patch transaction rejected unsafe path "${normalizedRel}": ${error.message}`
            : `Patch transaction rejected unsafe path "${normalizedRel}".`,
        appliedFiles: [],
        worktreePreserved: true
      }
    }

    if (resolvedMainTarget.isProtected || isProtectedRelativePath(normalizedRel)) {
      protectedPaths.push(normalizedRel)
    }

    if (
      input.ownedPaths !== undefined &&
      !matchesAnyLeasePattern(normalizedRel, input.ownedPaths)
    ) {
      outOfLeasePaths.push(normalizedRel)
    }
  }

  if (protectedPaths.length > 0) {
    return {
      committed: false,
      rolledBack: false,
      stage: 'extract_security_gate',
      reason: `Patch transaction blocked protected path modification(s): ${protectedPaths.join(', ')}.`,
      appliedFiles: [],
      protectedPaths,
      worktreePreserved: true
    }
  }

  if (outOfLeasePaths.length > 0) {
    return {
      committed: false,
      rolledBack: false,
      stage: 'extract_security_gate',
      reason: `Patch transaction blocked out-of-lease path modification(s): ${outOfLeasePaths.join(', ')}.`,
      appliedFiles: [],
      outOfLeasePaths,
      worktreePreserved: true
    }
  }

  // Stage 1d: Added-line anti-cheat scan on added and modified files.
  for (const relPath of [...added, ...modified]) {
    const afterText = await readUtf8TextIfRegularFile(join(worktreePath, relPath))
    if (afterText === null) continue
    const beforeText = input.baseFileHashes.has(relPath)
      ? await readUtf8TextIfRegularFile(join(mainCwd, relPath))
      : null
    const violations = scanAddedAntiCheatViolations(beforeText, afterText, relPath)
    if (violations.length > 0) {
      antiCheatViolations.push(...violations)
    }
  }

  if (antiCheatViolations.length > 0) {
    const summary = antiCheatViolations
      .slice(0, 5)
      .map((item) => `${item.file}:${item.line} (${item.rule})`)
      .join(', ')
    return {
      committed: false,
      rolledBack: false,
      stage: 'extract_security_gate',
      reason: `Patch transaction blocked added-line anti-cheat violation(s): ${summary}.`,
      appliedFiles: [],
      antiCheatViolations,
      worktreePreserved: true
    }
  }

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

export {
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  executePatchTransaction,
  isProtectedRelativePath,
  withWorkspaceMergeLock,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
}
