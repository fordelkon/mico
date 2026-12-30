import type { ToolExecutionTrace } from '@mico/agent-core'
import type { JsonValue } from '@mico/ai-providers'
import { SUBAGENT_SPILL_BYTES } from '@mico/protocol'
import {
  type ChatToolTraceInput,
  ChatToolTraceInputSchema,
  type ChatToolTracePart,
  getToolTracePresentation,
  getWriteOperation,
  MAX_CODE_PROGRAM_CHARS,
  McpCallInputSchema,
  parseResearchResults,
  type StoredToolTrace,
  StoredToolTraceSchema,
  TOOL_TRACE_PRESENTATION_MAX_BYTES,
  ToolErrorKindSchema,
  ToolTraceSourceInputSchema,
  toolLabel
} from '@mico/protocol/schemas'
import * as z from 'zod'

type TruncatedToolPresentationText = { isTruncated: boolean; text: string }

const WriteOperationDetailsSchema = z.object({
  operation: z.enum(['created', 'replaced'])
})
const WriteCreatedDetailsSchema = z.object({
  created: z.boolean()
})
const ReadDetailsSchema = z.object({
  linesReturned: z.number().int().nonnegative()
})
const EditDetailsSchema = z.object({
  replacements: z.number().int().positive()
})
const SpawnRunSummarySchema = z.object({
  runId: z.string().optional(),
  workerId: z.string().optional(),
  role: z.string(),
  state: z.string(),
  status: z.enum(['settled', 'running_in_background']).optional(),
  promotedToBackground: z.boolean().optional()
})
const SpawnAgentDetailsSchema = z.object({
  runs: z.array(SpawnRunSummarySchema).min(1),
  launchErrors: z.array(z.unknown()).optional()
})
const SendAgentDetailsSchema = z.object({
  role: z.string(),
  delivery: z.enum(['steered', 'resumed']),
  state: z.string()
})
const WaitAgentsDetailsSchema = z.object({
  completed: z.array(z.unknown()),
  pending: z.array(z.unknown()),
  timedOut: z.boolean()
})
const StopAgentDetailsSchema = z.object({
  workerId: z.string().optional(),
  mode: z.enum(['wrap_up', 'abort']),
  state: z.string(),
  worktreeDiscarded: z.boolean().optional()
})
const RunCodeInputCodeSchema = z.object({
  code: z.string().min(1)
})
const RunCodeDetailsSummarySchema = z.object({
  rpcCalls: z.number().int().nonnegative().optional(),
  replayedRpcCalls: z.number().int().nonnegative().optional(),
  estimatedTokensSaved: z.number().int().nonnegative().optional()
})

function parseTraceDetails<T>(
  schema: z.ZodType<T>,
  details: ToolExecutionTrace['details'],
  output: string
): T | undefined {
  if (details !== undefined) {
    const fromDetails = schema.safeParse(details)
    if (fromDetails.success) return fromDetails.data
  }
  try {
    const fromOutput = schema.safeParse(JSON.parse(output))
    return fromOutput.success ? fromOutput.data : undefined
  } catch {
    return undefined
  }
}

function summarizeSpawnAgent(
  details: ToolExecutionTrace['details'],
  output: string
): string | null {
  const data = parseTraceDetails(SpawnAgentDetailsSchema, details, output)
  if (!data) return null
  const { runs } = data
  if (data.launchErrors?.length) {
    const failed = data.launchErrors.length
    return `Started ${runs.length} of ${runs.length + failed} agents · ${failed} failed to start.`
  }
  if (runs.length === 1) {
    const run = runs[0]
    if (run.status === 'running_in_background') {
      return run.promotedToBackground
        ? `Promoted ${run.role} agent to background.`
        : `Spawned ${run.role} agent in background.`
    }
    return `Spawned ${run.role} agent · ${run.state}.`
  }
  const backgroundCount = runs.filter((run) => run.status === 'running_in_background').length
  if (backgroundCount === runs.length) {
    return `Spawned ${runs.length} agents in background.`
  }
  const settledCount = runs.length - backgroundCount
  if (backgroundCount > 0) {
    return `Spawned ${runs.length} agents · ${settledCount} settled, ${backgroundCount} running.`
  }
  const completedCount = runs.filter(
    (run) => run.state === 'completed' || run.state === 'merged' || run.state === 'waiting_merge'
  ).length
  const failedCount = runs.filter(
    (run) => run.state === 'failed' || run.state === 'timeout' || run.state === 'aborted'
  ).length
  if (failedCount > 0) {
    return `Spawned ${runs.length} agents · ${completedCount} completed, ${failedCount} failed.`
  }
  return `Spawned ${runs.length} agents · ${completedCount}/${runs.length} completed.`
}

function summarizeSendAgent(details: ToolExecutionTrace['details'], output: string): string | null {
  const data = parseTraceDetails(SendAgentDetailsSchema, details, output)
  if (!data) return null
  const verb = data.delivery === 'steered' ? 'Steered' : 'Resumed'
  return `${verb} ${data.role} agent · ${data.state}.`
}

function summarizeWaitAgents(
  details: ToolExecutionTrace['details'],
  output: string
): string | null {
  const data = parseTraceDetails(WaitAgentsDetailsSchema, details, output)
  if (!data) return null
  const { completed, pending, timedOut } = data
  if (timedOut) {
    return `Waited for agents · ${completed.length} settled, ${pending.length} pending (timed out).`
  }
  if (pending.length > 0) {
    return `Waited for agents · ${completed.length} settled, ${pending.length} pending.`
  }
  return `Waited for ${completed.length} ${completed.length === 1 ? 'agent' : 'agents'} · all settled.`
}

function summarizeStopAgent(details: ToolExecutionTrace['details'], output: string): string | null {
  const data = parseTraceDetails(StopAgentDetailsSchema, details, output)
  if (!data) return null
  const verb = data.mode === 'wrap_up' ? 'Wrapped up' : 'Stopped'
  const suffix = data.worktreeDiscarded ? ' (worktree discarded)' : ''
  const target = data.workerId ? ` (${data.workerId})` : ''
  return `${verb} agent${target} · ${data.state}${suffix}.`
}

const ToolTracePayloadSchema = z.object({ trace: StoredToolTraceSchema })

function toStoredToolTrace(trace: ToolExecutionTrace): StoredToolTrace {
  const toolName = trace.toolName.trim().slice(0, 64) || 'tool'
  const parsed = ToolTraceSourceInputSchema.safeParse(trace.input)
  const source = parsed.success ? parsed.data : undefined
  const input = toToolTraceInput(source)
  if (toolName === 'CallMcpTool') {
    const call = McpCallInputSchema.safeParse(trace.input)
    if (call.success) Object.assign(input, call.data)
  }
  if (toolName === 'RunToolProgram') {
    const steps = ChatToolTraceInputSchema.safeParse(trace.input).data?.steps
    if (steps) input.steps = steps
  }
  if (toolName === 'RunCode') {
    const parsedCode = RunCodeInputCodeSchema.safeParse(trace.input)
    if (parsedCode.success) {
      input.code = parsedCode.data.code.slice(0, MAX_CODE_PROGRAM_CHARS)
    }
  }
  const status = trace.isError ? 'failed' : 'completed'
  const startedAt = Math.max(0, Math.trunc(trace.startedAt))
  const finishedAt = Math.max(startedAt, Math.trunc(trace.finishedAt))
  const stored: StoredToolTrace = {
    toolCallId: trace.toolCallId.trim().slice(0, 200) || 'unknown-call',
    toolName,
    input,
    presentation: toToolTracePresentation(toolName, source, trace.output, trace.details),
    status,
    summary: toolTraceSummary(toolName, input, status, trace.output, trace.details),
    startedAt,
    finishedAt
  }
  const errorKind = ToolErrorKindSchema.safeParse(trace.errorKind)
  if (errorKind.success) stored.errorKind = errorKind.data
  if (trace.durationMs !== undefined && Number.isFinite(trace.durationMs)) {
    stored.durationMs = Math.max(0, Math.round(trace.durationMs))
  }
  return stored
}
function parseToolTracePayload(value: string): { trace: StoredToolTrace } {
  return ToolTracePayloadSchema.parse(JSON.parse(value))
}
function toToolTraceInput(
  input: z.infer<typeof ToolTraceSourceInputSchema> | undefined
): ChatToolTraceInput {
  if (!input) return {}
  const traceInput: ChatToolTraceInput = {}
  if (input.query) traceInput.query = input.query.slice(0, 512)
  if (input.mode) traceInput.mode = input.mode
  if (input.glob) traceInput.glob = input.glob.slice(0, 512)
  if (input.path?.trim()) traceInput.path = input.path.trim().slice(0, 4_096)
  if (input.command?.trim())
    traceInput.command = input.command.trim().split(/\r?\n/, 1)[0]!.slice(0, 240)
  if (input.edits?.length) traceInput.editCount = input.edits.length
  return traceInput
}
function truncateToolPresentationText(text: string): TruncatedToolPresentationText {
  if (Buffer.byteLength(text) <= TOOL_TRACE_PRESENTATION_MAX_BYTES)
    return { isTruncated: false, text }

  let truncated = Buffer.from(text).subarray(0, TOOL_TRACE_PRESENTATION_MAX_BYTES).toString()
  while (Buffer.byteLength(truncated) > TOOL_TRACE_PRESENTATION_MAX_BYTES)
    truncated = truncated.slice(0, -1)
  return { isTruncated: true, text: truncated }
}

// Clipping the serialized array can hide later workers entirely. Shorten long
// reports inside the preview only, keeping the journal's tool result intact.
function shortenResearchPreview(output: string): string | undefined {
  const tasks = parseResearchResults(output)
  if (!tasks) return
  let limit = Math.max(
    ...tasks.map((task) => (task.status === 'completed' ? task.report.length : 0))
  )
  while (limit > 1) {
    limit = Math.floor(limit / 2)
    const preview = JSON.stringify(
      tasks.map((task) =>
        task.status === 'completed' && task.report.length > limit
          ? {
              ...task,
              report: `${task.report.slice(0, limit).toWellFormed()}… [Preview shortened]`
            }
          : task
      )
    )
    if (Buffer.byteLength(preview) <= TOOL_TRACE_PRESENTATION_MAX_BYTES) return preview
  }
  return undefined
}

const AgentPreviewTextSchema = z.string()

// Keep run IDs, launch positions and wait groups intact for the conversation cards.
// Full structured reports and file lists remain in the original tool result.
function shortenAgentPreview(output: string): string | undefined {
  let batch: JsonValue
  try {
    batch = JSON.parse(output)
  } catch {
    return undefined
  }
  for (let limit = SUBAGENT_SPILL_BYTES; limit >= 1; limit = Math.floor(limit / 2)) {
    const preview = JSON.stringify(batch, (key, value: JsonValue) => {
      if (key === 'structuredOutput' || key === 'appliedFiles' || key === 'worktreePath') {
        return undefined
      }
      if (key === 'summary' || key === 'error' || key === 'message') {
        const text = AgentPreviewTextSchema.safeParse(value).data
        if (text && text.length > limit) {
          return `${text.slice(0, limit).toWellFormed()}… [Preview shortened]`
        }
      }
      return value
    })
    if (Buffer.byteLength(preview) <= TOOL_TRACE_PRESENTATION_MAX_BYTES) return preview
  }
  return undefined
}

function writeOperationFromDetails(
  details: ToolExecutionTrace['details']
): 'created' | 'replaced' | undefined {
  const byOperation = WriteOperationDetailsSchema.safeParse(details)
  if (byOperation.success) return byOperation.data.operation
  const byCreated = WriteCreatedDetailsSchema.safeParse(details)
  if (byCreated.success) return byCreated.data.created ? 'created' : 'replaced'
  return undefined
}

function toToolTracePresentation(
  toolName: string,
  input: z.infer<typeof ToolTraceSourceInputSchema> | undefined,
  output: string,
  details?: ToolExecutionTrace['details']
): StoredToolTrace['presentation'] {
  // Finished legacy edits retain an empty preview even when no edit fields were recorded.
  const presentation = getToolTracePresentation(
    toolName,
    input ? { ...input, edits: input.edits ?? [] } : undefined,
    output
  )
  if (!presentation && toolName === 'RunCode') {
    const preview = truncateToolPresentationText(output)
    return { type: 'code-program', content: preview.text, isTruncated: preview.isTruncated }
  }
  if (!presentation) return undefined
  if (presentation.type === 'edit') {
    const isTruncated =
      Buffer.byteLength(JSON.stringify(presentation.edits)) > TOOL_TRACE_PRESENTATION_MAX_BYTES
    return { ...presentation, edits: isTruncated ? [] : presentation.edits, isTruncated }
  }
  const shortenPreview =
    toolName === 'DelegateResearch'
      ? shortenResearchPreview
      : toolName === 'SpawnAgent' || toolName === 'WaitAgents'
        ? shortenAgentPreview
        : undefined
  if (shortenPreview && Buffer.byteLength(output) > TOOL_TRACE_PRESENTATION_MAX_BYTES) {
    const content = shortenPreview(output)
    if (content) return { ...presentation, content, isTruncated: true }
  }
  const preview = truncateToolPresentationText(presentation.content)
  if (presentation.type === 'write') {
    const operation = writeOperationFromDetails(details) ?? presentation.operation
    return { ...presentation, content: preview.text, isTruncated: preview.isTruncated, operation }
  }
  return { ...presentation, content: preview.text, isTruncated: preview.isTruncated }
}
function toolTraceSummary(
  toolName: string,
  input: ChatToolTraceInput,
  status: StoredToolTrace['status'],
  output: string,
  details?: ToolExecutionTrace['details']
): string {
  if (status === 'failed') return 'Tool execution failed.'
  switch (toolName) {
    case 'Glob':
    case 'Grep':
      return output.split('\n')[0].slice(0, 500)
    case 'Read': {
      const parsed = ReadDetailsSchema.safeParse(details)
      const lineCount = parsed.success
        ? parsed.data.linesReturned
        : output
            .split('\n')
            .filter((line) => line.trim() && !line.startsWith('[More content available.')).length
      return `Read ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}.`
    }
    case 'Write': {
      const operation = writeOperationFromDetails(details) ?? getWriteOperation(output)
      if (operation === 'created') return input.path ? `Created ${input.path}.` : 'Created file.'
      if (operation === 'replaced') return input.path ? `Replaced ${input.path}.` : 'Replaced file.'
      return input.path ? `Wrote ${input.path}.` : 'Wrote file.'
    }
    case 'Edit': {
      const parsed = EditDetailsSchema.safeParse(details)
      const count = parsed.success ? parsed.data.replacements : input.editCount
      if (input.path) return `Edited ${input.path}${count ? ` · ${count} changes` : ''}.`
      return parsed.success ? `Edited file · ${parsed.data.replacements} changes.` : 'Edited file.'
    }
    case 'Bash':
      return 'Command completed.'
    case 'RunCode': {
      const parsed = RunCodeDetailsSummarySchema.safeParse(details)
      if (parsed.success && parsed.data.rpcCalls !== undefined) {
        const calls = parsed.data.rpcCalls
        const callWord = calls === 1 ? 'call' : 'calls'
        return `Ran code · ${calls} ${callWord}.`
      }
      return `${toolLabel(toolName)} completed.`
    }
    case 'SpawnAgent':
      return summarizeSpawnAgent(details, output) ?? `${toolLabel(toolName)} completed.`
    case 'SendAgent':
      return summarizeSendAgent(details, output) ?? `${toolLabel(toolName)} completed.`
    case 'WaitAgents':
      return summarizeWaitAgents(details, output) ?? `${toolLabel(toolName)} completed.`
    case 'StopAgent':
      return summarizeStopAgent(details, output) ?? `${toolLabel(toolName)} completed.`
    default:
      return `${toolLabel(toolName)} completed.`
  }
}
function toToolTracePart(trace: StoredToolTrace): ChatToolTracePart {
  if (trace.status === 'failed') {
    return {
      type: 'tool-trace',
      toolCallId: trace.toolCallId,
      toolName: trace.toolName,
      input: trace.input,
      presentation: trace.presentation,
      state: 'output-error',
      errorText: trace.summary
    }
  }
  return {
    type: 'tool-trace',
    toolCallId: trace.toolCallId,
    toolName: trace.toolName,
    input: trace.input,
    presentation: trace.presentation,
    state: 'output-available',
    output: trace.summary
  }
}
/** The persisted-display form of a finished tool execution, identical to replayed traces. */
function toDisplayToolTrace(trace: ToolExecutionTrace): ChatToolTracePart {
  return toToolTracePart(toStoredToolTrace(trace))
}

export { toDisplayToolTrace, toStoredToolTrace, toToolTracePart, parseToolTracePayload }
export type { StoredToolTrace }
