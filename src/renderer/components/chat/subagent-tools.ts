import type { JsonObject, SubagentEventRecord } from '@mico/protocol'
import { formatLiveToolAction } from '@renderer/stores'
import type { SubagentTranscriptPart } from '@shared/ipc/schemas/agents'
import type { ToolActivityPart } from './conversation/agent-activity'
import { isJsonObject, isJsonString, readInt, readString } from './conversation/tools/json-decode'
import type { ToolOutputDelta } from './conversation/tools/tool-trace-summary'

type SubagentToolActivityPart = ToolActivityPart & {
  readonly toolDetail?: string
  readonly toolSummary?: string
  readonly durationMs?: number
}

type CurrentToolsOptions = {
  readonly hydratedStepsUsed?: number
  readonly transcriptToolCallIds?: ReadonlySet<string>
  readonly liveToolDeltas?: Readonly<Record<string, ToolOutputDelta>>
}

type SubagentToolPartParams = {
  readonly toolCallId: string
  readonly toolName: string
  readonly state: 'running' | 'completed' | 'failed'
  readonly input?: JsonObject
  readonly output?: string
  readonly errorText?: string
  readonly detail?: string
  readonly summary?: string
  readonly durationMs?: number
  readonly liveOutput?: ToolOutputDelta
}

function isParentQuestion(event: SubagentEventRecord): boolean {
  return (
    event.kind === 'progress' &&
    event.payload?.source === 'MessageParent' &&
    (event.payload.waitForReply === true ||
      event.payload.kind === 'blocked' ||
      event.payload.kind === 'question')
  )
}

// A blocked question can reuse its original message ID across multiple events.
function pendingParentQuestion(
  events: readonly SubagentEventRecord[] | undefined,
  assignmentId?: string
) {
  if (!events) return
  const matchesAssignment = (event: SubagentEventRecord) =>
    !assignmentId || event.payload?.assignmentId === assignmentId
  const latest = events.findLast(
    (event) =>
      (isParentQuestion(event) && matchesAssignment(event)) ||
      event.kind === 'completed' ||
      event.kind === 'failed' ||
      event.kind === 'aborted'
  )
  if (!latest?.message || !isParentQuestion(latest)) return
  const id = readString(latest.payload?.messageId, { min: 1 }) ?? latest.id
  if (
    events.some(
      (event) =>
        event.kind === 'message_sent' && matchesAssignment(event) && event.payload?.replyTo === id
    )
  )
    return
  return { id, message: latest.message }
}

function toolMilestone(
  toolCallId: string,
  toolName: string,
  state: 'running' | 'failed' | 'completed'
): ToolActivityPart {
  const tool = {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    input: undefined,
    statusOnly: true
  } as const
  if (state === 'running') return { ...tool, state: 'input-available' }
  if (state === 'failed') return { ...tool, state: 'output-error', errorText: 'Tool failed.' }
  return { ...tool, state: 'output-available', output: undefined }
}

function attachSubagentToolMetadata(
  part: ToolActivityPart,
  params: Pick<SubagentToolPartParams, 'detail' | 'summary' | 'durationMs' | 'liveOutput'>
): SubagentToolActivityPart {
  const enriched: SubagentToolActivityPart = {
    ...part,
    ...(params.liveOutput ? { liveOutput: params.liveOutput } : undefined),
    ...(params.detail !== undefined ? { toolDetail: params.detail } : undefined),
    ...(params.summary !== undefined ? { toolSummary: params.summary } : undefined),
    ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : undefined)
  }
  return enriched
}

function buildSubagentToolPart(params: SubagentToolPartParams): SubagentToolActivityPart {
  const { toolCallId, toolName, state, input, output, errorText, liveOutput } = params
  const hasRichPayload = Boolean(input || output !== undefined || liveOutput)
  // `tool-trace-summary` derives line counts from `output` (Read/LoadSkill/ReadSkillResource)
  // or `input.content` (Write), producing bogus `0L` when those payloads are absent.
  const isCompletedReadWithoutOutput =
    state === 'completed' &&
    (toolName === 'Read' || toolName === 'LoadSkill' || toolName === 'ReadSkillResource') &&
    !(output && output.trim())
  const isCompletedWriteWithoutContent =
    state === 'completed' && toolName === 'Write' && !(input && isJsonString(input.content))

  if (!hasRichPayload || isCompletedReadWithoutOutput || isCompletedWriteWithoutContent) {
    const base: ToolActivityPart =
      state === 'running'
        ? {
            type: 'dynamic-tool',
            toolCallId,
            toolName,
            input: undefined,
            statusOnly: true,
            state: 'input-available'
          }
        : state === 'failed'
          ? {
              type: 'dynamic-tool',
              toolCallId,
              toolName,
              input: undefined,
              statusOnly: true,
              state: 'output-error',
              errorText: errorText ?? 'Tool failed.'
            }
          : {
              type: 'dynamic-tool',
              toolCallId,
              toolName,
              input: undefined,
              statusOnly: true,
              state: 'output-available',
              output: undefined
            }
    return attachSubagentToolMetadata(base, params)
  }

  const resolvedInput: JsonObject = input ?? {}
  const base: ToolActivityPart =
    state === 'running'
      ? {
          type: 'dynamic-tool',
          toolCallId,
          toolName,
          input: resolvedInput,
          state: 'input-available'
        }
      : state === 'failed'
        ? {
            type: 'dynamic-tool',
            toolCallId,
            toolName,
            input: resolvedInput,
            state: 'output-error',
            errorText: errorText ?? 'Tool failed.'
          }
        : {
            type: 'dynamic-tool',
            toolCallId,
            toolName,
            input: resolvedInput,
            state: 'output-available',
            output
          }
  return attachSubagentToolMetadata(base, params)
}

type LiveToolAccumulator = {
  toolCallId: string
  toolName: string
  state: 'running' | 'completed' | 'failed'
  input?: JsonObject
  target?: string
  summary?: string
  errorLine?: string
  durationMs?: number
}

// Each checkpoint replaces the previous step's events with saved transcript parts.
// Keep start order when parallel calls finish out of order.
function currentTools(
  runId: string,
  stepsUsed: number,
  events: readonly SubagentEventRecord[],
  options?: CurrentToolsOptions
): SubagentToolActivityPart[] {
  const effectiveBaseSteps = Math.min(stepsUsed, options?.hydratedStepsUsed ?? stepsUsed)
  const minStep = effectiveBaseSteps + 1
  const transcriptToolCallIds = options?.transcriptToolCallIds
  const liveToolDeltas = options?.liveToolDeltas
  const tools = new Map<string, LiveToolAccumulator>()

  // A resumed run reuses its ID and starts counting work steps again.
  const start = events.findLastIndex(
    (event) =>
      (event.kind === 'state_changed' && event.state === 'running') ||
      event.kind === 'completed' ||
      event.kind === 'aborted' ||
      event.kind === 'failed'
  )

  for (const event of events.slice(start + 1)) {
    const { toolCallId, toolName, payload } = event
    if (
      event.kind !== 'tool_call' ||
      !toolCallId ||
      !toolName ||
      (payload?.phase !== 'start' && payload?.phase !== 'end') ||
      readInt(payload.step, { min: minStep }) === undefined
    ) {
      continue
    }
    if (transcriptToolCallIds?.has(toolCallId)) continue

    // Only accept sanitized structured object previews; never expose raw string inputs.
    const safeInput = isJsonObject(payload.input) ? payload.input : undefined
    const target = readString(payload.target, { trim: true, min: 1 })
    const summary = readString(payload.summary, { trim: true, min: 1 })
    const errorLine = readString(payload.errorLine, { trim: true, min: 1 })
    const durationMs = readInt(payload.durationMs, { min: 0 })
    const state: 'running' | 'completed' | 'failed' =
      payload.phase === 'start' ? 'running' : payload.isError === true ? 'failed' : 'completed'

    const existing = tools.get(toolCallId)
    if (existing) {
      existing.toolName = toolName
      existing.state = state
      if (safeInput !== undefined) existing.input = safeInput
      if (target !== undefined) existing.target = target
      if (summary !== undefined) existing.summary = summary
      if (errorLine !== undefined) existing.errorLine = errorLine
      if (durationMs !== undefined) existing.durationMs = durationMs
    } else {
      const next: LiveToolAccumulator = { toolCallId, toolName, state }
      if (safeInput !== undefined) next.input = safeInput
      if (target !== undefined) next.target = target
      if (summary !== undefined) next.summary = summary
      if (errorLine !== undefined) next.errorLine = errorLine
      if (durationMs !== undefined) next.durationMs = durationMs
      tools.set(toolCallId, next)
    }
  }

  return Array.from(tools.values(), (entry) =>
    buildSubagentToolPart({
      toolCallId: `${runId}-tool-${entry.toolCallId}`,
      toolName: entry.toolName,
      state: entry.state,
      input: entry.input,
      errorText:
        entry.state === 'failed' ? (entry.errorLine ?? entry.summary ?? 'Tool failed.') : undefined,
      detail: entry.target,
      summary: entry.summary,
      durationMs: entry.durationMs,
      liveOutput: liveToolDeltas?.[entry.toolCallId]
    })
  )
}

/** Projects a persisted transcript tool part into a `ToolActivityPart` for `AgentsConversation`. */
function transcriptToolPart(
  runId: string,
  part: SubagentTranscriptPart,
  index: number,
  liveToolDeltas?: Readonly<Record<string, ToolOutputDelta>>
): SubagentToolActivityPart {
  const toolCallId = part.toolCallId ? `${runId}-tool-${part.toolCallId}` : `${runId}-tool-${index}`
  const safeInput = part.toolInput && isJsonObject(part.toolInput) ? part.toolInput : undefined
  const liveOutput = part.toolCallId ? liveToolDeltas?.[part.toolCallId] : undefined
  const state: 'completed' | 'failed' = part.isError ? 'failed' : 'completed'
  const errorText = part.isError
    ? (part.toolSummary ?? part.toolOutput ?? 'Tool failed.')
    : undefined

  return buildSubagentToolPart({
    toolCallId,
    toolName: part.text,
    state,
    input: safeInput,
    output: part.toolOutput,
    errorText,
    detail: part.toolDetail,
    summary: part.toolSummary,
    durationMs: part.durationMs,
    liveOutput
  })
}

export {
  type CurrentToolsOptions,
  currentTools,
  formatLiveToolAction,
  isParentQuestion,
  pendingParentQuestion,
  type SubagentToolActivityPart,
  toolMilestone,
  transcriptToolPart
}
