import { constants } from 'node:fs'
import { type FileHandle, lstat, open, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative } from 'node:path'

import type { JsonObject } from '@mico/ai-providers'

import type { WorkspaceSnapshotRecord, WorkspaceSnapshotStore } from '../../../workspace/snapshot'
import { shortContentHash } from '../../filesystem/file-content-tracker'
import { withFileMutationQueue } from '../../filesystem/file-mutation-queue'
import { checkWrittenFileSyntax } from '../../filesystem/syntax-check'
import {
  CodeModeEditPlanError,
  type CodeModeEditPlanFileOperations,
  type CodeModeEditSyntaxDiagnostic,
  type CodeModePlannedEdit,
  type CodeModePlannedFileEntry,
  MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES,
  SYNTAX_CHECK_CONCURRENCY
} from './types'
import { isUnsupportedNoFollowError, truncateUtf8 } from './validator'

const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0
const O_NONBLOCK_FLAG = constants.O_NONBLOCK ?? 0

type CollectedSyntaxDiagnosticsResult = {
  readonly diagnostics: readonly CodeModeEditSyntaxDiagnostic[]
  readonly byPath: ReadonlyMap<string, string>
}

type RollbackEditPlanInput = {
  readonly plan: CodeModePlannedEdit
  readonly touchedEntries: readonly CodeModePlannedFileEntry[]
  readonly failedEntry: CodeModePlannedFileEntry | undefined
  readonly preWriteBackups: ReadonlyMap<string, Buffer | null>
  readonly createdDirs: ReadonlySet<string>
  readonly fileOps: CodeModeEditPlanFileOperations
  readonly usesDefaultWrite: boolean
  readonly snapshotStore: WorkspaceSnapshotStore | undefined
  readonly snapshotRecord: WorkspaceSnapshotRecord | undefined
  readonly causeMessage: string
}

async function openNoFollow(targetPath: string, flags: number, mode?: number): Promise<FileHandle> {
  if (O_NOFOLLOW_FLAG === 0) {
    return open(targetPath, flags, mode)
  }
  try {
    return await open(targetPath, flags | O_NOFOLLOW_FLAG, mode)
  } catch (error) {
    if (error instanceof Error && isUnsupportedNoFollowError(error)) {
      return open(targetPath, flags, mode)
    }
    throw error
  }
}

async function writeRegularFileBufferNoFollow(targetPath: string, content: Buffer): Promise<void> {
  const handle = await openNoFollow(
    targetPath,
    constants.O_WRONLY | constants.O_CREAT | O_NONBLOCK_FLAG,
    0o666
  )
  try {
    const handleStat = await handle.stat({ bigint: true })
    if (!handleStat.isFile()) {
      throw new Error('Rollback requires a regular file target.')
    }
    const pathStat = await lstat(targetPath, { bigint: true })
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw new Error('The file target changed while opening for rollback.')
    }
    await handle.truncate(0)
    let offset = 0
    while (offset < content.length) {
      const { bytesWritten } = await handle.write(content, offset, content.length - offset, offset)
      if (bytesWritten === 0) {
        throw new Error('Rollback write failed to make progress on target file.')
      }
      offset += bytesWritten
    }
  } finally {
    await handle.close()
  }
}

async function withSortedFileMutationLocks<T>(
  sortedEntries: readonly CodeModePlannedFileEntry[],
  fn: () => Promise<T>
): Promise<T> {
  const acquire = (index: number): Promise<T> => {
    if (index >= sortedEntries.length) return fn()
    const entry = sortedEntries[index]
    return withFileMutationQueue(entry.target.path, () => acquire(index + 1), {
      canonicalPath: entry.canonicalPath
    })
  }
  return acquire(0)
}

async function collectMissingParentDirs(
  canonicalCwd: string,
  canonicalFilePath: string,
  exists: (targetPath: string) => Promise<boolean>
): Promise<string[]> {
  const missing: string[] = []
  let current = dirname(canonicalFilePath)
  while (current !== canonicalCwd && current !== dirname(current)) {
    const rel = relative(canonicalCwd, current)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) break
    if (await exists(current)) break
    missing.push(current)
    current = dirname(current)
  }
  return missing
}

function sortDirsDeepestFirst(dirs: Iterable<string>): string[] {
  return [...new Set(dirs)].sort((left, right) => {
    const depthDelta = right.split(/[\\/]/).length - left.split(/[\\/]/).length
    if (depthDelta !== 0) return depthDelta
    return right.length - left.length
  })
}

async function isFileAlreadyMatchingBackup(
  canonicalPath: string,
  backup: Buffer,
  readFile: (targetPath: string) => Promise<string>
): Promise<boolean> {
  try {
    const currentText = await readFile(canonicalPath)
    return Buffer.from(currentText, 'utf8').equals(backup)
  } catch {
    return false
  }
}

async function rollbackTouchedEntries(input: RollbackEditPlanInput): Promise<never> {
  const {
    plan,
    touchedEntries,
    failedEntry,
    preWriteBackups,
    createdDirs,
    fileOps,
    usesDefaultWrite,
    snapshotStore,
    snapshotRecord,
    causeMessage
  } = input

  const rollbackErrors: string[] = []
  const restoredFiles: string[] = []
  const removedFiles: string[] = []

  for (let index = touchedEntries.length - 1; index >= 0; index -= 1) {
    const entry = touchedEntries[index]
    const backup = preWriteBackups.get(entry.canonicalPath)
    const isFailingEntry = failedEntry === entry
    try {
      if (backup === null || backup === undefined) {
        if (!isFailingEntry || (await fileOps.exists(entry.canonicalPath))) {
          await fileOps.removeFile(entry.canonicalPath)
          removedFiles.push(entry.filePath)
        }
      } else {
        const alreadyPristine =
          isFailingEntry &&
          (await isFileAlreadyMatchingBackup(entry.canonicalPath, backup, fileOps.readFile))
        if (!alreadyPristine) {
          if (usesDefaultWrite) {
            await writeRegularFileBufferNoFollow(entry.canonicalPath, backup)
          } else {
            await fileOps.writeFile(entry.canonicalPath, backup.toString('utf8'))
          }
          restoredFiles.push(entry.filePath)
        }
      }
    } catch (rollbackError) {
      const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      rollbackErrors.push(`${entry.filePath}: ${detail}`)
    }
  }

  for (const createdDir of sortDirsDeepestFirst(createdDirs)) {
    try {
      await rmdir(createdDir)
    } catch {
      // Ignore non-empty or already removed directories during best-effort cleanup.
    }
  }

  if (rollbackErrors.length > 0 && snapshotStore !== undefined && snapshotRecord !== undefined) {
    try {
      await snapshotStore.restore(snapshotRecord)
      rollbackErrors.length = 0
    } catch (snapshotRestoreError) {
      const detail =
        snapshotRestoreError instanceof Error
          ? snapshotRestoreError.message
          : String(snapshotRestoreError)
      rollbackErrors.push(`snapshot restore: ${detail}`)
    }
  }

  const failedPath = failedEntry?.filePath ?? 'unknown'
  const failureDetails: JsonObject = {
    planHash: plan.planHash,
    failedPath,
    rolledBack: rollbackErrors.length === 0,
    restoredFiles,
    removedFiles
  }
  if (rollbackErrors.length > 0) {
    failureDetails.rollbackErrors = rollbackErrors
    throw new CodeModeEditPlanError(
      'rollback_incomplete',
      `Edit plan ${shortContentHash(plan.planHash)} failed while writing "${failedPath}" (${causeMessage}), and rollback encountered errors: ${rollbackErrors.join('; ')}.`,
      { details: failureDetails }
    )
  }

  throw new CodeModeEditPlanError(
    'apply_rolled_back',
    `Edit plan ${shortContentHash(plan.planHash)} failed while writing "${failedPath}" (${causeMessage}). All modified files were rolled back to their exact pre-apply state.`,
    { details: failureDetails }
  )
}

async function collectPostWriteSyntaxDiagnostics(
  entries: readonly CodeModePlannedFileEntry[],
  signal: AbortSignal
): Promise<CollectedSyntaxDiagnosticsResult> {
  const rawResults: Array<CodeModeEditSyntaxDiagnostic | null> = Array.from(
    { length: entries.length },
    () => null
  )

  let nextIndex = 0
  const workerCount = Math.min(SYNTAX_CHECK_CONCURRENCY, entries.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < entries.length) {
      const currentIndex = nextIndex
      nextIndex += 1
      if (signal.aborted) return
      const entry = entries[currentIndex]
      try {
        const diagnostic = await checkWrittenFileSyntax(
          entry.target.path,
          entry.finalContent,
          signal
        )
        if (diagnostic !== null && diagnostic.length > 0) {
          rawResults[currentIndex] = { filePath: entry.filePath, diagnostic }
        }
      } catch {
        // Post-write syntax diagnostics are fail-open and never roll back committed edits.
      }
    }
  })

  await Promise.all(workers)

  const diagnostics: CodeModeEditSyntaxDiagnostic[] = []
  const byPath = new Map<string, string>()
  let usedBytes = 0
  for (const item of rawResults) {
    if (item === null) continue
    const itemBytes =
      Buffer.byteLength(item.filePath, 'utf8') + Buffer.byteLength(item.diagnostic, 'utf8')
    if (usedBytes + itemBytes > MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES) {
      const remaining =
        MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES -
        usedBytes -
        Buffer.byteLength(item.filePath, 'utf8')
      if (remaining > 32) {
        const truncated = truncateUtf8(item.diagnostic, remaining, '\n[...truncated]').text
        diagnostics.push({ filePath: item.filePath, diagnostic: truncated })
        byPath.set(item.filePath, truncated)
      }
      break
    }
    usedBytes += itemBytes
    diagnostics.push(item)
    byPath.set(item.filePath, item.diagnostic)
  }

  return { diagnostics, byPath }
}

export {
  collectMissingParentDirs,
  collectPostWriteSyntaxDiagnostics,
  rollbackTouchedEntries,
  withSortedFileMutationLocks
}
