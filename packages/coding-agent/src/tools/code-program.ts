import { randomUUID } from 'node:crypto'
import { toolRequestKey } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

import {
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor,
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor
} from '../sandbox/code-mode-executor'
import { defineAgentTool, ToolExecutionFailureError, type ToolInput } from './contract'
import type { ToolRegistry } from './registry'
import type { McpToolClassification, ProgramTaintSummary } from './tool-program'

const MAX_CODE_PROGRAM_CHARS = 16_384
const MAX_CODE_PROGRAM_RESULT_BYTES = 16 * 1024
const CODE_PROGRAM_SPILL_HANDLE_PATTERN = /^[a-f0-9]{24}$/
const MAX_OBS_SEARCH_LIMIT = 20

const JsonValueSchema = z.json()

const CodeProgramInputSchema = z.strictObject({
  code: z.string().min(1).max(MAX_CODE_PROGRAM_CHARS),
  timeoutMs: z.number().int().min(100).max(MAX_CODE_MODE_TIMEOUT_MS).optional()
})

type CodeProgramInput = z.infer<typeof CodeProgramInputSchema>

type CodeProgramSpillResult = {
  readonly handle: string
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
}

type BoundedCodeProgramOutput = {
  readonly output: string
  readonly spillHandle?: string
}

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

function tryParseJson(text: string): JsonValue {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(trimmed))
    return parsed.success ? parsed.data : text
  } catch {
    return text
  }
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

function isReadOnlyIdempotentMcp(classification: McpToolClassification): boolean {
  return classification.readOnly === true && classification.idempotent === true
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

function createKeySerializer() {
  const tails = new Map<string, Promise<void>>()

  async function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(key)
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous ? previous.then(() => current) : current
    tails.set(key, tail)
    if (previous !== undefined) await previous
    try {
      return await task()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }

  return { serialize }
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
      const keySerializer = createKeySerializer()

      const initialTaint = options.getInitialTaint?.()
      let privateDataRead = initialTaint?.privateDataRead === true
      let untrustedExternalIngested = initialTaint?.untrustedExternalIngested === true
      let blockedRpcCalls = 0
      let hintsDrained = false
      let taintReported = false

      const reportObservedTaint = (): ProgramTaintSummary => {
        const summary: ProgramTaintSummary = {
          privateDataRead,
          untrustedExternalIngested
        }
        if (!taintReported) {
          taintReported = true
          options.onTaintObserved?.(summary)
        }
        return summary
      }

      const executeRegistryTool = async (
        toolName: string,
        input: ToolInput,
        rpcSignal: AbortSignal
      ): Promise<string> => {
        const key = toolRequestKey(toolName, input)
        return keySerializer.serialize(key, async () => {
          rpcSignal.throwIfAborted()
          const { result } = await readRegistry.execute(
            {
              toolName,
              toolCallId: randomUUID(),
              input
            },
            rpcSignal
          )
          if (result.isError) {
            throw new Error(result.output)
          }
          return result.output
        })
      }

      const hostBridge: CodeModeHostBridge = {
        async invoke(request: CodeModeRpcRequest, rpcSignal: AbortSignal): Promise<JsonValue> {
          if (request.namespace === 'ws') {
            const toolName =
              request.method === 'read' ? 'Read' : request.method === 'glob' ? 'Glob' : 'Grep'
            const output = await executeRegistryTool(toolName, request.args, rpcSignal)
            if (toolName === 'Read' || toolName === 'Grep') {
              privateDataRead = true
            }
            return output
          }

          if (request.namespace === 'obs') {
            if (request.method === 'search') {
              const requestedLimit = request.limit
              const input: ToolInput = { query: request.query }
              if (requestedLimit !== undefined) {
                input.limit = Math.max(2, Math.min(MAX_OBS_SEARCH_LIMIT, requestedLimit))
              }
              const output = await executeRegistryTool('ReadToolResult', input, rpcSignal)
              privateDataRead = true
              const parsed = tryParseJson(output)
              if (requestedLimit === 1 && isJsonObject(parsed) && Array.isArray(parsed.hits)) {
                return { ...parsed, hits: parsed.hits.slice(0, 1) }
              }
              return parsed
            }
            if (request.method === 'readLines') {
              const output = await executeRegistryTool(
                'ReadToolResult',
                {
                  handle: request.handle,
                  lineStart: request.start,
                  lineEnd: request.end
                },
                rpcSignal
              )
              privateDataRead = true
              return tryParseJson(output)
            }
            const output = await executeRegistryTool(
              'ReadToolResult',
              {
                handle: request.handle,
                regex: request.pattern
              },
              rpcSignal
            )
            privateDataRead = true
            return tryParseJson(output)
          }

          if (request.namespace === 'mem') {
            const output = await executeRegistryTool('SearchMemory', request.args, rpcSignal)
            privateDataRead = true
            return tryParseJson(output)
          }

          if (request.namespace === 'skills') {
            const output = await executeRegistryTool('SearchSkills', request.args, rpcSignal)
            return tryParseJson(output)
          }

          if (request.method === 'search') {
            const output = await executeRegistryTool('SearchMcpTools', request.args, rpcSignal)
            return tryParseJson(output)
          }

          // mcp.call(serverId, tool, args): strict read-only/idempotent gate + in-sandbox Lethal Trifecta hard block.
          if (options.classifyMcpTool === undefined) {
            blockedRpcCalls += 1
            throw new Error(
              'MCP policy block: mcp.call is disallowed because no read-only MCP tool classifier is configured.'
            )
          }
          const classification = options.classifyMcpTool(request.serverId, request.tool)
          if (classification === undefined) {
            blockedRpcCalls += 1
            throw new Error(
              `MCP policy block: unknown MCP tool "${request.tool}" on server "${request.serverId}". Only verified read-only, idempotent MCP tools are allowed in RunCodeProgram.`
            )
          }
          if (!isReadOnlyIdempotentMcp(classification)) {
            blockedRpcCalls += 1
            throw new Error(
              `MCP policy block: MCP tool "${request.tool}" is not read-only and idempotent (readOnly=${String(classification.readOnly)}, idempotent=${String(classification.idempotent)}).`
            )
          }

          const isOpenWorld = classification.openWorld !== false
          if (isOpenWorld && privateDataRead && untrustedExternalIngested) {
            blockedRpcCalls += 1
            throw new Error(
              `IFC taint block: open-world mcp.call "${request.tool}" is blocked because this session has both read private local data and ingested untrusted external data (Lethal Trifecta exfiltration prevention).`
            )
          }

          const output = await executeRegistryTool(
            'CallMcpTool',
            {
              serverId: request.serverId,
              tool: request.tool,
              arguments: request.args
            },
            rpcSignal
          )
          if (isOpenWorld) {
            untrustedExternalIngested = true
          } else {
            privateDataRead = true
          }
          return tryParseJson(output)
        }
      }

      const limits: CodeModeExecutionLimits = {
        ...options.limits,
        timeoutMs: timeoutMs ?? options.limits?.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS
      }

      try {
        const execResult = await executor.execute(code, hostBridge, limits, signal)
        if (signal.aborted) signal.throwIfAborted()

        const taintSummary = reportObservedTaint()

        if (!execResult.ok) {
          const failureDetails: JsonObject = {
            runtimeKind: executor.runtimeKind,
            rpcCalls: execResult.rpcCalls,
            durationMs: execResult.durationMs,
            consoleTruncated: execResult.consoleTruncated,
            blockedRpcCalls,
            taintSummary
          }
          if (execResult.errorKind !== undefined) {
            failureDetails.errorKind = execResult.errorKind
          }
          const baseMessage = execResult.error ?? 'Code program execution failed.'
          const withConsole =
            execResult.consoleOutput.length > 0
              ? `${baseMessage}\n\n[Console output before failure]\n${sliceUtf8Prefix(execResult.consoleOutput, 2048)}`
              : baseMessage
          throw new ToolExecutionFailureError(withConsole, {
            errorKind: 'execution',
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
          blockedRpcCalls,
          rawBytes: Buffer.byteLength(combinedOutput, 'utf8'),
          selectedBytes: Buffer.byteLength(finalized.output, 'utf8'),
          taintSummary
        }
        if (finalized.spillHandle !== undefined) {
          details.spillHandle = finalized.spillHandle
        }

        return {
          output: finalized.output,
          details
        }
      } finally {
        if (!taintReported && (privateDataRead || untrustedExternalIngested)) {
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

export {
  CodeProgramInputSchema,
  createCodeProgramTool,
  MAX_CODE_PROGRAM_CHARS,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  type CodeProgramInput,
  type CodeProgramSpillResult,
  type CodeProgramToolOptions
}
