import {
  MAX_WRITE_BYTES,
  ToolExecutionFailureError,
  type ToolExecutionFailureOptions,
  type WorkspacePath
} from '@mico/coding-agent/primitives'
import * as z from 'zod'

const MAX_EDIT_PLAN_FILES = 16
const MAX_EDIT_PLAN_HUNKS_PER_FILE = 20
const MAX_EDIT_PLAN_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_EDIT_PLAN_PREVIEW_BYTES = 16 * 1024
const DEFAULT_MAX_STORED_EDIT_PLANS = 16
const DEFAULT_EDIT_PLAN_TTL_MS = 10 * 60 * 1000
const MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES = 4 * 1024
const SYNTAX_CHECK_CONCURRENCY = 4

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

type CodeModeEditPlanSyntaxChecker = (
  filePath: string,
  content: string,
  signal: AbortSignal
) => Promise<string | null>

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

export {
  type CodeModeAppliedFileResult,
  CodeModeApplyEditPlanInputSchema,
  type CodeModeApplyEditPlanResult,
  type CodeModeEditHunk,
  CodeModeEditHunkSchema,
  type CodeModeEditOp,
  CodeModeEditOpSchema,
  CodeModeEditPlanError,
  type CodeModeEditPlanErrorCode,
  type CodeModeEditPlanFileOperations,
  type CodeModeEditPlanFileSummary,
  type CodeModeEditPlanLookupResult,
  type CodeModeEditPlanOp,
  CodeModeEditPlanOpSchema,
  type CodeModeEditPlanStoreOptions,
  type CodeModeEditPlanSummary,
  type CodeModeEditPlanSyntaxChecker,
  type CodeModeEditSyntaxDiagnostic,
  CodeModePlanEditsInputSchema,
  type CodeModePlanEditsPayload,
  type CodeModePlannedEdit,
  type CodeModePlannedFileEntry,
  type CodeModePlannedFileOperation,
  type CodeModeWriteOp,
  CodeModeWriteOpSchema,
  DEFAULT_EDIT_PLAN_TTL_MS,
  DEFAULT_MAX_STORED_EDIT_PLANS,
  MAX_EDIT_PLAN_FILES,
  MAX_EDIT_PLAN_HUNKS_PER_FILE,
  MAX_EDIT_PLAN_PREVIEW_BYTES,
  MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES,
  MAX_EDIT_PLAN_TOTAL_BYTES,
  SYNTAX_CHECK_CONCURRENCY
}
