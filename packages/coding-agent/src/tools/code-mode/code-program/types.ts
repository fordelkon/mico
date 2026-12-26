import * as z from 'zod'

import {
  type CodeModeDeterministicConfig,
  type CodeModeExecutionLimits,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  type CodeModeReplayLog,
  type CodeModeSandboxExecutor,
  MAX_CODE_MODE_TIMEOUT_MS
} from '../../../governance/sandbox/code-mode'
import type { FileContentTracker } from '../../filesystem/file-content-tracker'
import type { ToolRegistry } from '../../registry'
import type { CodeModeEditPlanStore, CodeModeEditPlanSummary } from '../edit-plan'
import type { McpToolClassification, ProgramTaintSummary } from '../tool-program'

const MAX_CODE_PROGRAM_CHARS = 16_384
const MAX_CODE_PROGRAM_RESULT_BYTES = 16 * 1024
const CODE_PROGRAM_SPILL_HANDLE_PATTERN = /^[a-f0-9]{24}$/
const MAX_OBS_SEARCH_LIMIT = 20

const CodeProgramInputSchema = z.strictObject({
  code: z.string().min(1).max(MAX_CODE_PROGRAM_CHARS),
  timeoutMs: z.number().int().min(100).max(MAX_CODE_MODE_TIMEOUT_MS).optional()
})

type CodeProgramInput = z.infer<typeof CodeProgramInputSchema>

type CodeProgramSpillResult = {
  readonly handle: string
}

type CodeProgramApprovalReplayOptions = {
  /** Optional durable/in-memory `cm_log` replay log to populate or resume across epochs. */
  readonly replayLog?: CodeModeReplayLog
  /**
   * Optional pre-execution approval predicate identifying gated RPCs that must pause
   * and tear down the ephemeral QuickJS VM before requesting human approval.
   */
  readonly needsApproval?: CodeModeReplayBridge['needsApproval']
  /** Approval callback invoked after VM teardown while zero sandbox memory is held. */
  readonly requestStepApproval?: (
    step: CodeModePendingApprovalStep,
    signal: AbortSignal
  ) => Promise<boolean>
  /** Deterministic PRNG and virtual clock seed for replay epochs. */
  readonly deterministic?: CodeModeDeterministicConfig
  /** Maximum replay epochs permitted for a single invocation (default 8). */
  readonly maxEpochs?: number
}

type CodeProgramEditPlanOptions = {
  /** Enables opt-in transactional `ws.planEdits` and `ws.applyEditPlan` bridge methods. */
  readonly enabled?: boolean
  /** Optional session-scoped store holding planned edits between dry-run and apply. */
  readonly store?: CodeModeEditPlanStore
  /** Optional shared Content-Hash CAS tracker synchronized with Read/Edit/Write. */
  readonly contentTracker?: FileContentTracker
  /** Defaults to `false`: protected workspace paths are rejected fail-closed. */
  readonly allowProtectedPaths?: boolean
  /** Optional shadow-git backup in addition to deterministic in-memory byte rollback. */
  readonly useGitSnapshotBackup?: boolean
  /**
   * Explicit single-summary approval gate for `ws.applyEditPlan` when `approvalReplay`
   * does not already gate the step. Fail-closed if neither approval mechanism is supplied.
   */
  readonly requestApproval?: (
    summary: CodeModeEditPlanSummary,
    signal: AbortSignal
  ) => Promise<boolean>
}

type CodeProgramToolOptions = {
  /**
   * Factory returning a read-only ToolRegistry for the current invocation so every
   * sandbox RPC runs through `beforeToolCall`, `resolveWorkspacePath`,
   * `protectSensitiveReads`, `authorizeTool`, `McpAnnotationGate`, and Late Guillotine redaction.
   */
  readonly createReadRegistry: (parentToolCallId: string) => ToolRegistry
  /** Pluggable sandbox executor (defaults to embedded `QuickJsWasmCodeExecutor`). */
  readonly executor?: CodeModeSandboxExecutor
  /**
   * Optional MCP tool classifier enforcing the read-only/idempotent gate and
   * distinguishing open-world vs closed-world MCP tools for IFC taint tracking.
   */
  readonly classifyMcpTool?: (
    serverId: string,
    toolName: string
  ) => McpToolClassification | undefined
  /**
   * Optional initial taint snapshot inherited from outer `SessionTurnState` so an
   * already-tainted session immediately enforces the Lethal Trifecta block inside the sandbox.
   */
  readonly getInitialTaint?: () => ProgramTaintSummary | undefined
  /**
   * Optional taint synchronization hook invoked once per invocation so outer
   * `SessionTurnState` stays synchronized with observed private reads and external ingestion.
   */
  readonly onTaintObserved?: (summary: ProgramTaintSummary) => void
  /**
   * Optional CAS spill hook invoked when combined console + return output exceeds
   * `MAX_CODE_PROGRAM_RESULT_BYTES` (16 KiB). Returns a 24-hex `ReadToolResult` handle.
   */
  readonly onSpillObservation?: (fullOutput: string) => CodeProgramSpillResult | undefined
  /** Optional side-channel hint drainer matching `RunToolProgram`. */
  readonly drainCollectedHints?: (parentToolCallId: string) => readonly string[]
  /** Optional default resource limits passed to the sandbox executor. */
  readonly limits?: CodeModeExecutionLimits
  /**
   * Optional `cm_log` Pause-Teardown-Replay configuration enabling stateless approval pauses
   * and deterministic replay across fresh QuickJS-WASM epochs.
   */
  readonly approvalReplay?: CodeProgramApprovalReplayOptions
  /** Optional opt-in transactional cross-file edit plan bridge (`ws.planEdits` / `ws.applyEditPlan`). */
  readonly editPlan?: CodeProgramEditPlanOptions
}

type BoundedCodeProgramOutput = {
  readonly output: string
  readonly spillHandle?: string
}

export {
  type BoundedCodeProgramOutput,
  CODE_PROGRAM_SPILL_HANDLE_PATTERN,
  type CodeProgramApprovalReplayOptions,
  type CodeProgramEditPlanOptions,
  type CodeProgramInput,
  CodeProgramInputSchema,
  type CodeProgramSpillResult,
  type CodeProgramToolOptions,
  MAX_CODE_PROGRAM_CHARS,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  MAX_OBS_SEARCH_LIMIT
}
