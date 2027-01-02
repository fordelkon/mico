import { createHash } from 'node:crypto'
import { realpath, rm, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import { sliceUtf8Start } from '@mico/protocol'
import { resolveWorkspacePath, type WorkspacePath } from '../../../governance/path-policy'
import { assertEditSize, EditSizeLimitError, MAX_WRITE_BYTES } from '../../contract/limits'
import { normalizeMutationKey, withFileMutationQueue } from '../../operations/file-mutation-queue'
import {
  defaultEditOperations,
  defaultWriteOperations,
  writeRegularFileBytes
} from '../../operations/filesystem'
import {
  type ApplyEditHunksResult,
  applyEditHunks,
  detectLineEnding,
  generateWindowedDiff,
  splitBom,
  type WindowedDiffResult
} from '../edit-diff'
import {
  computeContentHash,
  type FileContentTracker,
  shortContentHash,
  verifyFileContent
} from '../file-content-tracker'
import { checkWrittenFileSyntax } from '../syntax-check'
import {
  type AppliedFileResult,
  ApplyEditPlanInputSchema,
  type ApplyEditPlanResult,
  DEFAULT_EDIT_PLAN_TTL_MS,
  DEFAULT_MAX_STORED_EDIT_PLANS,
  EditPlanError,
  type EditPlanFileOperations,
  type EditPlanFileSummary,
  type EditPlanLookupResult,
  type EditPlanOp,
  type EditPlanStoreOptions,
  type EditPlanSummary,
  type EditSyntaxDiagnostic,
  MAX_EDIT_PLAN_PREVIEW_BYTES,
  MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES,
  MAX_EDIT_PLAN_TOTAL_BYTES,
  PlanEditsInputSchema,
  type PlannedEdit,
  type PlannedFileEntry,
  SYNTAX_CHECK_CONCURRENCY
} from './types'

const defaultEditPlanFileOperations: EditPlanFileOperations = {
  readFile: (targetPath) => defaultEditOperations.readFile(targetPath),
  exists: (targetPath) => defaultWriteOperations.exists(targetPath),
  mkdir: (dirPath) => defaultWriteOperations.mkdir(dirPath),
  writeFile: (targetPath, content) => defaultWriteOperations.writeFile(targetPath, content),
  removeFile: (targetPath) => rm(targetPath, { force: true })
}

function normalizePlanHash(planHash: string): string {
  return planHash.trim().toLowerCase()
}

/**
 * Bounded session-scoped in-memory store for edit plans.
 * Enforces LRU eviction, TTL expiration, concurrent-apply reservation, and strict single-use
 * consumption so each approved `planHash` can commit at most once.
 */
class EditPlanStore {
  readonly #plans = new Map<string, PlannedEdit>()
  readonly #consumed = new Map<string, number>()
  readonly #inFlight = new Set<string>()
  readonly #maxPlans: number
  readonly #maxConsumedHistory: number
  readonly #ttlMs: number
  readonly #now: () => number

  constructor(options: EditPlanStoreOptions = {}) {
    this.#maxPlans = Math.max(1, Math.floor(options.maxPlans ?? DEFAULT_MAX_STORED_EDIT_PLANS))
    this.#maxConsumedHistory = Math.max(64, this.#maxPlans * 4)
    this.#ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_EDIT_PLAN_TTL_MS))
    this.#now = options.now ?? Date.now
  }

  get size(): number {
    return this.#plans.size
  }

  get maxPlans(): number {
    return this.#maxPlans
  }

  get ttlMs(): number {
    return this.#ttlMs
  }

  now(): number {
    return this.#now()
  }

  isExpired(plan: PlannedEdit): boolean {
    return this.#now() >= plan.expiresAt
  }

  save(plan: PlannedEdit): void {
    const key = normalizePlanHash(plan.planHash)
    // A freshly planned diff re-authorizes that hash even if an earlier identical plan ran.
    this.#consumed.delete(key)
    if (this.#plans.has(key)) {
      this.#plans.delete(key)
    }
    this.#plans.set(key, plan)
    while (this.#plans.size > this.#maxPlans) {
      const oldestKey = this.#plans.keys().next().value
      if (oldestKey === undefined) break
      if (this.#inFlight.has(oldestKey)) {
        // Keep in-flight plan resident and evict the oldest non-in-flight entry instead.
        let evicted = false
        for (const candidateKey of this.#plans.keys()) {
          if (!this.#inFlight.has(candidateKey)) {
            this.#plans.delete(candidateKey)
            evicted = true
            break
          }
        }
        if (!evicted) break
      } else {
        this.#plans.delete(oldestKey)
      }
    }
  }

  inspect(planHash: string): EditPlanLookupResult {
    const key = normalizePlanHash(planHash)
    if (this.#inFlight.has(key)) {
      return { status: 'applying' }
    }
    const consumedAt = this.#consumed.get(key)
    if (consumedAt !== undefined) {
      return { status: 'consumed', consumedAt }
    }
    const plan = this.#plans.get(key)
    if (plan === undefined) {
      return { status: 'missing' }
    }
    if (this.isExpired(plan)) {
      this.#plans.delete(key)
      return { status: 'expired', expiredAt: plan.expiresAt }
    }
    // Refresh recency so actively inspected plans stay resident under LRU eviction.
    this.#plans.delete(key)
    this.#plans.set(key, plan)
    return { status: 'ready', plan }
  }

  get(planHash: string): PlannedEdit | undefined {
    const lookup = this.inspect(planHash)
    return lookup.status === 'ready' ? lookup.plan : undefined
  }

  beginApply(planHash: string): EditPlanLookupResult {
    const lookup = this.inspect(planHash)
    if (lookup.status !== 'ready') return lookup
    this.#inFlight.add(normalizePlanHash(planHash))
    return lookup
  }

  cancelApply(planHash: string): void {
    this.#inFlight.delete(normalizePlanHash(planHash))
  }

  markConsumed(planHash: string): boolean {
    const key = normalizePlanHash(planHash)
    this.#inFlight.delete(key)
    const existed = this.#plans.delete(key)
    if (this.#consumed.has(key)) {
      this.#consumed.delete(key)
    }
    this.#consumed.set(key, this.#now())
    while (this.#consumed.size > this.#maxConsumedHistory) {
      const oldest = this.#consumed.keys().next().value
      if (oldest === undefined) break
      this.#consumed.delete(oldest)
    }
    return existed
  }

  delete(planHash: string): boolean {
    const key = normalizePlanHash(planHash)
    this.#inFlight.delete(key)
    this.#consumed.delete(key)
    return this.#plans.delete(key)
  }

  clear(): void {
    this.#plans.clear()
    this.#consumed.clear()
    this.#inFlight.clear()
  }
}

type TruncatedUtf8Result = {
  readonly text: string
  readonly truncated: boolean
}

type PlanPreviewResult = {
  readonly preview: string
  readonly previewTruncated: boolean
}

function compareStringsLexical(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function truncateUtf8(text: string, maxBytes: number, marker: string): TruncatedUtf8Result {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, maxBytes - markerBytes)
  return {
    text: sliceUtf8Start(text, budget) + marker,
    truncated: true
  }
}

function isMissingPathError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function computeNewFileDiff(afterLf: string): WindowedDiffResult {
  if (afterLf.length === 0) {
    return { diff: '', firstChangedLine: 0, addedLines: 0, removedLines: 0 }
  }
  if (afterLf === '\n') {
    return { diff: '@@ -0,0 +1,1 @@\n+ ', firstChangedLine: 1, addedLines: 1, removedLines: 0 }
  }
  const withoutTrailingNewline = afterLf.endsWith('\n') ? afterLf.slice(0, -1) : afterLf
  return generateWindowedDiff('', withoutTrailingNewline)
}

function computeDeterministicPlanHash(entries: readonly PlannedFileEntry[]): string {
  const canonicalSorted = [...entries]
    .sort((left, right) => compareStringsLexical(left.lockKey, right.lockKey))
    .map((entry) => ({
      canonicalPath: entry.canonicalPath,
      baseHash: entry.baseHash,
      finalHash: entry.finalHash
    }))
  return createHash('sha256')
    .update('mico-code-mode-edit-plan-v1\0')
    .update(JSON.stringify(canonicalSorted))
    .digest('hex')
}

function buildPlanPreview(
  planHash: string,
  files: readonly EditPlanFileSummary[],
  totalAddedLines: number,
  totalRemovedLines: number
): PlanPreviewResult {
  const header = `Edit Plan ${shortContentHash(planHash)} (${files.length} file(s), +${totalAddedLines}/-${totalRemovedLines})`
  const sections = [header]
  for (const file of files) {
    const fileHeader = `--- ${file.filePath} (${file.operation}, +${file.addedLines}/-${file.removedLines})`
    if (file.diff.length > 0) {
      sections.push(`${fileHeader}\n${file.diff}`)
    } else {
      sections.push(fileHeader)
    }
  }
  const rawPreview = sections.join('\n\n')
  const bounded = truncateUtf8(
    rawPreview,
    MAX_EDIT_PLAN_PREVIEW_BYTES,
    '\n[...preview truncated at 16 KiB]'
  )
  return {
    preview: bounded.text,
    previewTruncated: bounded.truncated
  }
}

function classifyResolveError(filePath: string, error: Error): EditPlanError {
  const message = error.message
  if (
    message.includes('inside the session workspace') ||
    message.includes('Too many symbolic links') ||
    message.includes('Too many parent directory traversals')
  ) {
    return new EditPlanError(
      'workspace_escape',
      `Edit plan rejected unsafe path "${filePath}": ${message}`,
      { details: { path: filePath } }
    )
  }
  if (isMissingPathError(error)) {
    return new EditPlanError(
      'edit_failed',
      `Edit plan failed for "${filePath}": file does not exist. Use kind="write" to create a new file.`,
      { details: { path: filePath } }
    )
  }
  return new EditPlanError('edit_failed', `Edit plan failed to resolve "${filePath}": ${message}`, {
    details: { path: filePath }
  })
}

function formatPlanCasConflict(
  filePath: string,
  operationKind: 'edit' | 'write',
  reason: 'expected_hash_mismatch' | 'stale_since_read',
  expectedHash: string,
  actualHash: string
): EditPlanError {
  const expectedPrefix = shortContentHash(expectedHash)
  const currentPrefix = shortContentHash(actualHash)
  const label = operationKind === 'edit' ? 'Edit' : 'Write'
  const detail =
    reason === 'expected_hash_mismatch'
      ? `expected_hash (${expectedPrefix}) does not match current file hash (${currentPrefix})`
      : `file changed on disk since it was last read or written (expected ${expectedPrefix}, current hash ${currentPrefix})`
  return new EditPlanError(
    'cas_conflict',
    `${label} plan conflict on ${filePath}: ${detail}. Re-read ${filePath} or pass expected_hash="${currentPrefix}".`,
    {
      details: {
        path: filePath,
        conflictReason: reason,
        expectedHash: expectedPrefix,
        currentHash: currentPrefix
      }
    }
  )
}

function planFileError(path: string, context: string, error: Error | string): EditPlanError {
  const message = error instanceof Error ? error.message : String(error)
  const tooLarge = error instanceof EditSizeLimitError
  return new EditPlanError(
    tooLarge ? 'size_limit_exceeded' : 'edit_failed',
    `${context} "${path}": ${message}`,
    { details: tooLarge ? { path, limitBytes: MAX_WRITE_BYTES } : { path } }
  )
}

async function readPlanFile(
  readFile: EditPlanFileOperations['readFile'],
  canonical: string,
  path: string
): Promise<string> {
  try {
    const original = await readFile(canonical)
    assertEditSize(Buffer.byteLength(original, 'utf8'), 'File')
    return original
  } catch (error) {
    throw planFileError(
      path,
      'Edit plan could not read',
      error instanceof Error ? error : String(error)
    )
  }
}

type PlanEditsInput = {
  readonly cwd: string
  readonly operations: readonly EditPlanOp[]
  readonly store?: EditPlanStore
  readonly contentTracker?: FileContentTracker
  readonly signal?: AbortSignal
  readonly fileOperations?: Partial<Pick<EditPlanFileOperations, 'readFile' | 'exists'>>
}

type PlanEditsResult = {
  readonly plan: PlannedEdit
  readonly summary: EditPlanSummary
}

/**
 * Pure dry-run multi-file edit planner (zero disk writes).
 * Validates schemas, workspace containment, protected-path policy, duplicate targets,
 * Content-Hash CAS preconditions, original-file-anchored hunks, and aggregate byte budgets,
 * producing a deterministic SHA-256 `planHash` bound to exact pre-state and post-state.
 */
async function planEdits(input: PlanEditsInput): Promise<PlanEditsResult> {
  input.signal?.throwIfAborted()

  const parsed = PlanEditsInputSchema.safeParse({ operations: input.operations })
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ')
    throw new EditPlanError(
      'invalid_input',
      `Invalid edit plan input. ${issues}. Correct the operations and retry.`,
      { errorKind: 'validation' }
    )
  }

  const readFile = input.fileOperations?.readFile ?? defaultEditPlanFileOperations.readFile
  const exists = input.fileOperations?.exists ?? defaultEditPlanFileOperations.exists

  const seenLockKeys = new Map<string, string>()
  const entries: PlannedFileEntry[] = []
  let totalFinalBytes = 0

  for (const op of parsed.data.operations) {
    input.signal?.throwIfAborted()

    if (op.kind === 'edit') {
      for (let index = 0; index < op.edits.length; index += 1) {
        if (op.edits[index].old_string === op.edits[index].new_string) {
          throw new EditPlanError(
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

    if (target.isProtected || target.isSensitiveCredential) {
      throw new EditPlanError(
        'protected_path',
        `Edit plan rejected protected path "${op.file_path}". Protected paths (such as .git, .mico, .env, and package.json) cannot be modified by edit plans without explicit host approval.`,
        { details: { path: op.file_path, isProtected: true } }
      )
    }

    const lockKey = normalizeMutationKey(target.canonical)
    const previousFilePath = seenLockKeys.get(lockKey)
    if (previousFilePath !== undefined) {
      throw new EditPlanError(
        'duplicate_target',
        `Edit plan contains duplicate target file "${op.file_path}" (same canonical file as "${previousFilePath}"). Combine all replacements for a file into a single edit operation.`,
        {
          errorKind: 'validation',
          details: { path: op.file_path, duplicateOf: previousFilePath }
        }
      )
    }
    seenLockKeys.set(lockKey, op.file_path)

    const readBaseline = async () => {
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
          op.kind,
          verification.reason,
          verification.expectedHash,
          verification.actualHash
        )
      }

      return { original, hash: verification.currentHash }
    }

    const reserveBytes = (finalContent: string) => {
      const finalBytes = Buffer.byteLength(finalContent, 'utf8')
      if (finalBytes > MAX_WRITE_BYTES) {
        throw new EditPlanError(
          'size_limit_exceeded',
          `${op.kind === 'edit' ? 'Planned output' : 'Write content'} for "${op.file_path}" exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file write size limit.`,
          { details: { path: op.file_path, bytes: finalBytes, limitBytes: MAX_WRITE_BYTES } }
        )
      }

      totalFinalBytes += finalBytes
      if (totalFinalBytes > MAX_EDIT_PLAN_TOTAL_BYTES) {
        throw new EditPlanError(
          'size_limit_exceeded',
          `Edit plan total size (${totalFinalBytes} bytes) exceeds the ${MAX_EDIT_PLAN_TOTAL_BYTES / (1024 * 1024)} MiB total plan limit.`,
          { details: { totalBytes: totalFinalBytes, limitBytes: MAX_EDIT_PLAN_TOTAL_BYTES } }
        )
      }

      return finalBytes
    }

    let baseHash: string | null
    let finalContent: string
    let finalBytes: number
    let diffSummary: WindowedDiffResult
    let applied: ApplyEditHunksResult | undefined
    if (op.kind === 'edit') {
      const { original, hash } = await readBaseline()
      baseHash = hash
      const { bom, content: withoutBom } = splitBom(original)
      const lineEnding = detectLineEnding(withoutBom)
      const sourceLf = withoutBom.replaceAll('\r\n', '\n')

      try {
        applied = applyEditHunks(sourceLf, op.edits)
      } catch (error) {
        throw planFileError(
          op.file_path,
          'Edit plan failed for',
          error instanceof Error ? error : String(error)
        )
      }

      finalContent =
        bom + (lineEnding === '\r\n' ? applied.nextLf.replaceAll('\n', '\r\n') : applied.nextLf)
      if (finalContent === original) {
        throw new EditPlanError(
          'edit_failed',
          `Edit plan produced no change for ${op.file_path}. Provide an actual change.`,
          { details: { path: op.file_path } }
        )
      }

      finalBytes = reserveBytes(finalContent)
      diffSummary = generateWindowedDiff(sourceLf, applied.nextLf)
    } else {
      finalContent = op.content
      finalBytes = reserveBytes(finalContent)
      const afterLf = splitBom(finalContent).content.replaceAll('\r\n', '\n')
      if (await exists(target.canonical)) {
        const { original, hash } = await readBaseline()
        baseHash = hash
        const beforeLf = splitBom(original).content.replaceAll('\r\n', '\n')
        diffSummary = generateWindowedDiff(beforeLf, afterLf)
      } else {
        if (op.expected_hash !== undefined) {
          const expectedPrefix = shortContentHash(op.expected_hash.trim().toLowerCase())
          throw new EditPlanError(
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

        baseHash = null
        diffSummary = computeNewFileDiff(afterLf)
      }
    }

    entries.push({
      filePath: op.file_path,
      canonicalPath: target.canonical,
      lockKey,
      target,
      operation: applied ? 'edited' : baseHash === null ? 'created' : 'replaced',
      baseHash,
      finalHash: computeContentHash(finalContent),
      finalContent,
      finalBytes,
      addedLines: diffSummary.addedLines,
      removedLines: diffSummary.removedLines,
      diff: truncateUtf8(diffSummary.diff, MAX_EDIT_PLAN_PREVIEW_BYTES, '\n[...diff truncated]')
        .text,
      ...(applied && { matchMode: applied.matchMode, replacements: applied.totalReplacements })
    })
  }

  const planHash = computeDeterministicPlanHash(entries)
  let totalAddedLines = 0
  let totalRemovedLines = 0
  const fileSummaries: EditPlanFileSummary[] = entries.map((entry) => {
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

  const summary: EditPlanSummary = {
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
  const plan: PlannedEdit = {
    planHash,
    cwd: resolve(input.cwd),
    createdAt,
    expiresAt: createdAt + ttlMs,
    entries,
    summary
  }

  input.store?.save(plan)
  return { plan, summary }
}

type CollectedSyntaxDiagnosticsResult = {
  readonly diagnostics: readonly EditSyntaxDiagnostic[]
  readonly byPath: ReadonlyMap<string, string>
}

type RollbackEditPlanInput = {
  readonly plan: PlannedEdit
  readonly touchedEntries: readonly PlannedFileEntry[]
  readonly failedEntry: PlannedFileEntry | undefined
  readonly preWriteBackups: ReadonlyMap<string, Buffer | null>
  readonly createdDirs: ReadonlySet<string>
  readonly fileOps: EditPlanFileOperations
  readonly usesDefaultWrite: boolean
  readonly causeMessage: string
}

async function withSortedFileMutationLocks<T>(
  sortedEntries: readonly PlannedFileEntry[],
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
            await writeRegularFileBytes(entry.canonicalPath, backup, 'Rollback')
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
    throw new EditPlanError(
      'rollback_incomplete',
      `Edit plan ${shortContentHash(plan.planHash)} failed while writing "${failedPath}" (${causeMessage}), and rollback encountered errors: ${rollbackErrors.join('; ')}.`,
      { details: failureDetails }
    )
  }

  throw new EditPlanError(
    'apply_rolled_back',
    `Edit plan ${shortContentHash(plan.planHash)} failed while writing "${failedPath}" (${causeMessage}). All modified files were rolled back to their exact pre-apply state.`,
    { details: failureDetails }
  )
}

async function collectPostWriteSyntaxDiagnostics(
  entries: readonly PlannedFileEntry[],
  signal: AbortSignal
): Promise<CollectedSyntaxDiagnosticsResult> {
  const rawResults: Array<EditSyntaxDiagnostic | null> = Array.from(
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

  const diagnostics: EditSyntaxDiagnostic[] = []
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

type ApplyEditPlanInput = {
  readonly planHash: string
  readonly store: EditPlanStore
  readonly contentTracker?: FileContentTracker
  readonly signal?: AbortSignal
  readonly fileOperations?: Partial<EditPlanFileOperations>
}

/**
 * Atomically applies a previously planned `planHash` from `EditPlanStore`.
 *
 * Guarantees:
 * - Fail-closed store lookup (missing, expired, already consumed, or in-flight plans reject).
 * - Deadlock-free lock acquisition across all target files in sorted canonical-path order.
 * - Full TOCTOU revalidation (`target.revalidate()`) and live Content-Hash CAS drift verification
 *   for every file BEFORE any disk write occurs.
 * - Deterministic pre-write raw-byte backup with automatic byte-for-byte rollback and newly
 *   created file cleanup if any write fails.
 * - Single-use consumption, `FileContentTracker` update, and optional bounded post-write syntax diagnostics.
 */
async function applyEditPlan(input: ApplyEditPlanInput): Promise<ApplyEditPlanResult> {
  input.signal?.throwIfAborted()

  const parsedHash = ApplyEditPlanInputSchema.safeParse({ planHash: input.planHash })
  if (!parsedHash.success) {
    const issue = parsedHash.error.issues[0]?.message ?? 'Invalid planHash.'
    throw new EditPlanError('invalid_input', `Invalid applyEditPlan input. ${issue}`, {
      errorKind: 'validation'
    })
  }

  const normalizedHash = normalizePlanHash(parsedHash.data.planHash)
  const lookup = input.store.beginApply(normalizedHash)
  if (lookup.status === 'missing') {
    throw new EditPlanError(
      'plan_not_found',
      `Edit plan ${shortContentHash(normalizedHash)} was not found. Call planEdits first.`,
      { details: { planHash: normalizedHash } }
    )
  }
  if (lookup.status === 'expired') {
    throw new EditPlanError(
      'plan_expired',
      `Edit plan ${shortContentHash(normalizedHash)} has expired. Re-run planEdits to generate a fresh plan.`,
      { details: { planHash: normalizedHash, expiredAt: lookup.expiredAt } }
    )
  }
  if (lookup.status === 'consumed') {
    throw new EditPlanError(
      'plan_already_consumed',
      `Edit plan ${shortContentHash(normalizedHash)} has already been applied. Plans are single-use; call planEdits to prepare new changes.`,
      { details: { planHash: normalizedHash, consumedAt: lookup.consumedAt } }
    )
  }
  if (lookup.status === 'applying') {
    throw new EditPlanError(
      'plan_already_consumed',
      `Edit plan ${shortContentHash(normalizedHash)} is already being applied concurrently.`,
      { details: { planHash: normalizedHash } }
    )
  }

  const { plan } = lookup
  let committed = false

  const fileOps: EditPlanFileOperations = {
    readFile: input.fileOperations?.readFile ?? defaultEditPlanFileOperations.readFile,
    exists: input.fileOperations?.exists ?? defaultEditPlanFileOperations.exists,
    mkdir: input.fileOperations?.mkdir ?? defaultEditPlanFileOperations.mkdir,
    writeFile: input.fileOperations?.writeFile ?? defaultEditPlanFileOperations.writeFile,
    removeFile: input.fileOperations?.removeFile ?? defaultEditPlanFileOperations.removeFile
  }
  const usesDefaultWrite = input.fileOperations?.writeFile === undefined

  const sortedEntries = [...plan.entries].sort((left, right) =>
    compareStringsLexical(left.lockKey, right.lockKey)
  )

  try {
    return await withSortedFileMutationLocks(sortedEntries, async () => {
      input.signal?.throwIfAborted()

      if (input.store.isExpired(plan)) {
        throw new EditPlanError(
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
            throw new EditPlanError(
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
          throw new EditPlanError(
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
            throw new EditPlanError(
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
          throw new EditPlanError(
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
          throw new EditPlanError(
            'toctou_violation',
            `Edit plan ${shortContentHash(plan.planHash)} aborted before writing: could not verify "${entry.filePath}" (${detail}).`,
            { details: { path: entry.filePath, planHash: plan.planHash } }
          )
        }

        const liveHash = computeContentHash(liveText)
        if (liveHash !== entry.baseHash) {
          throw new EditPlanError(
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

      let canonicalCwd = plan.cwd
      try {
        canonicalCwd = await realpath(plan.cwd)
      } catch {
        // Fall back to resolved lexical workspace root when realpath is unavailable.
      }

      const touchedEntries: PlannedFileEntry[] = []
      const createdDirs = new Set<string>()

      // Phase 3: Atomic write loop (O_NOFOLLOW + dev/ino safety via defaultWriteOperations).
      let failedEntry: PlannedFileEntry | undefined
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
          causeMessage: writeError instanceof Error ? writeError.message : String(writeError)
        })
      }

      // Phase 4: Commit — consume single-use plan, update FileContentTracker, run optional syntax checks.
      input.store.markConsumed(normalizedHash)
      committed = true

      for (const entry of plan.entries) {
        input.contentTracker?.record(entry.canonicalPath, entry.finalContent)
      }

      const syntaxSignal = input.signal ?? new AbortController().signal
      const { diagnostics: syntaxDiagnostics, byPath: syntaxByPath } = usesDefaultWrite
        ? await collectPostWriteSyntaxDiagnostics(plan.entries, syntaxSignal)
        : { diagnostics: [], byPath: new Map<string, string>() }

      let totalAddedLines = 0
      let totalRemovedLines = 0
      const appliedFiles: AppliedFileResult[] = plan.entries.map((entry) => {
        totalAddedLines += entry.addedLines
        totalRemovedLines += entry.removedLines
        const syntaxError = syntaxByPath.get(entry.filePath)
        const baseResult: AppliedFileResult = {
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
        syntaxDiagnostics
      }
    })
  } finally {
    if (!committed) {
      input.store.cancelApply(normalizedHash)
    }
  }
}

export {
  type ApplyEditPlanInput,
  applyEditPlan,
  EditPlanStore,
  normalizePlanHash,
  type PlanEditsInput,
  type PlanEditsResult,
  planEdits
}
