import {
  type AgentTool,
  defineAgentTool,
  emitToolOutputDelta,
  type FileContentTracker
} from '@mico/coding-agent/primitives'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import {
  applyCodeModeEditPlan,
  CodeModeApplyEditPlanInputSchema,
  type CodeModeEditPlanFileOperations,
  CodeModeEditPlanStore,
  type CodeModeEditPlanSyntaxChecker,
  CodeModePlanEditsInputSchema,
  type CodeModePlanEditsPayload,
  planCodeModeEdits
} from './edit-plan'

type ApplyEditPlanInput = z.infer<typeof CodeModeApplyEditPlanInputSchema>

const PlanEditsOutputSchema = z.object({
  planHash: z.string(),
  fileCount: z.number().int(),
  totalAddedLines: z.number().int(),
  totalRemovedLines: z.number().int(),
  preview: z.string(),
  previewTruncated: z.boolean(),
  files: z.array(
    z.object({
      filePath: z.string(),
      operation: z.enum(['edited', 'created', 'replaced']),
      baseHash: z.string().nullable(),
      nextHash: z.string(),
      addedLines: z.number().int(),
      removedLines: z.number().int(),
      diff: z.string()
    })
  )
})
type PlanEditsOutput = z.infer<typeof PlanEditsOutputSchema>

const ApplyEditPlanOutputSchema = z.object({
  applied: z.literal(true),
  planHash: z.string(),
  fileCount: z.number().int(),
  totalAddedLines: z.number().int(),
  totalRemovedLines: z.number().int(),
  backupUsedGitSnapshot: z.boolean(),
  files: z.array(
    z.object({
      filePath: z.string(),
      operation: z.enum(['edited', 'created', 'replaced']),
      baseHash: z.string().nullable(),
      contentHash: z.string(),
      nextHash: z.string(),
      bytesWritten: z.number().int(),
      addedLines: z.number().int(),
      removedLines: z.number().int(),
      syntaxError: z.string().optional()
    })
  ),
  syntaxDiagnostics: z.array(
    z.object({
      filePath: z.string(),
      diagnostic: z.string()
    })
  )
})
type ApplyEditPlanOutput = z.infer<typeof ApplyEditPlanOutputSchema>

type EditPlanToolsOptions = {
  readonly store?: CodeModeEditPlanStore
  readonly contentTracker?: FileContentTracker
  /** Defaults to `false`: protected paths fail closed unless explicitly allowed by host policy. */
  readonly allowProtectedPaths?: boolean
  readonly useGitSnapshotBackup?: boolean
  readonly gitExecutable?: string
  readonly fileOperations?: Partial<CodeModeEditPlanFileOperations>
  /** Optional host-injected post-write syntax checker. Defaults to `undefined` (no syntax check). */
  readonly checkSyntax?: CodeModeEditPlanSyntaxChecker
}

type EditPlanTools = [
  AgentTool<CodeModePlanEditsPayload, PlanEditsOutput>,
  AgentTool<ApplyEditPlanInput, ApplyEditPlanOutput>
]

/**
 * Exposes transactional multi-file `PlanEdits` (read-only dry-run) and `ApplyEditPlan`
 * (`file-write` atomic commit with CAS + TOCTOU + rollback) as standard `AgentTool`s so
 * both direct model calls and Code Mode nested calls pass through the host's tool policy
 * and lifecycle hooks with zero bypass.
 */
function createEditPlanTools(options: EditPlanToolsOptions = {}): EditPlanTools {
  const store = options.store ?? new CodeModeEditPlanStore()

  const planEditsTool = defineAgentTool({
    name: 'PlanEdits',
    description:
      'Dry-run and validate a transactional multi-file edit/write plan without touching disk. Returns a deterministic SHA-256 planHash and unified diff preview that can be committed atomically with ApplyEditPlan.',
    promptSnippet:
      'Dry-run multi-file workspace edits to obtain a content-hashed planHash and diff preview without modifying disk.',
    inputSchema: CodeModePlanEditsInputSchema,
    outputSchema: PlanEditsOutputSchema,
    codeMode: { namespace: 'tools', method: 'planEdits' },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, context) {
      context.signal.throwIfAborted()
      const planned = await planCodeModeEdits({
        cwd: context.cwd,
        operations: input.operations,
        store,
        contentTracker: options.contentTracker,
        allowProtectedPaths: options.allowProtectedPaths,
        signal: context.signal,
        fileOperations: options.fileOperations
      })
      emitToolOutputDelta(context, { stream: 'preview', delta: planned.summary.preview })
      const structured: PlanEditsOutput = {
        planHash: planned.summary.planHash,
        fileCount: planned.summary.fileCount,
        totalAddedLines: planned.summary.totalAddedLines,
        totalRemovedLines: planned.summary.totalRemovedLines,
        preview: planned.summary.preview,
        previewTruncated: planned.summary.previewTruncated,
        files: planned.summary.files.map((file) => ({
          filePath: file.filePath,
          operation: file.operation,
          baseHash: file.baseHash,
          nextHash: file.nextHash,
          addedLines: file.addedLines,
          removedLines: file.removedLines,
          diff: file.diff
        }))
      }
      return {
        output: JSON.stringify(structured),
        details: structured,
        structuredContent: structured
      }
    }
  })

  const applyEditPlanTool = defineAgentTool({
    name: 'ApplyEditPlan',
    description:
      'Atomically commit a single-use multi-file edit plan created by PlanEdits using its 64-hex planHash. Revalidates TOCTOU and Content-Hash CAS preconditions for every target before writing, and rolls back byte-for-byte if any write fails.',
    promptSnippet:
      'Atomically apply a validated multi-file PlanEdits planHash with full CAS/TOCTOU checks and rollback.',
    inputSchema: CodeModeApplyEditPlanInputSchema,
    outputSchema: ApplyEditPlanOutputSchema,
    codeMode: { namespace: 'tools', method: 'applyEditPlan' },
    isConcurrencySafe: () => false,
    operation(input) {
      const plan = store.get(input.planHash)
      if (!plan || plan.entries.length === 0) {
        return { kind: 'file-write', path: '.', allowMissing: false }
      }
      // Prioritize any protected path so policy never auto-approves a protected write.
      const representative = plan.entries.find((entry) => entry.isProtected) ?? plan.entries[0]
      return {
        kind: 'file-write',
        path: representative.filePath,
        allowMissing: plan.entries.some((entry) => entry.operation === 'created')
      }
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const applied = await applyCodeModeEditPlan({
        planHash: input.planHash,
        store,
        contentTracker: options.contentTracker,
        signal: context.signal,
        useGitSnapshotBackup: options.useGitSnapshotBackup,
        gitExecutable: options.gitExecutable,
        fileOperations: options.fileOperations,
        checkSyntax: options.checkSyntax
      })
      const files: JsonObject[] = applied.files.map((file) => {
        const serialized: JsonObject = {
          filePath: file.filePath,
          operation: file.operation,
          baseHash: file.baseHash,
          contentHash: file.contentHash,
          nextHash: file.nextHash,
          bytesWritten: file.bytesWritten,
          addedLines: file.addedLines,
          removedLines: file.removedLines
        }
        if (file.syntaxError !== undefined) {
          serialized.syntaxError = file.syntaxError
        }
        return serialized
      })
      const structured: JsonObject = {
        applied: applied.applied,
        planHash: applied.planHash,
        fileCount: applied.fileCount,
        totalAddedLines: applied.totalAddedLines,
        totalRemovedLines: applied.totalRemovedLines,
        backupUsedGitSnapshot: applied.backupUsedGitSnapshot,
        files,
        syntaxDiagnostics: applied.syntaxDiagnostics.map((diag) => ({
          filePath: diag.filePath,
          diagnostic: diag.diagnostic
        }))
      }
      return {
        output: JSON.stringify(structured),
        details: structured,
        structuredContent: structured
      }
    }
  })

  return [planEditsTool, applyEditPlanTool]
}

export {
  type ApplyEditPlanInput,
  type ApplyEditPlanOutput,
  ApplyEditPlanOutputSchema,
  createEditPlanTools,
  type EditPlanTools,
  type EditPlanToolsOptions,
  type PlanEditsOutput,
  PlanEditsOutputSchema
}
