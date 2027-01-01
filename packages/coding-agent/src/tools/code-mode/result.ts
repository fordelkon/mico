import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { CodeModeReplayResult, CodeModeUnifiedRpcRequest } from '@mico/code-mode'
import { type CodeModeMetrics, type IfcTaintFlags, sliceUtf8Start } from '@mico/protocol'
import { MAX_CODE_PROGRAM_RESULT_BYTES } from '@mico/protocol/schemas'
import * as z from 'zod'
import { previewStructuredJson } from '../../context/pipeline/rendering/smart-crusher'
import { type ToolExecutionResult, ToolExecutionFailureError } from '../core/contract'
import { isJsonObject } from '../output/structured-json'

const SPILL_HANDLE_PATTERN = /^[a-f0-9]{24}$/
const OBJECT_COERCION_HINT =
  'Use JSON.stringify(...) or return the object directly instead of string concatenation.'

const RunCodeOutputSchema = z.object({
  value: z.json().optional(),
  consoleOutput: z.string(),
  spillHandle: z.string().optional(),
  mutatedWorkspace: z.boolean().optional(),
  metrics: z.object({
    runtimeKind: z.string(),
    epochsRun: z.number().int(),
    rpcCalls: z.number().int(),
    liveRpcCalls: z.number().int(),
    replayedRpcCalls: z.number().int(),
    blockedRpcCalls: z.number().int(),
    durationMs: z.number().int(),
    consoleBytes: z.number().int(),
    consoleTruncated: z.boolean(),
    rawResultBytes: z.number().int(),
    selectedResultBytes: z.number().int(),
    innerRawBytes: z.number().int(),
    returnedBytes: z.number().int(),
    estimatedTokensSaved: z.number().int(),
    spillHandle: z.string().optional()
  })
})
type RunCodeOutput = z.infer<typeof RunCodeOutputSchema>

type RunCodeSpillResult = {
  readonly handle: string
}

type SpillObservation = (fullOutput: string) => RunCodeSpillResult | undefined

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function combineRunCodeOutputs(consoleOutput: string, returnValue: JsonValue | undefined): string {
  if (returnValue === undefined) return consoleOutput
  const formatted = isJsonString(returnValue) ? returnValue : JSON.stringify(returnValue, null, 2)
  return consoleOutput ? `${consoleOutput}\n\n[Return value]\n${formatted}` : formatted
}

type FinalizedRunCodeOutput = {
  readonly output: string
  readonly spillHandle?: string
}

function finalizeRunCodeOutput(
  combinedOutput: string,
  onSpillObservation: SpillObservation | undefined,
  standaloneValue?: JsonValue
): FinalizedRunCodeOutput {
  const originalBytes = Buffer.byteLength(combinedOutput, 'utf8')
  if (originalBytes <= MAX_CODE_PROGRAM_RESULT_BYTES) {
    return { output: combinedOutput }
  }
  const candidate = onSpillObservation?.(combinedOutput)?.handle.trim()
  const spillHandle = candidate && SPILL_HANDLE_PATTERN.test(candidate) ? candidate : undefined
  if (
    standaloneValue !== undefined &&
    (Array.isArray(standaloneValue) || isJsonObject(standaloneValue))
  ) {
    const metadata = {
      truncated: true,
      originalBytes,
      handle: spillHandle,
      hint: spillHandle
        ? `Some content omitted. Call ReadToolResult(handle="${spillHandle}") for the full result.`
        : 'Some content omitted. Return fewer fields or a smaller sample to see more.'
    }
    const reserved = Buffer.byteLength(JSON.stringify({ ...metadata, preview: null }))
    const preview = previewStructuredJson(standaloneValue, MAX_CODE_PROGRAM_RESULT_BYTES - reserved)
    const output = JSON.stringify({ ...metadata, preview })
    return spillHandle ? { output, spillHandle } : { output }
  }
  const suffix =
    spillHandle !== undefined
      ? `\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${spillHandle}") to inspect omitted sections.]`
      : '\n[Result truncated at 16 KiB. Narrow the printed or returned output to see more.]'
  const prefixBudget = Math.max(
    0,
    MAX_CODE_PROGRAM_RESULT_BYTES - Buffer.byteLength(suffix, 'utf8')
  )
  const bounded = sliceUtf8Start(combinedOutput, prefixBudget) + suffix
  if (spillHandle !== undefined) return { output: bounded, spillHandle }
  return { output: bounded }
}

type ExecutedInnerCallEntry = {
  readonly path: string
  readonly ok: boolean
}

function formatExecutedCallsReceipt(calls: readonly ExecutedInnerCallEntry[]): string {
  const collapsed: Array<{ readonly path: string; readonly ok: boolean; count: number }> = []
  for (const call of calls) {
    const last = collapsed.at(-1)
    if (last && last.path === call.path && last.ok === call.ok) {
      last.count += 1
    } else {
      collapsed.push({ path: call.path, ok: call.ok, count: 1 })
    }
  }
  const MAX_SHOWN = 20
  const shown = collapsed.slice(0, MAX_SHOWN).map((entry) => {
    const mult = entry.count > 1 ? ` x${entry.count}` : ''
    return `${entry.path}${mult} (${entry.ok ? 'ok' : 'failed'})`
  })
  const extra = collapsed.length > MAX_SHOWN ? `, +${collapsed.length - MAX_SHOWN} more` : ''
  return `[Executed calls before failure (not undone): ${shown.join(', ')}${extra}]`
}

function collectHints(
  hints: readonly string[],
  text: string,
  sawStructuredInnerCall: boolean
): string[] {
  const unique = new Set(
    hints.map((hint) => hint.trim()).filter((hint) => hint && !text.includes(hint))
  )
  if (sawStructuredInnerCall && text.includes('[object Object]')) unique.add(OBJECT_COERCION_HINT)
  return [...unique]
}

type RunCodeResultInput = {
  readonly replayResult: CodeModeReplayResult<CodeModeUnifiedRpcRequest>
  readonly runtimeKind: string
  readonly blockedRpcCalls: number
  readonly innerRawBytes: number
  readonly executedInnerCalls: readonly ExecutedInnerCallEntry[]
  readonly sawStructuredInnerCall: boolean
  readonly mutatedWorkspace: boolean
  readonly observedTaint: IfcTaintFlags
  readonly onSpillObservation?: SpillObservation
  readonly takeHints: () => readonly string[]
  readonly complete: (metrics: CodeModeMetrics, error?: string) => void
}

function buildRunCodeResult({
  replayResult,
  runtimeKind,
  blockedRpcCalls,
  innerRawBytes,
  executedInnerCalls,
  sawStructuredInnerCall,
  mutatedWorkspace,
  observedTaint,
  onSpillObservation,
  takeHints,
  complete
}: RunCodeResultInput): ToolExecutionResult {
  const metrics: CodeModeMetrics = {
    runtimeKind,
    epochsRun: replayResult.epochsRun,
    rpcCalls: replayResult.rpcCalls,
    liveRpcCalls: replayResult.liveRpcCalls,
    replayedRpcCalls: replayResult.replayedRpcCalls,
    blockedRpcCalls,
    durationMs: replayResult.durationMs,
    consoleBytes: Buffer.byteLength(replayResult.consoleOutput),
    consoleTruncated: replayResult.consoleTruncated,
    rawResultBytes: innerRawBytes,
    selectedResultBytes: 0
  }

  if (!replayResult.ok) {
    const errorText = replayResult.error ?? 'RunCode execution failed.'
    complete(metrics, errorText.slice(0, 2048))
    const hints = takeHints()
    const failureSections: string[] = [errorText]
    if (replayResult.consoleOutput.length > 0) {
      failureSections.push(
        `[Console output before failure]\n${sliceUtf8Start(replayResult.consoleOutput, 2048)}`
      )
    }
    if (executedInnerCalls.length > 0) {
      failureSections.push(formatExecutedCallsReceipt(executedInnerCalls))
    }
    const failureBaseText = failureSections.join('\n\n')
    const collectedHints = collectHints(hints, failureBaseText, sawStructuredInnerCall)
    if (collectedHints.length > 0) {
      failureSections.push(collectedHints.join('\n'))
    }
    const withFailureContext = failureSections.join('\n\n')
    const failureDetails: JsonObject = {
      ...metrics,
      innerRawBytes,
      returnedBytes: 0,
      estimatedTokensSaved: 0,
      mutatedWorkspace,
      phase: replayResult.phase,
      taint: observedTaint
    }
    if (replayResult.errorKind !== undefined) {
      failureDetails.errorKind = replayResult.errorKind
    }
    throw new ToolExecutionFailureError(withFailureContext, {
      errorKind: replayResult.errorKind === 'denied' ? 'denied' : 'execution',
      details: failureDetails
    })
  }

  const hints = takeHints()
  const base = combineRunCodeOutputs(replayResult.consoleOutput, replayResult.value)
  const collectedHints = collectHints(hints, base, sawStructuredInnerCall)
  const combinedOutput = [base, ...collectedHints].filter(Boolean).join('\n')
  const finalized = finalizeRunCodeOutput(
    combinedOutput,
    onSpillObservation,
    collectedHints.length === 0 && !replayResult.consoleOutput ? replayResult.value : undefined
  )
  const returnedBytes = Buffer.byteLength(finalized.output, 'utf8')
  const rawCombinedBytes = Buffer.byteLength(combinedOutput, 'utf8')
  const totalRawObservedBytes = Math.max(innerRawBytes, rawCombinedBytes)
  const estimatedTokensSaved = Math.max(0, Math.round((totalRawObservedBytes - returnedBytes) / 4))

  const protocolMetrics: CodeModeMetrics = {
    ...metrics,
    rawResultBytes: totalRawObservedBytes,
    selectedResultBytes: returnedBytes
  }
  if (finalized.spillHandle !== undefined) protocolMetrics.spillHandle = finalized.spillHandle
  complete(protocolMetrics)
  const extendedMetrics: JsonObject = {
    ...protocolMetrics,
    innerRawBytes,
    returnedBytes,
    estimatedTokensSaved
  }
  const structuredContent: JsonObject = {
    consoleOutput: replayResult.consoleOutput,
    mutatedWorkspace,
    metrics: extendedMetrics
  }
  if (replayResult.value !== undefined) {
    structuredContent.value = replayResult.value
  }
  if (finalized.spillHandle !== undefined) {
    structuredContent.spillHandle = finalized.spillHandle
  }

  const details: JsonObject = {
    ...extendedMetrics,
    mutatedWorkspace,
    phase: replayResult.phase,
    taint: observedTaint
  }

  return { output: finalized.output, details, structuredContent }
}

export {
  buildRunCodeResult,
  type ExecutedInnerCallEntry,
  type RunCodeOutput,
  RunCodeOutputSchema,
  type RunCodeSpillResult,
  type SpillObservation
}
