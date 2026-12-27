import {
  type ChatToolTracePresentation,
  CODE_MODE_INNER_CALL_STATUSES,
  CODE_MODE_NAMESPACES,
  type CodeModeInnerCallRecord,
  type CodeModeInnerCallStatus,
  type CodeModeNamespace,
  type JsonObject,
  type JsonValue,
  MAX_CODE_PROGRAM_CHARS
} from '@mico/protocol'
import type { CodeModeRunState, CodeModeRunSummary } from '@renderer/stores'
import {
  decodeJsonObject,
  decodeJsonValue,
  isJsonArray,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readBoolean,
  readEnum,
  readInt,
  readString
} from './json-decode'
import type { ToolActivityPart } from './tool-trace-summary'

const SPILL_HANDLE_RE = /^[a-f0-9]{24}$/
const SPILL_MARKER_RE = /ReadToolResult\(handle="([a-f0-9]{24})"\)/
const SUMMARY_CALLS_RE = /^Ran code · (\d+) calls?\.?$/
const RETURN_VALUE_MARKER = '\n\n[Return value]\n'
const MUTATING_INNER_TOOLS = new Set(['Edit', 'Write', 'ApplyEditPlan'])

type CodeModeToolName = 'RunCode' | 'RunCodeProgram'

type DecodedCodeModeInnerCall = CodeModeInnerCallRecord & {
  readonly bytes?: number
}

type DecodedCodeModeTrace = {
  readonly code?: string
  readonly timeoutMs?: number
  readonly innerCalls: readonly DecodedCodeModeInnerCall[]
  readonly rpcCalls?: number
  readonly innerRawBytes?: number
  readonly returnedBytes?: number
  readonly estimatedTokensSaved?: number
  readonly epochsRun?: number
  readonly spillHandle?: string
  readonly mutatedWorkspace?: boolean
  readonly output?: string
  readonly consoleOutput?: string
  readonly returnValue?: string
  readonly errorText?: string
  readonly isTruncated: boolean
}

type CodeModeLiveRun = CodeModeRunState | CodeModeRunSummary
type ToolOutputPayload = Extract<ToolActivityPart, { state: 'output-available' }>['output']

type CachedDecodedCodeMode = {
  readonly decoded: DecodedCodeModeTrace
  readonly errorText: string | undefined
  readonly input: ToolActivityPart['input']
  readonly output: ToolOutputPayload
  readonly presentation: ChatToolTracePresentation | undefined
  readonly state: ToolActivityPart['state']
}

const decodedCodeModeCache = new WeakMap<WeakKey, CachedDecodedCodeMode>()

function isWeakMapKey<T>(value: T): value is T & WeakKey {
  return value !== null && value !== undefined && Object(value) === value
}

type ResolvedCodeModeTrace = {
  readonly code?: string
  readonly timeoutMs?: number
  readonly innerCalls: readonly DecodedCodeModeInnerCall[]
  readonly callCount: number
  readonly epochs: number
  readonly innerRawBytes?: number
  readonly returnedBytes?: number
  readonly estimatedTokensSaved: number
  readonly spillHandle?: string
  readonly mutatedWorkspace: boolean
  readonly output?: string
  readonly consoleOutput?: string
  readonly returnValue?: string
  readonly errorText?: string
  readonly isTruncated: boolean
  readonly isPausedApproval: boolean
  readonly pausedToolName?: string
  readonly pausedReason?: string
  readonly hasConsoleOutput: boolean
  readonly hasLiveRun: boolean
}

function isCodeModeTool(toolName: string): toolName is CodeModeToolName {
  return toolName === 'RunCode' || toolName === 'RunCodeProgram'
}

function readSpillHandle(value: JsonValue | undefined): string | undefined {
  return readString(value, { trim: true, pattern: SPILL_HANDLE_RE })
}

function extractSpillHandleFromText(text: string | undefined): string | undefined {
  if (!text) return undefined
  const match = SPILL_MARKER_RE.exec(text)
  return match?.[1]
}

function formatJsonReturnValue(value: JsonValue): string {
  if (isJsonString(value)) return value
  return JSON.stringify(value, null, 2)
}

function decodeInnerCallEntry(
  entry: JsonValue,
  index: number
): DecodedCodeModeInnerCall | undefined {
  if (!isJsonObject(entry)) return undefined
  const toolName =
    readString(entry.toolName, { trim: true, min: 1, max: 128 }) ??
    readString(entry.tool, { trim: true, min: 1, max: 128 }) ??
    readString(entry.method, { trim: true, min: 1, max: 128 })
  if (!toolName) return undefined

  const seq = readInt(entry.seq, { min: 1 }) ?? index + 1
  const namespace: CodeModeNamespace = readEnum(entry.namespace, CODE_MODE_NAMESPACES) ?? 'tools'
  const method = readString(entry.method, { trim: true, min: 1, max: 128 }) ?? toolName
  const explicitStatus = readEnum(entry.status, CODE_MODE_INNER_CALL_STATUSES)
  const isError = readBoolean(entry.isError)
  const status: CodeModeInnerCallStatus = explicitStatus ?? (isError ? 'failed' : 'completed')
  const toolCallId = readString(entry.toolCallId, { trim: true, min: 1 }) ?? `settled-${seq}`
  const startedAt = readInt(entry.startedAt, { min: 0 }) ?? 0
  const finishedAt = readInt(entry.finishedAt, { min: 0 })
  const durationMs = readInt(entry.durationMs, { min: 0 })
  const replayed = readBoolean(entry.replayed)
  const approvalId = readString(entry.approvalId, { trim: true, min: 1 })
  const summary = readString(entry.summary)
  const error = readString(entry.error)
  const bytes =
    readInt(entry.bytes, { min: 0 }) ??
    readInt(entry.rawBytes, { min: 0 }) ??
    readInt(entry.outputBytes, { min: 0 })

  const record: CodeModeInnerCallRecord & { bytes?: number } = {
    seq,
    toolCallId,
    namespace,
    method,
    toolName,
    status,
    startedAt
  }
  if (replayed !== undefined) record.replayed = replayed
  if (finishedAt !== undefined) record.finishedAt = finishedAt
  if (durationMs !== undefined) record.durationMs = durationMs
  if (approvalId !== undefined) record.approvalId = approvalId
  if (summary !== undefined) record.summary = summary
  if (error !== undefined) record.error = error
  if (bytes !== undefined) record.bytes = bytes
  return record
}

function decodeInnerCallsList(value: JsonValue | undefined): DecodedCodeModeInnerCall[] {
  if (!isJsonArray(value)) return []
  const calls: DecodedCodeModeInnerCall[] = []
  for (let index = 0; index < value.length; index += 1) {
    const decoded = decodeInnerCallEntry(value[index], index)
    if (decoded) calls.push(decoded)
  }
  return calls
}

function isStructuredCodeModePayload(record: JsonObject): boolean {
  return (
    Object.hasOwn(record, 'metrics') ||
    Object.hasOwn(record, 'innerToolCalls') ||
    Object.hasOwn(record, 'innerCalls') ||
    Object.hasOwn(record, 'estimatedTokensSaved') ||
    Object.hasOwn(record, 'innerRawBytes') ||
    Object.hasOwn(record, 'returnedBytes') ||
    Object.hasOwn(record, 'epochsRun') ||
    Object.hasOwn(record, 'spillHandle') ||
    Object.hasOwn(record, 'mutatedWorkspace') ||
    Object.hasOwn(record, 'consoleOutput')
  )
}

type SplitCodeModeOutput = {
  readonly consoleOutput?: string
  readonly returnValue?: string
}

function splitCombinedOutput(text: string): SplitCodeModeOutput {
  const markerIndex = text.indexOf(RETURN_VALUE_MARKER)
  if (markerIndex < 0) return {}
  const consolePart = text.slice(0, markerIndex)
  const returnPart = text.slice(markerIndex + RETURN_VALUE_MARKER.length)
  return {
    consoleOutput: consolePart || undefined,
    returnValue: returnPart || undefined
  }
}

/** Zero-Zod decoder for `RunCode` and legacy `RunCodeProgram` tool inputs and outputs. */
function decodeCodeModeTrace(
  part: ToolActivityPart,
  presentation?: ChatToolTracePresentation
): DecodedCodeModeTrace {
  const rawOutput = 'output' in part ? part.output : undefined
  const partErrorText = part.state === 'output-error' ? part.errorText : undefined
  const cacheKey: WeakKey = isWeakMapKey(part.input)
    ? part.input
    : isWeakMapKey(rawOutput)
      ? rawOutput
      : part
  const cached = decodedCodeModeCache.get(cacheKey)
  if (
    cached &&
    cached.state === part.state &&
    cached.input === part.input &&
    cached.output === rawOutput &&
    cached.errorText === partErrorText &&
    cached.presentation === presentation
  ) {
    return cached.decoded
  }

  const inputRecord = decodeJsonObject(part.input)
  const code =
    readString(inputRecord?.code, { max: MAX_CODE_PROGRAM_CHARS }) ??
    readString(inputRecord?.script, { max: MAX_CODE_PROGRAM_CHARS }) ??
    readString(inputRecord?.source, { max: MAX_CODE_PROGRAM_CHARS })
  const timeoutMs =
    readInt(inputRecord?.timeoutMs, { min: 1 }) ?? readInt(inputRecord?.timeout_ms, { min: 1 })

  const presentationContent =
    presentation && (presentation.type === 'code-program' || presentation.type === 'read')
      ? presentation.content
      : undefined
  const isTruncated =
    presentation && (presentation.type === 'code-program' || presentation.type === 'read')
      ? presentation.isTruncated
      : false

  const decodedOutput = rawOutput !== undefined ? decodeJsonValue(rawOutput) : undefined

  let structured: JsonObject | undefined
  let plainOutputText: string | undefined
  let summaryRpcCalls: number | undefined

  if (isJsonObject(decodedOutput)) {
    structured = decodedOutput
  } else if (isJsonString(decodedOutput)) {
    const parsedJson = parseJsonText(decodedOutput)
    if (isJsonObject(parsedJson) && isStructuredCodeModePayload(parsedJson)) {
      structured = parsedJson
    } else {
      const summaryMatch = SUMMARY_CALLS_RE.exec(decodedOutput.trim())
      if (summaryMatch) {
        summaryRpcCalls = Number(summaryMatch[1])
      } else {
        plainOutputText = decodedOutput
      }
    }
  }

  const metricsObj = structured && isJsonObject(structured.metrics) ? structured.metrics : undefined
  const detailsObj = structured && isJsonObject(structured.details) ? structured.details : undefined

  const innerCalls = structured
    ? decodeInnerCallsList(
        structured.innerToolCalls ??
          structured.innerCalls ??
          detailsObj?.innerToolCalls ??
          detailsObj?.innerCalls
      )
    : []

  const rpcCalls =
    readInt(metricsObj?.rpcCalls, { min: 0 }) ??
    readInt(structured?.rpcCalls, { min: 0 }) ??
    readInt(detailsObj?.rpcCalls, { min: 0 }) ??
    (innerCalls.length > 0 ? innerCalls.length : summaryRpcCalls)

  const innerRawBytes =
    readInt(metricsObj?.innerRawBytes, { min: 0 }) ??
    readInt(structured?.innerRawBytes, { min: 0 }) ??
    readInt(detailsObj?.innerRawBytes, { min: 0 }) ??
    readInt(metricsObj?.rawResultBytes, { min: 0 })

  const returnedBytes =
    readInt(metricsObj?.returnedBytes, { min: 0 }) ??
    readInt(structured?.returnedBytes, { min: 0 }) ??
    readInt(detailsObj?.returnedBytes, { min: 0 }) ??
    readInt(metricsObj?.selectedResultBytes, { min: 0 })

  const estimatedTokensSaved =
    readInt(metricsObj?.estimatedTokensSaved, { min: 0 }) ??
    readInt(structured?.estimatedTokensSaved, { min: 0 }) ??
    readInt(detailsObj?.estimatedTokensSaved, { min: 0 })

  const epochsRun =
    readInt(metricsObj?.epochsRun, { min: 0 }) ??
    readInt(structured?.epochsRun, { min: 0 }) ??
    readInt(detailsObj?.epochsRun, { min: 0 })

  const mutatedWorkspace =
    readBoolean(structured?.mutatedWorkspace) ?? readBoolean(detailsObj?.mutatedWorkspace)

  const structuredConsole =
    readString(structured?.consoleOutput) ?? readString(structured?.stdout) ?? undefined
  const structuredReturn =
    structured && structured.value !== undefined
      ? formatJsonReturnValue(structured.value)
      : undefined
  const structuredOutput = readString(structured?.output)

  const combinedText = presentationContent ?? structuredOutput ?? plainOutputText
  const split =
    structuredConsole === undefined && structuredReturn === undefined && combinedText
      ? splitCombinedOutput(combinedText)
      : {}

  const consoleOutput = structuredConsole || split.consoleOutput
  const returnValue = structuredReturn ?? split.returnValue
  const output = combinedText ?? structuredConsole ?? structuredReturn

  const spillHandle =
    readSpillHandle(structured?.spillHandle) ??
    readSpillHandle(metricsObj?.spillHandle) ??
    readSpillHandle(detailsObj?.spillHandle) ??
    extractSpillHandleFromText(output) ??
    extractSpillHandleFromText(presentationContent)

  const errorText =
    part.state === 'output-error' ? (part.errorText ?? presentationContent) : undefined

  const decoded: DecodedCodeModeTrace = {
    code,
    timeoutMs,
    innerCalls,
    rpcCalls,
    innerRawBytes,
    returnedBytes,
    estimatedTokensSaved,
    epochsRun,
    spillHandle,
    mutatedWorkspace,
    output,
    consoleOutput,
    returnValue,
    errorText,
    isTruncated
  }

  decodedCodeModeCache.set(cacheKey, {
    decoded,
    errorText: partErrorText,
    input: part.input,
    output: rawOutput,
    presentation,
    state: part.state
  })
  return decoded
}

function mergeInnerCalls(
  liveCalls: readonly CodeModeInnerCallRecord[] | undefined,
  settledCalls: readonly DecodedCodeModeInnerCall[]
): readonly DecodedCodeModeInnerCall[] {
  if (!liveCalls || liveCalls.length === 0) return settledCalls
  if (settledCalls.length === 0) return liveCalls

  const settledBySeq = new Map<number, DecodedCodeModeInnerCall>()
  for (const call of settledCalls) {
    settledBySeq.set(call.seq, call)
  }

  const merged: DecodedCodeModeInnerCall[] = liveCalls.map((liveCall) => {
    const settled = settledBySeq.get(liveCall.seq)
    if (!settled) return liveCall
    settledBySeq.delete(liveCall.seq)
    return {
      ...settled,
      ...liveCall,
      bytes: settled.bytes,
      summary: liveCall.summary ?? settled.summary,
      durationMs: liveCall.durationMs ?? settled.durationMs
    }
  })

  for (const remaining of settledBySeq.values()) {
    merged.push(remaining)
  }
  merged.sort((left, right) => left.seq - right.seq)
  return merged
}

/** Combines decoded persisted/settled trace fields with live `code-mode-store` events. */
function resolveCodeModeTrace(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  liveRun: CodeModeLiveRun | undefined
): ResolvedCodeModeTrace {
  const decoded = decodeCodeModeTrace(part, presentation)
  const innerCalls = mergeInnerCalls(liveRun?.innerCalls, decoded.innerCalls)
  const callCount = Math.max(
    innerCalls.length,
    liveRun?.metrics?.rpcCalls ?? 0,
    decoded.rpcCalls ?? 0
  )
  const epochs = Math.max(
    1,
    liveRun?.epochs ?? 0,
    liveRun?.metrics?.epochsRun ?? 0,
    decoded.epochsRun ?? 0
  )

  const innerRawBytes = decoded.innerRawBytes ?? liveRun?.metrics?.rawResultBytes
  const returnedBytes = decoded.returnedBytes ?? liveRun?.metrics?.selectedResultBytes
  const estimatedTokensSaved =
    decoded.estimatedTokensSaved ??
    ((!liveRun || liveRun.status === 'completed') &&
    part.state !== 'output-denied' &&
    part.state !== 'output-error' &&
    innerRawBytes !== undefined &&
    returnedBytes !== undefined &&
    innerRawBytes > returnedBytes
      ? Math.max(0, Math.round((innerRawBytes - returnedBytes) / 4))
      : 0)

  const spillHandle = decoded.spillHandle ?? liveRun?.metrics?.spillHandle
  const mutatedWorkspace =
    decoded.mutatedWorkspace ??
    innerCalls.some(
      (call) =>
        (call.status === 'completed' || call.status === 'replayed') &&
        MUTATING_INNER_TOOLS.has(call.toolName)
    )

  const liveConsoleText =
    liveRun && 'consoleLines' in liveRun && liveRun.consoleLines.length > 0
      ? liveRun.consoleLines.map((line) => line.text).join('\n')
      : undefined
  const hasConsoleOutput = liveRun
    ? 'hasConsoleOutput' in liveRun
      ? liveRun.hasConsoleOutput
      : liveRun.consoleLines.length > 0
    : Boolean(decoded.consoleOutput)
  const livePreview = part.liveOutput?.preview || part.liveOutput?.stdout || undefined
  const consoleOutput = decoded.consoleOutput ?? liveConsoleText
  const output = decoded.output ?? liveConsoleText ?? livePreview
  const errorText =
    decoded.errorText ?? (part.state === 'output-error' ? liveRun?.error : undefined)

  return {
    code: decoded.code,
    timeoutMs: decoded.timeoutMs,
    innerCalls,
    callCount,
    epochs,
    innerRawBytes,
    returnedBytes,
    estimatedTokensSaved,
    spillHandle,
    mutatedWorkspace,
    output,
    consoleOutput,
    returnValue: decoded.returnValue,
    errorText,
    isTruncated: decoded.isTruncated,
    isPausedApproval: liveRun?.status === 'paused_approval',
    pausedToolName: liveRun?.pausedApproval?.toolName,
    pausedReason: liveRun?.pausedApproval?.reason,
    hasConsoleOutput,
    hasLiveRun: liveRun !== undefined
  }
}

/** Exempts `RunCode` traces from timeline auto-folding while running or holding inner calls. */
function isCodeModeExemptFromFold(
  part: ToolActivityPart,
  liveRun: CodeModeLiveRun | undefined,
  isLive: boolean
): boolean {
  if (!isCodeModeTool(part.toolName)) return false
  if (
    isLive &&
    part.state !== 'output-available' &&
    part.state !== 'output-error' &&
    part.state !== 'output-denied'
  ) {
    return true
  }
  if (
    liveRun &&
    (liveRun.innerCalls.length > 0 ||
      (liveRun.metrics?.rpcCalls ?? 0) > 0 ||
      liveRun.status === 'running' ||
      liveRun.status === 'paused_approval' ||
      liveRun.status === 'replaying')
  ) {
    return true
  }
  const decoded = decodeCodeModeTrace(part)
  return decoded.innerCalls.length > 0 || (decoded.rpcCalls ?? 0) > 0
}

export {
  type CodeModeToolName,
  type DecodedCodeModeInnerCall,
  type DecodedCodeModeTrace,
  decodeCodeModeTrace,
  isCodeModeExemptFromFold,
  isCodeModeTool,
  type ResolvedCodeModeTrace,
  resolveCodeModeTrace
}
