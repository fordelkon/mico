import type { JsonObject, JsonValue } from '@mico/ai-providers'

import {
  type CodeModeExecutionLimits,
  type CodeModeSandboxExecutor,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  executeWithApprovalReplay,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor
} from '../../../governance/sandbox/code-mode'
import { defineAgentTool, ToolExecutionFailureError } from '../../contract'
import type { ProgramTaintSummary } from '../tool-program'
import { createCodeProgramBridge } from './bridge'
import {
  type BoundedCodeProgramOutput,
  CODE_PROGRAM_SPILL_HANDLE_PATTERN,
  CodeProgramInputSchema,
  type CodeProgramToolOptions,
  MAX_CODE_PROGRAM_RESULT_BYTES
} from './types'

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

function deduplicateHints(hints: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const hint of hints) {
    const trimmed = hint.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  return unique
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function formatReturnValue(value: JsonValue): string {
  if (isJsonString(value)) {
    return value
  }
  return JSON.stringify(value, null, 2)
}

function combineCodeOutputs(consoleOutput: string, returnValue: JsonValue | undefined): string {
  const hasConsole = consoleOutput.length > 0
  const hasReturn = returnValue !== undefined
  if (!hasConsole && !hasReturn) return ''
  if (hasConsole && !hasReturn) return consoleOutput
  const formattedReturn = returnValue !== undefined ? formatReturnValue(returnValue) : ''
  if (!hasConsole) return formattedReturn
  return `${consoleOutput}\n\n[Return value]\n${formattedReturn}`
}

function finalizeCodeProgramOutput(
  combinedOutput: string,
  hints: readonly string[],
  onSpillObservation: CodeProgramToolOptions['onSpillObservation']
): BoundedCodeProgramOutput {
  const uniqueHints = deduplicateHints(hints)
  const hintBlock = uniqueHints.length > 0 ? uniqueHints.join('\n') : ''
  const withHints =
    hintBlock.length === 0
      ? combinedOutput
      : combinedOutput.length === 0
        ? hintBlock
        : `${combinedOutput}\n${hintBlock}`

  if (Buffer.byteLength(withHints, 'utf8') <= MAX_CODE_PROGRAM_RESULT_BYTES) {
    return { output: withHints }
  }

  let spillHandle: string | undefined
  if (onSpillObservation !== undefined) {
    const spilled = onSpillObservation(combinedOutput)
    const candidate = spilled?.handle.trim()
    if (candidate !== undefined && CODE_PROGRAM_SPILL_HANDLE_PATTERN.test(candidate)) {
      spillHandle = candidate
    }
  }

  const truncationNote =
    spillHandle !== undefined
      ? `\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${spillHandle}") to inspect omitted sections.]`
      : '\n[Result truncated at 16 KiB. Narrow the printed or returned output to see more.]'

  const hintSuffix = hintBlock.length > 0 ? `\n${hintBlock}` : ''
  const fullSuffix =
    hintSuffix.length > 0 &&
    Buffer.byteLength(truncationNote, 'utf8') + Buffer.byteLength(hintSuffix, 'utf8') <=
      MAX_CODE_PROGRAM_RESULT_BYTES / 2
      ? `${truncationNote}${hintSuffix}`
      : truncationNote

  const prefixBudget = Math.max(
    0,
    MAX_CODE_PROGRAM_RESULT_BYTES - Buffer.byteLength(fullSuffix, 'utf8')
  )
  const bounded = sliceUtf8Prefix(combinedOutput, prefixBudget) + fullSuffix
  if (spillHandle !== undefined) {
    return { output: bounded, spillHandle }
  }
  return { output: bounded }
}

function createCodeProgramTool(options: CodeProgramToolOptions) {
  const executor: CodeModeSandboxExecutor = options.executor ?? new QuickJsWasmCodeExecutor()

  return defineAgentTool({
    name: 'RunCodeProgram',
    description: `Each invocation runs in a fresh isolated QuickJS-WASM sandbox with no filesystem/network/env access; variables do not persist across calls. Execute JavaScript (supporting top-level await, return, and console.log) to filter, join, or aggregate read-only data locally before returning up to 16 KiB inline (larger outputs spill to CAS with a 24-hex ReadToolResult handle). Available async host APIs: ws.read(args), ws.glob(args), ws.grep(args), obs.search(query, limit?), obs.readLines(handle, start, end), obs.regex(handle, pattern), mem.search(args), skills.search(args), mcp.search(args), and mcp.call(serverId, tool, args) (verified read-only idempotent MCP tools only; open-world calls are blocked once Lethal Trifecta taint is active). Default timeout is ${DEFAULT_CODE_MODE_TIMEOUT_MS}ms (max ${MAX_CODE_MODE_TIMEOUT_MS}ms).`,
    promptSnippet:
      'Run a stateless QuickJS-WASM JavaScript program over read-only ws/obs/mem/skills/mcp host APIs to transform and filter large observations locally within one round-trip.',
    promptGuidelines: [
      'Each RunCodeProgram call executes in a fresh isolated QuickJS-WASM sandbox; never assume variables, helpers, or state persist from an earlier RunCodeProgram call.',
      'Use RunCodeProgram when you need programmatic loops, JSON parsing, cross-file joins, or iterative inspection over CAS TurnObservations (obs.search, obs.readLines, obs.regex) that exceed RunToolProgram declarative select filters.',
      'Return only compact summaries or structured findings from RunCodeProgram (inline cap 16 KiB; excess spills to CAS as a ReadToolResult handle).'
    ],
    inputSchema: CodeProgramInputSchema,
    operation: () => ({ kind: 'read-only' }),
    isConcurrencySafe: () => true,
    async execute({ code, timeoutMs }, context) {
      const { signal, toolCallId } = context
      const readRegistry = options.createReadRegistry(toolCallId)
      const bridge = createCodeProgramBridge(context.cwd, readRegistry, options)

      let hintsDrained = false
      let taintReported = false

      const reportObservedTaint = (): ProgramTaintSummary => {
        const summary = bridge.getTaintSummary()
        if (!taintReported) {
          taintReported = true
          options.onTaintObserved?.(summary)
        }
        return summary
      }

      const limits: CodeModeExecutionLimits = {
        ...options.limits,
        timeoutMs: timeoutMs ?? options.limits?.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS
      }

      try {
        let replayMetadata:
          | {
              readonly replayPhase: string
              readonly replayEpochs: number
              readonly liveRpcCalls: number
              readonly replayedRpcCalls: number
            }
          | undefined

        const execResult =
          options.approvalReplay !== undefined
            ? await (async () => {
                const currentTaint = bridge.getTaintSummary()
                const replayResult = await executeWithApprovalReplay(
                  code,
                  executor,
                  bridge.createReplayBridge(),
                  {
                    limits,
                    signal,
                    replayLog: options.approvalReplay?.replayLog,
                    maxEpochs: options.approvalReplay?.maxEpochs,
                    deterministic: options.approvalReplay?.deterministic,
                    initialTaint: {
                      privateRead: currentTaint.privateDataRead,
                      untrustedIngested: currentTaint.untrustedExternalIngested
                    },
                    requestStepApproval: options.approvalReplay?.requestStepApproval
                  }
                )
                // Monotonic taint sync back from cm_log into outer tool invocation state.
                bridge.syncReplayTaint(replayResult.log.taint)
                replayMetadata = {
                  replayPhase: replayResult.phase,
                  replayEpochs: replayResult.epochsRun,
                  liveRpcCalls: replayResult.liveRpcCalls,
                  replayedRpcCalls: replayResult.replayedRpcCalls
                }
                return replayResult
              })()
            : await executor.execute(code, bridge.hostBridge, limits, signal)
        if (signal.aborted) signal.throwIfAborted()

        const taintSummary = reportObservedTaint()

        if (!execResult.ok) {
          const failureDetails: JsonObject = {
            runtimeKind: executor.runtimeKind,
            rpcCalls: execResult.rpcCalls,
            durationMs: execResult.durationMs,
            consoleTruncated: execResult.consoleTruncated,
            blockedRpcCalls: bridge.getBlockedRpcCalls(),
            taintSummary
          }
          if (execResult.errorKind !== undefined) {
            failureDetails.errorKind = execResult.errorKind
          }
          if (replayMetadata !== undefined) {
            failureDetails.replayPhase = replayMetadata.replayPhase
            failureDetails.replayEpochs = replayMetadata.replayEpochs
            failureDetails.liveRpcCalls = replayMetadata.liveRpcCalls
            failureDetails.replayedRpcCalls = replayMetadata.replayedRpcCalls
          }
          const baseMessage = execResult.error ?? 'Code program execution failed.'
          const withConsole =
            execResult.consoleOutput.length > 0
              ? `${baseMessage}\n\n[Console output before failure]\n${sliceUtf8Prefix(execResult.consoleOutput, 2048)}`
              : baseMessage
          throw new ToolExecutionFailureError(withConsole, {
            errorKind: execResult.errorKind === 'denied' ? 'denied' : 'execution',
            details: failureDetails
          })
        }

        const combinedOutput = combineCodeOutputs(execResult.consoleOutput, execResult.value)
        hintsDrained = true
        const collectedHints = options.drainCollectedHints?.(toolCallId) ?? []
        const finalized = finalizeCodeProgramOutput(
          combinedOutput,
          collectedHints,
          options.onSpillObservation
        )

        const details: JsonObject = {
          runtimeKind: executor.runtimeKind,
          rpcCalls: execResult.rpcCalls,
          durationMs: execResult.durationMs,
          consoleTruncated: execResult.consoleTruncated,
          blockedRpcCalls: bridge.getBlockedRpcCalls(),
          rawBytes: Buffer.byteLength(combinedOutput, 'utf8'),
          selectedBytes: Buffer.byteLength(finalized.output),
          taintSummary
        }
        if (finalized.spillHandle !== undefined) {
          details.spillHandle = finalized.spillHandle
        }
        if (replayMetadata !== undefined) {
          details.replayPhase = replayMetadata.replayPhase
          details.replayEpochs = replayMetadata.replayEpochs
          details.liveRpcCalls = replayMetadata.liveRpcCalls
          details.replayedRpcCalls = replayMetadata.replayedRpcCalls
        }

        return {
          output: finalized.output,
          details
        }
      } finally {
        if (!taintReported && bridge.hasObservedTaint()) {
          try {
            reportObservedTaint()
          } catch {
            // Cleanup taint synchronization must not mask execution errors.
          }
        }
        if (!hintsDrained && options.drainCollectedHints !== undefined) {
          try {
            options.drainCollectedHints(toolCallId)
          } catch {
            // Cleanup hint drain is best-effort and must not mask execution errors.
          }
        }
      }
    }
  })
}

export { createCodeProgramTool }
