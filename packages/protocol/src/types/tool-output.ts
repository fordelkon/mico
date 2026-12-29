const MAX_TOOL_OUTPUT_DELTA_CHARS = 64 * 1024

type ToolOutputNestedCall = {
  toolCallId: string
  toolName: string
  phase: 'start' | 'delta' | 'end' | 'paused_approval'
  isError?: boolean
  durationMs?: number
  summary?: string
}

/** Ephemeral output emitted while a workspace tool is still executing. */
type ToolOutputDeltaData = {
  toolCallId: string
  toolName: string
  stream: 'preview' | 'stderr' | 'stdout'
  delta: string
  parentToolCallId?: string
  nestedCall?: ToolOutputNestedCall
}

function isText<T>(value: T): value is T & string {
  return Object.prototype.toString.call(value) === '[object String]' && value === String(value)
}

function identifier(value: string | undefined, max = 200): string | undefined {
  if (!isText(value)) return
  const text = value.trim()
  return text.length > 0 && text.length <= max ? text : undefined
}

function decodeToolOutputNestedCall<T>(raw: T): ToolOutputNestedCall | undefined {
  if (Object.prototype.toString.call(raw) !== '[object Object]') return
  // SAFETY: Only read candidate fields here. Validate each before returning it.
  const { toolCallId, toolName, phase, durationMs, isError, summary, ...extra } =
    raw as Partial<ToolOutputNestedCall>
  const id = identifier(toolCallId)
  const name = identifier(toolName, 100)
  if (!id || !name || Object.keys(extra).length) return
  if (phase !== 'start' && phase !== 'delta' && phase !== 'end' && phase !== 'paused_approval')
    return
  if (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs < 0)) return
  if (isError !== undefined && isError !== true && isError !== false) return
  if (summary !== undefined && (!isText(summary) || summary.length > 4096)) return
  const call: ToolOutputNestedCall = { toolCallId: id, toolName: name, phase }
  if (durationMs !== undefined) call.durationMs = durationMs
  if (isError !== undefined) call.isError = isError
  if (summary !== undefined) call.summary = summary
  return call
}

/** Shared by the model loop, IPC and renderer. Only nested lifecycle events may omit text. */
function decodeToolOutputDeltaData<T>(raw: T): ToolOutputDeltaData | undefined {
  if (Object.prototype.toString.call(raw) !== '[object Object]') return
  // SAFETY: Only read candidate fields here. Validate each before returning it.
  const { toolCallId, toolName, stream, delta, parentToolCallId, nestedCall, ...extra } =
    raw as Partial<ToolOutputDeltaData>
  const id = identifier(toolCallId)
  const name = identifier(toolName, 100)
  if (!id || !name || Object.keys(extra).length) return
  if (stream !== 'preview' && stream !== 'stderr' && stream !== 'stdout') return
  if (!isText(delta) || delta.length > MAX_TOOL_OUTPUT_DELTA_CHARS) return
  if (!delta && nestedCall === undefined) return
  const output: ToolOutputDeltaData = { toolCallId: id, toolName: name, stream, delta }
  if (parentToolCallId !== undefined) {
    const parent = identifier(parentToolCallId)
    if (!parent) return
    output.parentToolCallId = parent
  }
  if (nestedCall !== undefined) {
    const nested = decodeToolOutputNestedCall(nestedCall)
    if (!nested) return
    output.nestedCall = nested
  }
  return output
}

export {
  decodeToolOutputDeltaData,
  decodeToolOutputNestedCall,
  MAX_TOOL_OUTPUT_DELTA_CHARS,
  type ToolOutputDeltaData,
  type ToolOutputNestedCall
}
