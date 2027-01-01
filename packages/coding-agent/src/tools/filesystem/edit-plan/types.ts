import {
  MAX_WRITE_BYTES,
  ToolExecutionFailureError,
  type ToolExecutionFailureOptions
} from '../../core/contract'
import {
  MAX_EDITS_PER_FILE as MAX_EDIT_PLAN_HUNKS_PER_FILE,
  SingleEditHunkSchema
} from '@mico/protocol/schemas'
import { ExpectedHashSchema, filePathSchema, writeContentSchema } from '../schemas'
import type { WorkspacePath } from '../../../workspace/fs/path-policy'
import * as z from 'zod'

const MAX_EDIT_PLAN_FILES = 16
const MAX_EDIT_PLAN_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_EDIT_PLAN_PREVIEW_BYTES = 16 * 1024
const DEFAULT_MAX_STORED_EDIT_PLANS = 16
const DEFAULT_EDIT_PLAN_TTL_MS = 10 * 60 * 1000
const MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES = 4 * 1024
const SYNTAX_CHECK_CONCURRENCY = 4

const PLAN_HASH_SCHEMA = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, 'planHash must be a 64-character hexadecimal SHA-256 digest.')

const FILE_PATH_SCHEMA = filePathSchema('file_path must not contain NUL bytes.')

const EditOpSchema = z.strictObject({
  kind: z.literal('edit'),
  file_path: FILE_PATH_SCHEMA,
  edits: z.array(SingleEditHunkSchema).min(1).max(MAX_EDIT_PLAN_HUNKS_PER_FILE),
  expected_hash: ExpectedHashSchema
})

const WriteOpSchema = z.strictObject({
  kind: z.literal('write'),
  file_path: FILE_PATH_SCHEMA,
  content: writeContentSchema(
    `Write content exceeds the ${MAX_WRITE_BYTES / 1024} KiB per-file write size limit.`
  ),
  expected_hash: ExpectedHashSchema
})

const EditPlanOpSchema = z.discriminatedUnion('kind', [EditOpSchema, WriteOpSchema])

const PlanEditsInputSchema = z.strictObject({
  operations: z.array(EditPlanOpSchema).min(1).max(MAX_EDIT_PLAN_FILES)
})

const ApplyEditPlanInputSchema = z.strictObject({
  planHash: PLAN_HASH_SCHEMA
})

type EditPlanOp = z.infer<typeof EditPlanOpSchema>
type PlanEditsPayload = z.infer<typeof PlanEditsInputSchema>

type PlannedFileOperation = 'edited' | 'created' | 'replaced'

type EditPlanErrorCode =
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

class EditPlanError extends ToolExecutionFailureError {
  readonly code: EditPlanErrorCode

  constructor(code: EditPlanErrorCode, message: string, options: ToolExecutionFailureOptions = {}) {
    super(message, options)
    this.name = 'EditPlanError'
    this.code = code
  }
}

type EditPlanFileSummary = {
  readonly filePath: string
  readonly operation: PlannedFileOperation
  readonly baseHash: string | null
  readonly nextHash: string
  readonly addedLines: number
  readonly removedLines: number
  readonly diff: string
}

type EditPlanSummary = {
  readonly planHash: string
  readonly fileCount: number
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly files: readonly EditPlanFileSummary[]
  readonly preview: string
  readonly previewTruncated: boolean
}

type PlannedFileEntry = {
  readonly filePath: string
  readonly canonicalPath: string
  readonly lockKey: string
  readonly target: WorkspacePath
  readonly operation: PlannedFileOperation
  readonly baseHash: string | null
  readonly finalHash: string
  readonly finalContent: string
  readonly finalBytes: number
  readonly addedLines: number
  readonly removedLines: number
  readonly diff: string
  readonly matchMode?: 'exact' | 'fuzzy'
  readonly replacements?: number
}

type PlannedEdit = {
  readonly planHash: string
  readonly cwd: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly allowProtectedPaths: boolean
  readonly entries: readonly PlannedFileEntry[]
  readonly summary: EditPlanSummary
}

type EditPlanLookupResult =
  | { readonly status: 'ready'; readonly plan: PlannedEdit }
  | { readonly status: 'missing' }
  | { readonly status: 'expired'; readonly expiredAt: number }
  | { readonly status: 'consumed'; readonly consumedAt: number }
  | { readonly status: 'applying' }

type EditPlanStoreOptions = {
  readonly maxPlans?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

type EditPlanFileOperations = {
  readonly readFile: (targetPath: string) => Promise<string>
  readonly exists: (targetPath: string) => Promise<boolean>
  readonly mkdir: (dirPath: string) => Promise<void>
  readonly writeFile: (targetPath: string, content: string) => Promise<void>
  readonly removeFile: (targetPath: string) => Promise<void>
}

type EditSyntaxDiagnostic = {
  readonly filePath: string
  readonly diagnostic: string
}

type AppliedFileResult = {
  readonly filePath: string
  readonly operation: PlannedFileOperation
  readonly baseHash: string | null
  readonly contentHash: string
  readonly nextHash: string
  readonly bytesWritten: number
  readonly addedLines: number
  readonly removedLines: number
  readonly syntaxError?: string
}

type ApplyEditPlanResult = {
  readonly applied: true
  readonly planHash: string
  readonly fileCount: number
  readonly files: readonly AppliedFileResult[]
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly syntaxDiagnostics: readonly EditSyntaxDiagnostic[]
  readonly backupUsedGitSnapshot: boolean
}

export {
  type AppliedFileResult,
  ApplyEditPlanInputSchema,
  type ApplyEditPlanResult,
  EditPlanError,
  type EditPlanErrorCode,
  type EditPlanFileOperations,
  type EditPlanFileSummary,
  type EditPlanLookupResult,
  type EditPlanOp,
  type EditPlanStoreOptions,
  type EditPlanSummary,
  type EditSyntaxDiagnostic,
  PlanEditsInputSchema,
  type PlanEditsPayload,
  type PlannedEdit,
  type PlannedFileEntry,
  type PlannedFileOperation,
  DEFAULT_EDIT_PLAN_TTL_MS,
  DEFAULT_MAX_STORED_EDIT_PLANS,
  MAX_EDIT_PLAN_FILES,
  MAX_EDIT_PLAN_HUNKS_PER_FILE,
  MAX_EDIT_PLAN_PREVIEW_BYTES,
  MAX_EDIT_PLAN_SYNTAX_DIAGNOSTICS_BYTES,
  MAX_EDIT_PLAN_TOTAL_BYTES,
  SYNTAX_CHECK_CONCURRENCY
}
