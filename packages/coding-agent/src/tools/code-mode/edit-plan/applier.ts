import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'

import { type WorkspaceSnapshotRecord, WorkspaceSnapshotStore } from '../../../workspace/snapshot'
import {
  computeContentHash,
  type FileContentTracker,
  shortContentHash
} from '../../filesystem/file-content-tracker'
import {
  collectMissingParentDirs,
  collectPostWriteSyntaxDiagnostics,
  rollbackTouchedEntries,
  withSortedFileMutationLocks
} from './rollback'
import { type CodeModeEditPlanStore, normalizePlanHash } from './store'
import {
  type CodeModeAppliedFileResult,
  CodeModeApplyEditPlanInputSchema,
  type CodeModeApplyEditPlanResult,
  CodeModeEditPlanError,
  type CodeModeEditPlanFileOperations,
  type CodeModePlannedFileEntry
} from './types'
import {
  compareStringsLexical,
  defaultCodeModeEditPlanFileOperations,
  isMissingPathError
} from './validator'

type ApplyCodeModeEditPlanInput = {
  readonly planHash: string
  readonly store: CodeModeEditPlanStore
  readonly contentTracker?: FileContentTracker
  readonly signal?: AbortSignal
  /**
   * When true, captures a shadow-git `WorkspaceSnapshotStore` backup before mutating
   * in addition to the deterministic per-file in-memory pre-write byte backup.
   */
  readonly useGitSnapshotBackup?: boolean
  readonly gitExecutable?: string
  readonly fileOperations?: Partial<CodeModeEditPlanFileOperations>
  /**
   * Runs `checkWrittenFileSyntax` once across all written files after a successful commit.
   * Defaults to `true` when using default local file operations, `false` when custom
   * `fileOperations` are supplied, unless explicitly specified.
   */
  readonly checkSyntax?: boolean
}

/**
 * Atomically applies a previously planned `planHash` from `CodeModeEditPlanStore`.
 *
 * Guarantees:
 * - Fail-closed store lookup (missing, expired, already consumed, or in-flight plans reject).
 * - Deadlock-free lock acquisition across all target files in sorted canonical-path order.
 * - Full TOCTOU revalidation (`target.revalidate()`) and live Content-Hash CAS drift verification
 *   for every file BEFORE any disk write occurs.
 * - Deterministic pre-write raw-byte backup (plus optional shadow-git `WorkspaceSnapshotStore`)
 *   with automatic byte-for-byte rollback and newly created file cleanup if any write fails.
 * - Single-use consumption, `FileContentTracker` update, and bounded post-write syntax diagnostics.
 */
async function applyCodeModeEditPlan(
  input: ApplyCodeModeEditPlanInput
): Promise<CodeModeApplyEditPlanResult> {
  input.signal?.throwIfAborted()

  const parsedHash = CodeModeApplyEditPlanInputSchema.safeParse({ planHash: input.planHash })
  if (!parsedHash.success) {
    const issue = parsedHash.error.issues[0]?.message ?? 'Invalid planHash.'
    throw new CodeModeEditPlanError('invalid_input', `Invalid applyEditPlan input. ${issue}`, {
      errorKind: 'validation'
    })
  }

  const normalizedHash = normalizePlanHash(parsedHash.data.planHash)
  const lookup = input.store.beginApply(normalizedHash)
  if (lookup.status === 'missing') {
    throw new CodeModeEditPlanError(
      'plan_not_found',
      `Edit plan ${shortContentHash(normalizedHash)} was not found. Call planEdits first.`,
      { details: { planHash: normalizedHash } }
    )
  }
  if (lookup.status === 'expired') {
    throw new CodeModeEditPlanError(
      'plan_expired',
      `Edit plan ${shortContentHash(normalizedHash)} has expired. Re-run planEdits to generate a fresh plan.`,
      { details: { planHash: normalizedHash, expiredAt: lookup.expiredAt } }
    )
  }
  if (lookup.status === 'consumed') {
    throw new CodeModeEditPlanError(
      'plan_already_consumed',
      `Edit plan ${shortContentHash(normalizedHash)} has already been applied. Plans are single-use; call planEdits to prepare new changes.`,
      { details: { planHash: normalizedHash, consumedAt: lookup.consumedAt } }
    )
  }
  if (lookup.status === 'applying') {
    throw new CodeModeEditPlanError(
      'plan_already_consumed',
      `Edit plan ${shortContentHash(normalizedHash)} is already being applied concurrently.`,
      { details: { planHash: normalizedHash } }
    )
  }

  const { plan } = lookup
  let committed = false

  const fileOps: CodeModeEditPlanFileOperations = {
    readFile: input.fileOperations?.readFile ?? defaultCodeModeEditPlanFileOperations.readFile,
    exists: input.fileOperations?.exists ?? defaultCodeModeEditPlanFileOperations.exists,
    mkdir: input.fileOperations?.mkdir ?? defaultCodeModeEditPlanFileOperations.mkdir,
    writeFile: input.fileOperations?.writeFile ?? defaultCodeModeEditPlanFileOperations.writeFile,
    removeFile: input.fileOperations?.removeFile ?? defaultCodeModeEditPlanFileOperations.removeFile
  }
  const usesDefaultWrite = input.fileOperations?.writeFile === undefined
  const shouldCheckSyntax = input.checkSyntax ?? input.fileOperations === undefined

  const sortedEntries = [...plan.entries].sort((left, right) =>
    compareStringsLexical(left.lockKey, right.lockKey)
  )

  try {
    return await withSortedFileMutationLocks(sortedEntries, async () => {
      input.signal?.throwIfAborted()

      if (input.store.isExpired(plan)) {
        throw new CodeModeEditPlanError(
          'plan_expired',
          `Edit plan ${shortContentHash(plan.planHash)} expired while waiting for file locks. Re-run planEdits.`,
          { details: { planHash: plan.planHash, expiredAt: plan.expiresAt } }
        )
      }

      // Phase 1: TOCTOU revalidation for EVERY target before touching disk.
      for (const entry of sortedEntries) {
        input.signal?.throwIfAborted()
        try {
          await entry.target.revalidate()
        } catch (error) {
          if (error instanceof Error && isMissingPathError(error) && entry.baseHash !== null) {
            throw new CodeModeEditPlanError(
              'cas_conflict',
              `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: "${entry.filePath}" was deleted since planning (expected hash ${shortContentHash(entry.baseHash)}). Re-run planEdits.`,
              {
                details: {
                  path: entry.filePath,
                  planHash: plan.planHash,
                  expectedBaseHash: shortContentHash(entry.baseHash),
                  currentHash: null
                }
              }
            )
          }
          const detail = error instanceof Error ? error.message : String(error)
          throw new CodeModeEditPlanError(
            'toctou_violation',
            `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: target "${entry.filePath}" changed identity since planning. ${detail}`,
            { details: { path: entry.filePath, planHash: plan.planHash } }
          )
        }
      }

      // Phase 2: Live Content-Hash CAS drift verification + exact pre-write byte backup capture.
      const preWriteBackups = new Map<string, Buffer | null>()
      for (const entry of sortedEntries) {
        input.signal?.throwIfAborted()
        const existed = await fileOps.exists(entry.canonicalPath)

        if (entry.baseHash === null) {
          if (existed) {
            throw new CodeModeEditPlanError(
              'cas_conflict',
              `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: "${entry.filePath}" now exists on disk (expected absent when planned). Re-run planEdits.`,
              {
                details: {
                  path: entry.filePath,
                  planHash: plan.planHash,
                  expectedBaseHash: null
                }
              }
            )
          }
          preWriteBackups.set(entry.canonicalPath, null)
          continue
        }

        if (!existed) {
          throw new CodeModeEditPlanError(
            'cas_conflict',
            `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: "${entry.filePath}" was deleted since planning (expected hash ${shortContentHash(entry.baseHash)}). Re-run planEdits.`,
            {
              details: {
                path: entry.filePath,
                planHash: plan.planHash,
                expectedBaseHash: shortContentHash(entry.baseHash),
                currentHash: null
              }
            }
          )
        }

        let liveText: string
        try {
          liveText = await fileOps.readFile(entry.canonicalPath)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new CodeModeEditPlanError(
            'toctou_violation',
            `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: could not verify "${entry.filePath}" (${detail}).`,
            { details: { path: entry.filePath, planHash: plan.planHash } }
          )
        }

        const liveHash = computeContentHash(liveText)
        if (liveHash !== entry.baseHash) {
          throw new CodeModeEditPlanError(
            'cas_conflict',
            `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: "${entry.filePath}" changed on disk since planning (expected ${shortContentHash(entry.baseHash)}, found ${shortContentHash(liveHash)}). Re-run planEdits against the latest files.`,
            {
              details: {
                path: entry.filePath,
                planHash: plan.planHash,
                expectedBaseHash: shortContentHash(entry.baseHash),
                currentHash: shortContentHash(liveHash)
              }
            }
          )
        }

        // The local reader rejects invalid UTF-8 and retains BOM, so the backup is byte-exact.
        preWriteBackups.set(entry.canonicalPath, Buffer.from(liveText, 'utf8'))
      }

      // Phase 3: Optional shadow-git WorkspaceSnapshotStore backup alongside exact in-memory backup.
      let snapshotStore: WorkspaceSnapshotStore | undefined
      let snapshotRecord: WorkspaceSnapshotRecord | undefined
      let backupUsedGitSnapshot = false
      if (input.useGitSnapshotBackup === true) {
        snapshotStore = new WorkspaceSnapshotStore(plan.cwd, {
          gitExecutable: input.gitExecutable
        })
        snapshotRecord = await snapshotStore.capture()
        backupUsedGitSnapshot = snapshotRecord.backend === 'shadow-git'
      }

      let canonicalCwd = plan.cwd
      try {
        canonicalCwd = await realpath(plan.cwd)
      } catch {
        // Fall back to resolved lexical workspace root when realpath is unavailable.
      }

      const touchedEntries: CodeModePlannedFileEntry[] = []
      const createdDirs = new Set<string>()

      try {
        // Phase 4: Atomic write loop (O_NOFOLLOW + dev/ino safety via defaultWriteOperations).
        let failedEntry: CodeModePlannedFileEntry | undefined
        try {
          for (const entry of sortedEntries) {
            failedEntry = entry
            input.signal?.throwIfAborted()
            await entry.target.revalidate()

            const parentDir = dirname(entry.canonicalPath)
            if (entry.operation === 'created') {
              const missingDirs = await collectMissingParentDirs(
                canonicalCwd,
                entry.canonicalPath,
                fileOps.exists
              )
              for (const missingDir of missingDirs) {
                createdDirs.add(missingDir)
              }
            }

            touchedEntries.push(entry)
            await fileOps.mkdir(parentDir)
            await fileOps.writeFile(entry.canonicalPath, entry.finalContent)
          }
          failedEntry = undefined
        } catch (writeError) {
          await rollbackTouchedEntries({
            plan,
            touchedEntries,
            failedEntry,
            preWriteBackups,
            createdDirs,
            fileOps,
            usesDefaultWrite,
            snapshotStore,
            snapshotRecord,
            causeMessage: writeError instanceof Error ? writeError.message : String(writeError)
          })
        }

        // Phase 5: Commit — consume single-use plan, update FileContentTracker, run syntax checks.
        input.store.markConsumed(normalizedHash)
        committed = true

        for (const entry of plan.entries) {
          input.contentTracker?.record(entry.canonicalPath, entry.finalContent)
        }

        const syntaxSignal = input.signal ?? new AbortController().signal
        const { diagnostics: syntaxDiagnostics, byPath: syntaxByPath } = shouldCheckSyntax
          ? await collectPostWriteSyntaxDiagnostics(plan.entries, syntaxSignal)
          : { diagnostics: [], byPath: new Map<string, string>() }

        let totalAddedLines = 0
        let totalRemovedLines = 0
        const appliedFiles: CodeModeAppliedFileResult[] = plan.entries.map((entry) => {
          totalAddedLines += entry.addedLines
          totalRemovedLines += entry.removedLines
          const syntaxError = syntaxByPath.get(entry.filePath)
          const baseResult: CodeModeAppliedFileResult = {
            filePath: entry.filePath,
            operation: entry.operation,
            baseHash: entry.baseHash,
            contentHash: shortContentHash(entry.finalHash),
            nextHash: entry.finalHash,
            bytesWritten: entry.finalBytes,
            addedLines: entry.addedLines,
            removedLines: entry.removedLines
          }
          if (syntaxError !== undefined) {
            return { ...baseResult, syntaxError }
          }
          return baseResult
        })

        return {
          applied: true,
          planHash: plan.planHash,
          fileCount: appliedFiles.length,
          files: appliedFiles,
          totalAddedLines,
          totalRemovedLines,
          syntaxDiagnostics,
          backupUsedGitSnapshot
        }
      } finally {
        await snapshotStore?.dispose()
      }
    })
  } finally {
    if (!committed) {
      input.store.cancelApply(normalizedHash)
    }
  }
}

export { type ApplyCodeModeEditPlanInput, applyCodeModeEditPlan }
