import { resolve } from 'node:path'

import { MAX_WRITE_BYTES } from '../../contract'
import {
  applyEditHunks,
  detectLineEnding,
  generateWindowedDiff,
  splitBom
} from '../../filesystem/edit-diff'
import {
  computeContentHash,
  type FileContentTracker,
  shortContentHash,
  verifyFileContent
} from '../../filesystem/file-content-tracker'
import { normalizeMutationKey } from '../../filesystem/file-mutation-queue'
import { resolveWorkspacePath, type WorkspacePath } from '../../../workspace/fs/path-policy'
import type { CodeModeEditPlanStore } from './store'
import {
  CodeModeEditPlanError,
  type CodeModeEditPlanFileOperations,
  type CodeModeEditPlanFileSummary,
  type CodeModeEditPlanOp,
  type CodeModeEditPlanSummary,
  CodeModePlanEditsInputSchema,
  type CodeModePlannedEdit,
  type CodeModePlannedFileEntry,
  DEFAULT_EDIT_PLAN_TTL_MS,
  MAX_EDIT_PLAN_PREVIEW_BYTES,
  MAX_EDIT_PLAN_TOTAL_BYTES
} from './types'
import {
  buildPlanPreview,
  classifyResolveError,
  computeDeterministicPlanHash,
  computeNewFileDiff,
  defaultCodeModeEditPlanFileOperations,
  formatPlanCasConflict,
  planFileError,
  readPlanFile,
  truncateUtf8
} from './validator'

type PlanCodeModeEditsInput = {
  readonly cwd: string
  readonly operations: readonly CodeModeEditPlanOp[]
  readonly store?: CodeModeEditPlanStore
  readonly contentTracker?: FileContentTracker
  /**
   * Protected workspace paths (`.git`, `.mico`, `package.json`, `.env`, etc.) are rejected
   * fail-closed by default so PTC edit plans cannot silently modify sensitive project config.
   */
  readonly allowProtectedPaths?: boolean
  readonly signal?: AbortSignal
  readonly fileOperations?: Partial<Pick<CodeModeEditPlanFileOperations, 'readFile' | 'exists'>>
}

type PlanCodeModeEditsResult = {
  readonly plan: CodeModePlannedEdit
  readonly summary: CodeModeEditPlanSummary
}

/**
 * Pure dry-run multi-file edit planner (zero disk writes).
 * Validates schemas, workspace containment, protected-path policy, duplicate targets,
 * Content-Hash CAS preconditions, original-file-anchored hunks, and aggregate byte budgets,
 * producing a deterministic SHA-256 `planHash` bound to exact pre-state and post-state.
 */
async function planCodeModeEdits(input: PlanCodeModeEditsInput): Promise<PlanCodeModeEditsResult> {
  input.signal?.throwIfAborted()

  const parsed = CodeModePlanEditsInputSchema.safeParse({ operations: input.operations })
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ')
    throw new CodeModeEditPlanError(
      'invalid_input',
      `Invalid edit plan input. ${issues}. Correct the operations and retry.`,
      { errorKind: 'validation' }
    )
  }

  const readFile = input.fileOperations?.readFile ?? defaultCodeModeEditPlanFileOperations.readFile
  const exists = input.fileOperations?.exists ?? defaultCodeModeEditPlanFileOperations.exists
  const allowProtectedPaths = input.allowProtectedPaths === true

  const seenLockKeys = new Map<string, string>()
  const entries: CodeModePlannedFileEntry[] = []
  let totalFinalBytes = 0

  for (const op of parsed.data.operations) {
    input.signal?.throwIfAborted()

    if (op.kind === 'edit') {
      for (let index = 0; index < op.edits.length; index += 1) {
        if (op.edits[index].old_string === op.edits[index].new_string) {
          throw new CodeModeEditPlanError(
            'edit_failed',
            `Edit plan failed for ${op.file_path}: edits[${index}] old_string and new_string are identical. Provide an actual change.`,
            { errorKind: 'validation', details: { path: op.file_path, hunkIndex: index } }
          )
        }
      }
    }

    let target: WorkspacePath
    try {
      target = await resolveWorkspacePath(input.cwd, op.file_path, {
        allowMissing: op.kind === 'write'
      })
    } catch (error) {
      throw classifyResolveError(
        op.file_path,
        error instanceof Error ? error : new Error(String(error))
      )
    }

    if ((target.isProtected || target.isSensitiveCredential) && !allowProtectedPaths) {
      throw new CodeModeEditPlanError(
        'protected_path',
        `Edit plan rejected protected path "${op.file_path}". Protected paths (such as .git, .mico, .env, and package.json) cannot be modified by code-mode edit plans without explicit host approval.`,
        { details: { path: op.file_path, isProtected: true } }
      )
    }

    const lockKey = normalizeMutationKey(target.canonical)
    const previousFilePath = seenLockKeys.get(lockKey)
    if (previousFilePath !== undefined) {
      throw new CodeModeEditPlanError(
        'duplicate_target',
        `Edit plan contains duplicate target file "${op.file_path}" (same canonical file as "${previousFilePath}"). Combine all replacements for a file into a single edit operation.`,
        {
          errorKind: 'validation',
          details: { path: op.file_path, duplicateOf: previousFilePath }
        }
      )
    }
    seenLockKeys.set(lockKey, op.file_path)

    if (op.kind === 'edit') {
      const original = await readPlanFile(readFile, target.canonical, op.file_path)

      const verification = verifyFileContent(
        input.contentTracker,
        target.canonical,
        original,
        op.expected_hash
      )
      if (!verification.ok) {
        throw formatPlanCasConflict(
          op.file_path,
          'edit',
          verification.reason,
          verification.expectedHash,
          verification.actualHash
        )
      }

      const { bom, content: withoutBom } = splitBom(original)
      const lineEnding = detectLineEnding(withoutBom)
      const sourceLf = withoutBom.replaceAll('\r\n', '\n')

      let applied: ReturnType<typeof applyEditHunks>
      try {
        applied = applyEditHunks(sourceLf, op.edits)
      } catch (error) {
        throw planFileError(
          op.file_path,
          'Edit plan failed for',
          error instanceof Error ? error : String(error)
        )
      }

      const finalContent =
        bom + (lineEnding === '\r\n' ? applied.nextLf.replaceAll('\n', '\r\n') : applied.nextLf)
      if (finalContent === original) {
        throw new CodeModeEditPlanError(
          'edit_failed',
          `Edit plan produced no change for ${op.file_path}. Provide an actual change.`,
          { details: { path: op.file_path } }
        )
      }

      const finalBytes = Buffer.byteLength(finalContent, 'utf8')
      if (finalBytes > MAX_WRITE_BYTES) {
        throw new CodeModeEditPlanError(
          'size_limit_exceeded',
          `Planned output for "${op.file_path}" exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file write size limit.`,
          { details: { path: op.file_path, bytes: finalBytes, limitBytes: MAX_WRITE_BYTES } }
        )
      }

      totalFinalBytes += finalBytes
      if (totalFinalBytes > MAX_EDIT_PLAN_TOTAL_BYTES) {
        throw new CodeModeEditPlanError(
          'size_limit_exceeded',
          `Edit plan total size (${totalFinalBytes} bytes) exceeds the ${MAX_EDIT_PLAN_TOTAL_BYTES / (1024 * 1024)} MiB total plan limit.`,
          { details: { totalBytes: totalFinalBytes, limitBytes: MAX_EDIT_PLAN_TOTAL_BYTES } }
        )
      }

      const diffSummary = generateWindowedDiff(sourceLf, applied.nextLf)
      const boundedDiff = truncateUtf8(
        diffSummary.diff,
        MAX_EDIT_PLAN_PREVIEW_BYTES,
        '\n[...diff truncated]'
      ).text

      entries.push({
        filePath: op.file_path,
        canonicalPath: target.canonical,
        lockKey,
        target,
        operation: 'edited',
        baseHash: verification.currentHash,
        finalHash: computeContentHash(finalContent),
        finalContent,
        finalBytes,
        addedLines: diffSummary.addedLines,
        removedLines: diffSummary.removedLines,
        diff: boundedDiff,
        isProtected: target.isProtected,
        matchMode: applied.matchMode,
        replacements: applied.totalReplacements
      })
    } else {
      const finalBytes = Buffer.byteLength(op.content, 'utf8')
      if (finalBytes > MAX_WRITE_BYTES) {
        throw new CodeModeEditPlanError(
          'size_limit_exceeded',
          `Write content for "${op.file_path}" exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file write size limit.`,
          { details: { path: op.file_path, bytes: finalBytes, limitBytes: MAX_WRITE_BYTES } }
        )
      }

      totalFinalBytes += finalBytes
      if (totalFinalBytes > MAX_EDIT_PLAN_TOTAL_BYTES) {
        throw new CodeModeEditPlanError(
          'size_limit_exceeded',
          `Edit plan total size (${totalFinalBytes} bytes) exceeds the ${MAX_EDIT_PLAN_TOTAL_BYTES / (1024 * 1024)} MiB total plan limit.`,
          { details: { totalBytes: totalFinalBytes, limitBytes: MAX_EDIT_PLAN_TOTAL_BYTES } }
        )
      }

      const existed = await exists(target.canonical)
      if (!existed) {
        if (op.expected_hash !== undefined) {
          const expectedPrefix = shortContentHash(op.expected_hash.trim().toLowerCase())
          throw new CodeModeEditPlanError(
            'cas_conflict',
            `Write plan conflict on ${op.file_path}: expected_hash (${expectedPrefix}) was provided, but ${op.file_path} does not exist on disk.`,
            {
              details: {
                path: op.file_path,
                conflictReason: 'expected_hash_mismatch',
                expectedHash: expectedPrefix
              }
            }
          )
        }

        const { content: afterWithoutBom } = splitBom(op.content)
        const afterLf = afterWithoutBom.replaceAll('\r\n', '\n')
        const diffSummary = computeNewFileDiff(afterLf)
        const boundedDiff = truncateUtf8(
          diffSummary.diff,
          MAX_EDIT_PLAN_PREVIEW_BYTES,
          '\n[...diff truncated]'
        ).text

        entries.push({
          filePath: op.file_path,
          canonicalPath: target.canonical,
          lockKey,
          target,
          operation: 'created',
          baseHash: null,
          finalHash: computeContentHash(op.content),
          finalContent: op.content,
          finalBytes,
          addedLines: diffSummary.addedLines,
          removedLines: diffSummary.removedLines,
          diff: boundedDiff,
          isProtected: target.isProtected
        })
      } else {
        const original = await readPlanFile(readFile, target.canonical, op.file_path)

        const verification = verifyFileContent(
          input.contentTracker,
          target.canonical,
          original,
          op.expected_hash
        )
        if (!verification.ok) {
          throw formatPlanCasConflict(
            op.file_path,
            'write',
            verification.reason,
            verification.expectedHash,
            verification.actualHash
          )
        }

        const { content: beforeWithoutBom } = splitBom(original)
        const { content: afterWithoutBom } = splitBom(op.content)
        const diffSummary = generateWindowedDiff(
          beforeWithoutBom.replaceAll('\r\n', '\n'),
          afterWithoutBom.replaceAll('\r\n', '\n')
        )
        const boundedDiff = truncateUtf8(
          diffSummary.diff,
          MAX_EDIT_PLAN_PREVIEW_BYTES,
          '\n[...diff truncated]'
        ).text

        entries.push({
          filePath: op.file_path,
          canonicalPath: target.canonical,
          lockKey,
          target,
          operation: 'replaced',
          baseHash: verification.currentHash,
          finalHash: computeContentHash(op.content),
          finalContent: op.content,
          finalBytes,
          addedLines: diffSummary.addedLines,
          removedLines: diffSummary.removedLines,
          diff: boundedDiff,
          isProtected: target.isProtected
        })
      }
    }
  }

  const planHash = computeDeterministicPlanHash(entries)
  let totalAddedLines = 0
  let totalRemovedLines = 0
  const fileSummaries: CodeModeEditPlanFileSummary[] = entries.map((entry) => {
    totalAddedLines += entry.addedLines
    totalRemovedLines += entry.removedLines
    return {
      filePath: entry.filePath,
      operation: entry.operation,
      baseHash: entry.baseHash,
      nextHash: entry.finalHash,
      addedLines: entry.addedLines,
      removedLines: entry.removedLines,
      diff: entry.diff
    }
  })

  const { preview, previewTruncated } = buildPlanPreview(
    planHash,
    fileSummaries,
    totalAddedLines,
    totalRemovedLines
  )

  const summary: CodeModeEditPlanSummary = {
    planHash,
    fileCount: fileSummaries.length,
    totalAddedLines,
    totalRemovedLines,
    files: fileSummaries,
    preview,
    previewTruncated
  }

  const createdAt = input.store ? input.store.now() : Date.now()
  const ttlMs = input.store ? input.store.ttlMs : DEFAULT_EDIT_PLAN_TTL_MS
  const plan: CodeModePlannedEdit = {
    planHash,
    cwd: resolve(input.cwd),
    createdAt,
    expiresAt: createdAt + ttlMs,
    allowProtectedPaths,
    entries,
    summary
  }

  input.store?.save(plan)
  return { plan, summary }
}

export { type PlanCodeModeEditsInput, type PlanCodeModeEditsResult, planCodeModeEdits }
