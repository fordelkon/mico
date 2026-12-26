import type { JsonValue } from '@mico/ai-providers'
import {
  ItemRefSchema,
  type ProgramTaintLabel,
  StepRefSchema,
  TemplateValueSchema,
  type ToolProgramValue
} from '@mico/protocol/schemas'
import type * as z from 'zod'

const MAX_RESULT_BYTES = 16 * 1024
const SPILL_HANDLE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TEMPLATE_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const NUMERIC_LITERAL_PATTERN = /^-?\d+(?:\.\d+)?$/
const MAX_NESTED_VALUE_DEPTH = 12

type ToolProgramSpillResult = {
  readonly handle: string
}

type McpToolClassification = {
  readonly readOnly: boolean
  readonly idempotent: boolean
  readonly openWorld: boolean
}

type ProgramTaintSummary = {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
}

type ToolProgramOptions = {
  /**
   * Optional CAS spill hook invoked when final program output exceeds `MAX_RESULT_BYTES` (16 KiB).
   * Receives the complete untruncated output and returns a durable `ReadToolResult` handle.
   */
  readonly onSpillObservation?: (fullOutput: string) => ToolProgramSpillResult | undefined
  /**
   * Optional side-channel hook that drains collected hints (such as path-bound project memory
   * notes) suppressed from nested sub-step outputs so `{ from_step }` dataflows stay unpolluted
   * while deduplicated hints are still appended once to the outer `RunToolProgram` result.
   */
  readonly drainCollectedHints?: (parentToolCallId: string) => readonly string[]
  /**
   * Optional MCP tool classifier enforcing the read-only/idempotent gate and identifying
   * open-world vs closed-world MCP tools for step-level IFC taint tracking.
   */
  readonly classifyMcpTool?: (
    serverId: string,
    toolName: string
  ) => McpToolClassification | undefined
  /**
   * Optional initial taint snapshot inherited from outer `SessionTurnState` so an
   * already-tainted session immediately enforces the Lethal Trifecta block inside the program.
   */
  readonly getInitialTaint?: () => ProgramTaintSummary | undefined
  /**
   * Optional taint synchronization callback invoked once per program run so outer
   * `SessionTurnState` stays synchronized with in-program private reads and external ingestion.
   */
  readonly onTaintObserved?: (summary: ProgramTaintSummary) => void
}

type TaintFlags = {
  readonly hasPrivate: boolean
  readonly hasUntrusted: boolean
}

const CLEAN_TAINT: TaintFlags = { hasPrivate: false, hasUntrusted: false }

type StepStatus = 'succeeded' | 'skipped' | 'failed'

type StepState = {
  readonly status: StepStatus
  readonly output: string
  readonly rawBytes: number
  readonly taint: TaintFlags
  readonly taintLabel: ProgramTaintLabel
  readonly errorMessage?: string
}

type BoundedFinalOutput = {
  readonly output: string
  readonly spillHandle?: string
}

type StepRef = z.infer<typeof StepRefSchema>
type ItemRef = z.infer<typeof ItemRefSchema>
type TemplateValue = z.infer<typeof TemplateValueSchema>

type ProgramValueNode = ToolProgramValue | JsonValue

class ProgramPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProgramPolicyError'
  }
}

function isStringValue(value: ProgramValueNode | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isPlainObjectNode(
  value: ProgramValueNode | undefined
): value is { readonly [key: string]: ProgramValueNode } {
  return value !== undefined && value !== null && !Array.isArray(value) && value instanceof Object
}

function parseStepRef(value: ProgramValueNode): StepRef | null {
  if (!isPlainObjectNode(value) || !Object.hasOwn(value, 'from_step')) return null
  const parsed = StepRefSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function parseItemRef(value: ProgramValueNode): ItemRef | null {
  if (!isPlainObjectNode(value) || !Object.hasOwn(value, 'item')) return null
  const parsed = ItemRefSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function parseTemplateValue(value: ProgramValueNode): TemplateValue | null {
  if (!isPlainObjectNode(value) || !Object.hasOwn(value, 'template')) return null
  const parsed = TemplateValueSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export {
  type BoundedFinalOutput,
  CLEAN_TAINT,
  type ItemRef,
  isPlainObjectNode,
  isStringValue,
  MAX_NESTED_VALUE_DEPTH,
  MAX_RESULT_BYTES,
  type McpToolClassification,
  NUMERIC_LITERAL_PATTERN,
  ProgramPolicyError,
  type ProgramTaintSummary,
  type ProgramValueNode,
  parseItemRef,
  parseStepRef,
  parseTemplateValue,
  SPILL_HANDLE_PATTERN,
  type StepRef,
  type StepState,
  type StepStatus,
  type TaintFlags,
  TEMPLATE_PLACEHOLDER_PATTERN,
  type TemplateValue,
  type ToolProgramOptions,
  type ToolProgramSpillResult
}
