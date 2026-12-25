import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rm, rmdir, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import {
  MAX_WRITE_BYTES,
  ToolExecutionFailureError,
  type ToolExecutionFailureOptions
} from './contract'
import {
  applyEditHunks,
  detectLineEnding,
  generateWindowedDiff,
  splitBom,
  type WindowedDiffResult
} from './filesystem/edit-diff'
import {
  computeContentHash,
  shortContentHash,
  verifyFileContent,
  type FileContentTracker
} from './filesystem/file-content-tracker'
import { normalizeMutationKey, withFileMutationQueue } from './filesystem/file-mutation-queue'
import { checkWrittenFileSyntax } from './filesystem/syntax-check'
import { defaultEditOperations, defaultWriteOperations } from './operations'
import { resolveWorkspacePath, type WorkspacePath } from './path-policy'
import { WorkspaceSnapshotStore, type WorkspaceSnapshotRecord } from '../workspace/snapshot'

const MAX_EDIT_PLAN_FILES = 16
const MAX_EDIT_PLAN_HUNKS_PER_FILE = 20
const MAX_EDIT_PLAN_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_EDIT_PLAN_PREVIEW_BYTES = 16 * 1024
const DEFAULT_MAX_STORED_EDIT_PLANS = 16
const DEFAULT_EDIT_PLAN_TTL_MS = 10 * 60 * 1000
const MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES = 4 * 1024
const SYNTAX_CHECK_CONCURRENCY = 4

const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0
const O_NONBLOCK_FLAG = constants.O_NONBLOCK ?? 0

const EXPECTED_HASH_SCHEMA = z
  .string()
  .regex(
    /^[a-fA-F0-9]{16,64}$/,
    'expected_hash must be a 16-64 character hexadecimal SHA-256 prefix or digest.'
  )
  .optional()
  .describe(
    'Optional 16-64 hex SHA-256 prefix or full digest of the expected file contents for optimistic compare-and-swap.'
  )

const PLAN_HASH_SCHEMA = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, 'planHash must be a 64-character hexadecimal SHA-256 digest.')

const FILE_PATH_SCHEMA = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes('\0'), 'file_path must not contain NUL bytes.')

const CodeModeEditHunkSchema = z.strictObject({
  old_string: z
    .string()
    .min(1)
    .describe(
      'Exact text to replace, including whitespace. Must match uniquely unless replace_all is true.'
    ),
  new_string: z
    .string()
    .describe(
      'Replacement text, different from old_string. Use an empty string to delete the matched text.'
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence of old_string. Defaults to false.')
})

const CodeModeEditOpSchema = z.strictObject({
  kind: z.literal('edit'),
  file_path: FILE_PATH_SCHEMA,
  edits: z.array(CodeModeEditHunkSchema).min(1).max(MAX_EDIT_PLAN_HUNKS_PER_FILE),
  expected_hash: EXPECTED_HASH_SCHEMA
})

const CodeModeWriteOpSchema = z.strictObject({
  kind: z.literal('write'),
  file_path: FILE_PATH_SCHEMA,
  content: z
    .string()
    .refine(
      (value) => Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
      `Write content exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file write size limit.`
    ),
  expected_hash: EXPECTED_HASH_SCHEMA
})

const CodeModeEditPlanOpSchema = z.discriminatedUnion('kind', [
  CodeModeEditOpSchema,
  CodeModeWriteOpSchema
])

const CodeModePlanEditsInputSchema = z.strictObject({
  operations: z.array(CodeModeEditPlanOpSchema).min(1).max(MAX_EDIT_PLAN_FILES)
})

const CodeModeApplyEditPlanInputSchema = z.strictObject({
  planHash: PLAN_HASH_SCHEMA
})

type CodeModeEditHunk = z.infer<typeof CodeModeEditHunkSchema>
type CodeModeEditOp = z.infer<typeof CodeModeEditOpSchema>
type CodeModeWriteOp = z.infer<typeof CodeModeWriteOpSchema>
type CodeModeEditPlanOp = z.infer<typeof CodeModeEditPlanOpSchema>
type CodeModePlanEditsPayload = z.infer<typeof CodeModePlanEditsInputSchema>

type CodeModePlannedFileOperation = 'edited' | 'created' | 'replaced'

type CodeModeEditPlanErrorCode =
  | 'invalid_input'
  | 'duplicate_target'
  | 'protected_path'
  | 'workspace_escape'
  | 'size_limit_exceeded'
  | 'cas_conflict'
  | 'edit_failed'
  | 'plan_not_found'
  | 'plan_expired'
  | 'plan_already_consumed'
  | 'toctou_violation'
  | 'apply_rolled_back'
  | 'rollback_incomplete'

class CodeModeEditPlanError extends ToolExecutionFailureError {
  readonly code: CodeModeEditPlanErrorCode

  constructor(
    code: CodeModeEditPlanErrorCode,
    message: string,
    options: ToolExecutionFailureOptions = {}
  ) {
    super(message, options)
    this.name = 'CodeModeEditPlanError'
    this.code = code
  }
}

type CodeModeEditPlanFileSummary = {
  readonly filePath: string
  readonly operation: CodeModePlannedFileOperation
  readonly baseHash: string | null
  readonly nextHash: string
  readonly addedLines: number
  readonly removedLines: number
  readonly diff: string
}

type CodeModeEditPlanSummary = {
  readonly planHash: string
  readonly fileCount: number
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly files: readonly CodeModeEditPlanFileSummary[]
  readonly preview: string
  readonly previewTruncated: boolean
}

type CodeModePlannedFileEntry = {
  readonly filePath: string
  readonly canonicalPath: string
  readonly lockKey: string
  readonly target: WorkspacePath
  readonly operation: CodeModePlannedFileOperation
  readonly baseHash: string | null
  readonly finalHash: string
  readonly finalContent: string
  readonly finalBytes: number
  readonly addedLines: number
  readonly removedLines: number
  readonly diff: string
  readonly isProtected: boolean
  readonly matchMode?: 'exact' | 'fuzzy'
  readonly replacements?: number
}

type CodeModePlannedEdit = {
  readonly planHash: string
  readonly cwd: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly allowProtectedPaths: boolean
  readonly entries: readonly CodeModePlannedFileEntry[]
  readonly summary: CodeModeEditPlanSummary
}

type CodeModeEditPlanLookupResult =
  | { readonly status: 'ready'; readonly plan: CodeModePlannedEdit }
  | { readonly status: 'missing' }
  | { readonly status: 'expired'; readonly expiredAt: number }
  | { readonly status: 'consumed'; readonly consumedAt: number }
  | { readonly status: 'applying' }

type CodeModeEditPlanStoreOptions = {
  readonly maxPlans?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

type CodeModeEditPlanFileOperations = {
  readonly readFile: (targetPath: string) => Promise<string>
  readonly exists: (targetPath: string) => Promise<boolean>
  readonly mkdir: (dirPath: string) => Promise<void>
  readonly writeFile: (targetPath: string, content: string) => Promise<void>
  readonly removeFile: (targetPath: string) => Promise<void>
}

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

type CodeModeEditSyntaxDiagnostic = {
  readonly filePath: string
  readonly diagnostic: string
}

type CodeModeAppliedFileResult = {
  readonly filePath: string
  readonly operation: CodeModePlannedFileOperation
  readonly baseHash: string | null
  readonly contentHash: string
  readonly nextHash: string
  readonly bytesWritten: number
  readonly addedLines: number
  readonly removedLines: number
  readonly syntaxError?: string
}

type CodeModeApplyEditPlanResult = {
  readonly applied: true
  readonly planHash: string
  readonly fileCount: number
  readonly files: readonly CodeModeAppliedFileResult[]
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly syntaxDiagnostics: readonly CodeModeEditSyntaxDiagnostic[]
  readonly backupUsedGitSnapshot: boolean
}

const defaultCodeModeEditPlanFileOperations: CodeModeEditPlanFileOperations = {
  readFile: (targetPath) => defaultEditOperations.readFile(targetPath),
  exists: (targetPath) => defaultWriteOperations.exists(targetPath),
  mkdir: (dirPath) => defaultWriteOperations.mkdir(dirPath),
  writeFile: (targetPath, content) => defaultWriteOperations.writeFile(targetPath, content),
  removeFile: (targetPath) => rm(targetPath, { force: true })
}

function compareStringsLexical(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

type TruncatedUtf8Result = {
  readonly text: string
  readonly truncated: boolean
}

type PlanPreviewResult = {
  readonly preview: string
  readonly previewTruncated: boolean
}

type CollectedSyntaxDiagnosticsResult = {
  readonly diagnostics: readonly CodeModeEditSyntaxDiagnostic[]
  readonly byPath: ReadonlyMap<string, string>
}

function truncateUtf8(text: string, maxBytes: number, marker: string): TruncatedUtf8Result {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, maxBytes - markerBytes)
  return {
    text: sliceUtf8Prefix(text, budget) + marker,
    truncated: true
  }
}

function isUnsupportedNoFollowError(error: Error): boolean {
  return 'code' in error && (error.code === 'EINVAL' || error.code === 'ENOSYS')
}

function isMissingPathError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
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

async function readRegularFileBufferNoFollow(targetPath: string): Promise<Buffer> {
  const handle = await openNoFollow(targetPath, constants.O_RDONLY | O_NONBLOCK_FLAG)
  try {
    const handleStat = await handle.stat({ bigint: true })
    if (!handleStat.isFile()) {
      throw new Error('Target must be a regular file.')
    }
    const pathStat = await lstat(targetPath, { bigint: true })
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw new Error('The file target changed while opening for verification.')
    }
    return await handle.readFile()
  } finally {
    await handle.close()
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

function computeDeterministicPlanHash(entries: readonly CodeModePlannedFileEntry[]): string {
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
  files: readonly CodeModeEditPlanFileSummary[],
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

function normalizePlanHash(planHash: string): string {
  return planHash.trim().toLowerCase()
}

/**
 * Bounded session-scoped in-memory store for PTC edit plans.
 * Enforces LRU eviction, TTL expiration, concurrent-apply reservation, and strict single-use
 * consumption so each approved `planHash` can commit at most once.
 */
class CodeModeEditPlanStore {
  readonly #plans = new Map<string, CodeModePlannedEdit>()
  readonly #consumed = new Map<string, number>()
  readonly #inFlight = new Set<string>()
  readonly #maxPlans: number
  readonly #maxConsumedHistory: number
  readonly #ttlMs: number
  readonly #now: () => number

  constructor(options: CodeModeEditPlanStoreOptions = {}) {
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

  isExpired(plan: CodeModePlannedEdit): boolean {
    return this.#now() >= plan.expiresAt
  }

  save(plan: CodeModePlannedEdit): void {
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

  inspect(planHash: string): CodeModeEditPlanLookupResult {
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

  get(planHash: string): CodeModePlannedEdit | undefined {
    const lookup = this.inspect(planHash)
    return lookup.status === 'ready' ? lookup.plan : undefined
  }

  beginApply(planHash: string): CodeModeEditPlanLookupResult {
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

function classifyResolveError(filePath: string, error: Error): CodeModeEditPlanError {
  const message = error.message
  if (
    message.includes('inside the session workspace') ||
    message.includes('Too many symbolic links') ||
    message.includes('Too many parent directory traversals')
  ) {
    return new CodeModeEditPlanError(
      'workspace_escape',
      `Edit plan rejected unsafe path "${filePath}": ${message}`,
      { details: { path: filePath } }
    )
  }
  if (isMissingPathError(error)) {
    return new CodeModeEditPlanError(
      'edit_failed',
      `Edit plan failed for "${filePath}": file does not exist. Use kind="write" to create a new file.`,
      { details: { path: filePath } }
    )
  }
  return new CodeModeEditPlanError(
    'edit_failed',
    `Edit plan failed to resolve "${filePath}": ${message}`,
    { details: { path: filePath } }
  )
}

function formatPlanCasConflict(
  filePath: string,
  operationKind: 'edit' | 'write',
  reason: 'expected_hash_mismatch' | 'stale_since_read',
  expectedHash: string,
  actualHash: string
): CodeModeEditPlanError {
  const expectedPrefix = shortContentHash(expectedHash)
  const currentPrefix = shortContentHash(actualHash)
  const label = operationKind === 'edit' ? 'Edit' : 'Write'
  const detail =
    reason === 'expected_hash_mismatch'
      ? `expected_hash (${expectedPrefix}) does not match current file hash (${currentPrefix})`
      : `file changed on disk since it was last read or written (expected ${expectedPrefix}, current hash ${currentPrefix})`
  return new CodeModeEditPlanError(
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
      let original: string
      try {
        original = await readFile(target.canonical)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new CodeModeEditPlanError(
          'edit_failed',
          `Edit plan could not read "${op.file_path}": ${message}`,
          { details: { path: op.file_path } }
        )
      }

      if (Buffer.byteLength(original, 'utf8') > MAX_WRITE_BYTES) {
        throw new CodeModeEditPlanError(
          'size_limit_exceeded',
          `File "${op.file_path}" exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file edit size limit.`,
          { details: { path: op.file_path, limitBytes: MAX_WRITE_BYTES } }
        )
      }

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
        const message = error instanceof Error ? error.message : String(error)
        throw new CodeModeEditPlanError(
          'edit_failed',
          `Edit plan failed for ${op.file_path}: ${message}`,
          { details: { path: op.file_path } }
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
        let original: string
        try {
          original = await readFile(target.canonical)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new CodeModeEditPlanError(
            'edit_failed',
            `Write plan could not read existing file "${op.file_path}": ${message}`,
            { details: { path: op.file_path } }
          )
        }

        if (Buffer.byteLength(original, 'utf8') > MAX_WRITE_BYTES) {
          throw new CodeModeEditPlanError(
            'size_limit_exceeded',
            `Existing file "${op.file_path}" exceeds the ${MAX_WRITE_BYTES / 1024} KiB inspection limit.`,
            { details: { path: op.file_path, limitBytes: MAX_WRITE_BYTES } }
          )
        }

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
  expectedBaseHash: string | null,
  usesDefaultRead: boolean,
  readFile: (targetPath: string) => Promise<string>
): Promise<boolean> {
  try {
    if (usesDefaultRead) {
      const current = await readRegularFileBufferNoFollow(canonicalPath)
      return current.equals(backup)
    }
    const currentText = await readFile(canonicalPath)
    if (expectedBaseHash !== null) {
      return computeContentHash(currentText) === expectedBaseHash
    }
    return Buffer.from(currentText, 'utf8').equals(backup)
  } catch {
    return false
  }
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
  const usesDefaultRead = input.fileOperations?.readFile === undefined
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

        let liveBuffer: Buffer
        let liveText: string
        try {
          if (usesDefaultRead) {
            liveBuffer = await readRegularFileBufferNoFollow(entry.canonicalPath)
            liveText = liveBuffer.toString('utf8')
          } else {
            liveText = await fileOps.readFile(entry.canonicalPath)
            liveBuffer = Buffer.from(liveText, 'utf8')
          }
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

        preWriteBackups.set(entry.canonicalPath, liveBuffer)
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
          // Phase 4b: Deterministic byte-for-byte rollback of every touched file.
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
                  (await isFileAlreadyMatchingBackup(
                    entry.canonicalPath,
                    backup,
                    entry.baseHash,
                    usesDefaultRead,
                    fileOps.readFile
                  ))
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
              const detail =
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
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

          if (
            rollbackErrors.length > 0 &&
            snapshotStore !== undefined &&
            snapshotRecord !== undefined
          ) {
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

          const causeMessage = writeError instanceof Error ? writeError.message : String(writeError)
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

export {
  CodeModeApplyEditPlanInputSchema,
  CodeModeEditHunkSchema,
  CodeModeEditOpSchema,
  CodeModeEditPlanError,
  CodeModeEditPlanOpSchema,
  CodeModeEditPlanStore,
  CodeModePlanEditsInputSchema,
  CodeModeWriteOpSchema,
  DEFAULT_EDIT_PLAN_TTL_MS,
  DEFAULT_MAX_STORED_EDIT_PLANS,
  MAX_EDIT_PLAN_FILES,
  MAX_EDIT_PLAN_HUNKS_PER_FILE,
  MAX_EDIT_PLAN_PREVIEW_BYTES,
  MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES,
  MAX_EDIT_PLAN_TOTAL_BYTES,
  applyCodeModeEditPlan,
  planCodeModeEdits,
  type ApplyCodeModeEditPlanInput,
  type CodeModeAppliedFileResult,
  type CodeModeApplyEditPlanResult,
  type CodeModeEditHunk,
  type CodeModeEditOp,
  type CodeModeEditPlanErrorCode,
  type CodeModeEditPlanFileOperations,
  type CodeModeEditPlanFileSummary,
  type CodeModeEditPlanLookupResult,
  type CodeModeEditPlanOp,
  type CodeModeEditPlanStoreOptions,
  type CodeModeEditPlanSummary,
  type CodeModeEditSyntaxDiagnostic,
  type CodeModePlanEditsPayload,
  type CodeModePlannedEdit,
  type CodeModePlannedFileEntry,
  type CodeModePlannedFileOperation,
  type CodeModeWriteOp,
  type PlanCodeModeEditsInput,
  type PlanCodeModeEditsResult
}
