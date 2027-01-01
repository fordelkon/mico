import { resolve } from 'node:path'
import {
  type AgentTool,
  defineAgentTool,
  emitToolOutputDelta,
  ToolValidationError
} from '../../core/contract'
import type { FileContentTracker } from '../file-content-tracker'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { applyEditPlan } from './applier'
import { planEdits } from './planner'
import { EditPlanStore } from './store'
import {
  ApplyEditPlanInputSchema,
  type EditPlanFileOperations,
  PlanEditsInputSchema,
  type PlanEditsPayload
} from './types'

type ApplyEditPlanInput = z.infer<typeof ApplyEditPlanInputSchema>

const planCounts = {
  planHash: z.string(),
  fileCount: z.number().int(),
  totalAddedLines: z.number().int(),
  totalRemovedLines: z.number().int()
}

const fileIdentity = {
  filePath: z.string(),
  operation: z.enum(['edited', 'created', 'replaced']),
  baseHash: z.string().nullable()
}

const PlanEditsOutputSchema = z.object({
  ...planCounts,
  preview: z.string(),
  previewTruncated: z.boolean(),
  files: z.array(
    z.object({
      ...fileIdentity,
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
  ...planCounts,
  backupUsedGitSnapshot: z.boolean(),
  files: z.array(
    z.object({
      ...fileIdentity,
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

function planResult(structuredContent: JsonObject) {
  return {
    output: JSON.stringify(structuredContent),
    details: structuredContent,
    structuredContent
  }
}

type EditPlanToolsOptions = {
  readonly store?: EditPlanStore
  readonly contentTracker?: FileContentTracker
  /** Defaults to `false`: protected paths fail closed unless explicitly allowed by host policy. */
  readonly allowProtectedPaths?: boolean
  readonly useGitSnapshotBackup?: boolean
  readonly gitExecutable?: string
  readonly fileOperations?: Partial<EditPlanFileOperations>
}

type EditPlanTools = [
  AgentTool<PlanEditsPayload, PlanEditsOutput>,
  AgentTool<ApplyEditPlanInput, ApplyEditPlanOutput>
]

/**
 * Direct calls and Code Mode share the same plan store and permission checks.
 */
function createEditPlanTools(options: EditPlanToolsOptions = {}): EditPlanTools {
  const store = options.store ?? new EditPlanStore()

  const planEditsTool = defineAgentTool({
    name: 'PlanEdits',
    description:
      'Preview and validate edits across files without writing them. Returns a deterministic planHash and unified diff for ApplyEditPlan.',
    promptSnippet:
      'Dry-run multi-file workspace edits to obtain a content-hashed planHash and diff preview without modifying disk.',
    inputSchema: PlanEditsInputSchema,
    outputSchema: PlanEditsOutputSchema,
    codeMode: { namespace: 'tools', method: 'planEdits' },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, context) {
      context.signal.throwIfAborted()
      const planned = await planEdits({
        cwd: context.cwd,
        operations: input.operations,
        store,
        contentTracker: options.contentTracker,
        allowProtectedPaths: options.allowProtectedPaths,
        signal: context.signal,
        fileOperations: options.fileOperations
      })
      emitToolOutputDelta(context, { stream: 'preview', delta: planned.summary.preview })
      return planResult(PlanEditsOutputSchema.parse(planned.summary))
    }
  })

  const applyEditPlanTool = defineAgentTool({
    name: 'ApplyEditPlan',
    description:
      'Apply a single-use plan from PlanEdits using its 64-hex planHash. Checks all target paths and content before writing. Attempts to restore touched files if a write fails.',
    promptSnippet:
      'Apply a validated multi-file plan with conflict checks and rollback on write failure.',
    inputSchema: ApplyEditPlanInputSchema,
    outputSchema: ApplyEditPlanOutputSchema,
    codeMode: { namespace: 'tools', method: 'applyEditPlan' },
    isConcurrencySafe: () => false,
    async validateInput({ planHash }, { cwd }) {
      const plan = store.get(planHash)
      return plan && plan.cwd !== resolve(cwd)
        ? { message: 'The workspace changed. Run PlanEdits again in this workspace.' }
        : null
    },
    operation({ planHash }) {
      const plan = store.get(planHash)
      if (!plan?.entries.length) {
        throw new ToolValidationError('Edit plan unavailable. Run PlanEdits again.')
      }
      const [first, ...additionalTargets] = plan.entries.map((entry) => ({
        path: entry.filePath,
        allowMissing: entry.operation === 'created'
      }))
      return additionalTargets.length
        ? { kind: 'file-write', ...first, additionalTargets }
        : { kind: 'file-write', ...first }
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const applied = await applyEditPlan({
        planHash: input.planHash,
        store,
        contentTracker: options.contentTracker,
        signal: context.signal,
        useGitSnapshotBackup: options.useGitSnapshotBackup,
        gitExecutable: options.gitExecutable,
        fileOperations: options.fileOperations
      })
      return planResult(ApplyEditPlanOutputSchema.parse(applied))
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
