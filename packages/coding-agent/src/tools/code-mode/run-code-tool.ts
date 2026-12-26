import { randomUUID } from 'node:crypto'
import type { TelemetryContext } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type {
  CodeModeExecutionEvent,
  CodeModeInnerCallRecord,
  CodeModeMetrics,
  CodeModeNamespace,
  SendAgentInput,
  StopAgentInput,
  WaitAgentsInput
} from '@mico/protocol'
import {
  CodeModeInputSchema,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  SendAgentInputSchema,
  SpawnAgentInputSchema,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import {
  evaluateIfcSinkPolicy,
  observeIfcTaintUpdate,
  type IfcTaintFlags
} from '../../governance/policy/ifc-sink-policy'
import {
  type CodeModeDeterministicConfig,
  type CodeModeExecutionLimits,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  type CodeModeReplayLog,
  type CodeModeSandboxExecutor,
  type CodeModeStepApprovalOutcome,
  type CodeModeUnifiedRpcRequest,
  createCodeModeReplayLog,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  executeWithApprovalReplay,
  generateCodeModeSdk,
  MAX_CODE_MODE_TIMEOUT_MS,
  normalizeRequestAsJson,
  renderSingleToolDeclaration,
  stripCodeModeTypeScript,
  WorkerQuickJsCodeExecutor
} from '../../governance/sandbox/code-mode'
import type { SandboxPosture } from '../../governance/sandbox/sandbox-posture'
import { isReadOnlyBashCommand } from '../../governance/shell'
import type {
  CodeModeApprovalPreflight,
  CodeModeReplayStorePort,
  CodeModeStoredReplayRecord,
  CodeModeStorePort,
  CodeModeToolDescriptor,
  CodeModeToolSearchOptions,
  NestedToolCallRunner
} from '../../ports/code-mode'
import type {
  AgentOrchestrationPort,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentSendResult,
  SubagentSpawnResult,
  SubagentStopResult,
  SubagentWaitResult
} from '../../ports/subagent-orchestrator'
import type { ListSubagentRunsFilter } from '../../ports/subagent-run-store'
import type { SubagentRunRecord } from '@mico/protocol'
import {
  defineAgentTool,
  ToolExecutionFailureError,
  ToolValidationError,
  type AgentTool
} from '../contract'

const SPILL_HANDLE_PATTERN = /^[a-f0-9]{24}$/
const JsonValueSchema = z.json()
const NonEmptyStringSchema = z.string().min(1)
const OptionalBooleanSchema = z.boolean().optional()
const OptionalPositiveIntSchema = z.number().int().positive().optional()
const NamespaceSchema = z
  .enum(['tools', 'ws', 'obs', 'mem', 'skills', 'mcp', 'agents', 'tasks', 'store'])
  .optional()
const StopModeSchema = z.enum(['wrap_up', 'abort']).optional()

type RunCodeInput = z.infer<typeof CodeModeInputSchema>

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

type RunCodeApprovalRequest = {
  readonly step: CodeModePendingApprovalStep<CodeModeUnifiedRpcRequest>
  readonly preflight?: Extract<CodeModeApprovalPreflight, { readonly status: 'needs_approval' }>
  readonly hardline?: boolean
}

type RunCodeToolOptions = {
  readonly runner: NestedToolCallRunner
  readonly executor?: CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest>
  readonly store?: CodeModeStorePort
  readonly replayStore?: CodeModeReplayStorePort
  readonly agents?: AgentOrchestrationPort
  readonly hasMcpTools?: boolean
  readonly sandboxPosture?: SandboxPosture
  readonly telemetry?: TelemetryContext
  readonly limits?: CodeModeExecutionLimits
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly replayLog?: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
  readonly getInitialTaint?: () => Partial<IfcTaintFlags> | undefined
  readonly onTaintObserved?: (taint: IfcTaintFlags) => void
  readonly onSpillObservation?: (fullOutput: string) => RunCodeSpillResult | undefined
  readonly drainCollectedHints?: (parentToolCallId: string) => readonly string[]
  readonly onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  readonly requestStepApproval?: (
    request: RunCodeApprovalRequest,
    signal: AbortSignal
  ) => Promise<CodeModeStepApprovalOutcome>
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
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

function formatReturnValue(value: JsonValue): string {
  if (isJsonString(value)) return value
  return JSON.stringify(value, null, 2)
}

function combineRunCodeOutputs(consoleOutput: string, returnValue: JsonValue | undefined): string {
  const hasConsole = consoleOutput.length > 0
  const hasReturn = returnValue !== undefined
  if (!hasConsole && !hasReturn) return ''
  if (hasConsole && !hasReturn) return consoleOutput
  const formattedReturn = returnValue !== undefined ? formatReturnValue(returnValue) : ''
  if (!hasConsole) return formattedReturn
  return `${consoleOutput}\n\n[Return value]\n${formattedReturn}`
}

type FinalizedRunCodeOutput = {
  readonly output: string
  readonly spillHandle?: string
}

type RpcNamespaceAndMethod = {
  readonly namespace: CodeModeNamespace
  readonly method: string
  readonly toolName: string
}

type MutableReplayTaintUpdate = {
  privateRead?: boolean
  untrustedIngested?: boolean
}

type MutableRunCodeApprovalRequest = {
  step: CodeModePendingApprovalStep<CodeModeUnifiedRpcRequest>
  preflight?: Extract<CodeModeApprovalPreflight, { readonly status: 'needs_approval' }>
  hardline?: boolean
}

function finalizeRunCodeOutput(
  combinedOutput: string,
  onSpillObservation: RunCodeToolOptions['onSpillObservation']
): FinalizedRunCodeOutput {
  if (Buffer.byteLength(combinedOutput, 'utf8') <= MAX_CODE_PROGRAM_RESULT_BYTES) {
    return { output: combinedOutput }
  }
  let spillHandle: string | undefined
  if (onSpillObservation !== undefined) {
    const spilled = onSpillObservation(combinedOutput)
    const candidate = spilled?.handle.trim()
    if (candidate !== undefined && SPILL_HANDLE_PATTERN.test(candidate)) {
      spillHandle = candidate
    }
  }
  const suffix =
    spillHandle !== undefined
      ? `\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${spillHandle}") to inspect omitted sections.]`
      : '\n[Result truncated at 16 KiB. Narrow the printed or returned output to see more.]'
  const prefixBudget = Math.max(
    0,
    MAX_CODE_PROGRAM_RESULT_BYTES - Buffer.byteLength(suffix, 'utf8')
  )
  const bounded = sliceUtf8Prefix(combinedOutput, prefixBudget) + suffix
  if (spillHandle !== undefined) return { output: bounded, spillHandle }
  return { output: bounded }
}

function emitSafeCodeModeEvent(
  sink: ((event: CodeModeExecutionEvent) => void) | undefined,
  event: CodeModeExecutionEvent
): void {
  if (!sink) return
  try {
    sink(event)
  } catch {
    // Telemetry and UI event observers must never break execution.
  }
}

function resolveToolDescriptorForCall(
  descriptors: readonly CodeModeToolDescriptor[],
  toolName: string,
  args: JsonObject
): CodeModeToolDescriptor | undefined {
  if (toolName === 'CallMcpTool') {
    const serverId = NonEmptyStringSchema.safeParse(args.serverId)
    const mcpTool = NonEmptyStringSchema.safeParse(args.tool)
    if (serverId.success && mcpTool.success) {
      return descriptors.find(
        (item) =>
          item.mcp !== undefined &&
          item.mcp.serverId === serverId.data &&
          item.mcp.toolName === mcpTool.data
      )
    }
  }
  return descriptors.find((item) => item.name === toolName)
}

function extractRequiredParamNames(inputSchema: JsonObject): string[] | undefined {
  const parsed = z.array(z.string().min(1)).safeParse(inputSchema.required)
  if (!parsed.success || parsed.data.length === 0) return undefined
  return parsed.data
}

type AgentRpcResponse =
  | SubagentSpawnResult
  | SubagentSendResult
  | SubagentWaitResult
  | SubagentStopResult
  | readonly SubagentRunRecord[]

function toJsonValueSafe(value: AgentRpcResponse): JsonValue {
  return JsonValueSchema.parse(JSON.parse(JSON.stringify(value)))
}

async function dispatchAgentRpc(
  agents: AgentOrchestrationPort | undefined,
  op: 'spawn' | 'send' | 'wait' | 'stop' | 'list',
  args: JsonObject,
  parentToolCallId: string,
  signal: AbortSignal
): Promise<JsonValue> {
  if (agents === undefined) {
    throw new Error('Subagent orchestration (`agents.*`) is not enabled for this RunCode session.')
  }
  const callContext = { parentToolCallId, signal }
  if (op === 'spawn') {
    const candidate: JsonObject = {
      role: args.role ?? '',
      task: args.task ?? ''
    }
    if (args.background !== undefined) candidate.background = args.background
    if (args.ownedPaths !== undefined) candidate.ownedPaths = args.ownedPaths
    if (args.contextMode !== undefined) candidate.contextMode = args.contextMode
    if (args.isolation !== undefined) candidate.isolation = args.isolation
    if (args.maxSteps !== undefined) candidate.maxSteps = args.maxSteps
    if (args.timeoutMs !== undefined) candidate.timeoutMs = args.timeoutMs
    const parsedBase = SpawnAgentInputSchema.safeParse(candidate)
    if (!parsedBase.success) {
      throw new Error(
        `Invalid agents.spawn arguments: ${parsedBase.error.issues.map((issue) => issue.message).join('; ')}`
      )
    }
    const spawnReq: SpawnAgentRequest =
      args.runInBackground === true
        ? { ...parsedBase.data, runInBackground: true }
        : parsedBase.data
    const res = await agents.spawn(spawnReq, callContext)
    return toJsonValueSafe(res)
  }
  if (op === 'send') {
    const parsed = SendAgentInputSchema.safeParse(args)
    if (!parsed.success) {
      throw new Error(
        `Invalid agents.send arguments: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`
      )
    }
    const input: SendAgentInput = parsed.data
    const res = await agents.send(input, callContext)
    return toJsonValueSafe(res)
  }
  if (op === 'wait') {
    const parsed = WaitAgentsInputSchema.safeParse(args)
    if (!parsed.success) {
      throw new Error(
        `Invalid agents.wait arguments: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`
      )
    }
    const input: WaitAgentsInput = parsed.data
    const res = await agents.wait(input, callContext)
    return toJsonValueSafe(res)
  }
  if (op === 'stop') {
    const candidate: JsonObject = { runId: args.runId ?? '' }
    if (args.reason !== undefined) candidate.reason = args.reason
    const parsed = StopAgentInputSchema.safeParse(candidate)
    if (!parsed.success) {
      throw new Error(
        `Invalid agents.stop arguments: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`
      )
    }
    const modeParsed = StopModeSchema.safeParse(args.mode)
    const baseStop: StopAgentInput = parsed.data
    const stopReq: StopAgentRequest =
      modeParsed.success && modeParsed.data !== undefined
        ? { ...baseStop, mode: modeParsed.data }
        : baseStop
    const res = await agents.stop(stopReq, callContext)
    return toJsonValueSafe(res)
  }
  const filter: ListSubagentRunsFilter = {}
  const parsedRuns = await agents.list(filter)
  return toJsonValueSafe(parsedRuns)
}

function getRpcNamespaceAndMethod(request: CodeModeUnifiedRpcRequest): RpcNamespaceAndMethod {
  if (request.kind === 'tool') {
    return {
      namespace: request.namespace ?? 'tools',
      method: request.method ?? request.toolName,
      toolName: request.toolName
    }
  }
  if (request.kind === 'agent') {
    return { namespace: 'agents', method: request.op, toolName: `agents.${request.op}` }
  }
  if (request.kind === 'store') {
    return { namespace: 'store', method: request.op, toolName: `store.${request.op}` }
  }
  return { namespace: 'tools', method: request.op, toolName: request.op }
}

function didToolCallMutateWorkspace(toolName: string, args: JsonObject): boolean {
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'ApplyEditPlan') {
    return true
  }
  if (toolName === 'Bash') {
    const parsed = NonEmptyStringSchema.safeParse(args.command)
    return !parsed.success || !isReadOnlyBashCommand(parsed.data)
  }
  return false
}

function didAgentCallMutateWorkspace(
  op: 'spawn' | 'send' | 'wait' | 'stop' | 'list',
  args: JsonObject
): boolean {
  if (op !== 'spawn') return false
  const roleParsed = NonEmptyStringSchema.safeParse(args.role)
  if (roleParsed.success && roleParsed.data === 'coder') return true
  return Array.isArray(args.ownedPaths) && args.ownedPaths.length > 0
}

function toStoredReplayRecord(
  runId: string,
  log: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
): CodeModeStoredReplayRecord {
  return {
    runId,
    phase: log.phase,
    epoch: log.epoch,
    fingerprint: log.fingerprint,
    seed: log.deterministic.seed,
    baseEpochMs: log.deterministic.baseEpochMs,
    entries: log.entries.map((entry) => ({
      seq: entry.seq,
      requestDigest: entry.requestDigest,
      requestJson: normalizeRequestAsJson(entry.request),
      value: entry.value,
      isError: entry.isError
    })),
    taint: {
      privateRead: log.taint.privateRead,
      untrustedIngested: log.taint.untrustedIngested
    },
    updatedAt: Date.now()
  }
}

async function persistReplayRecordSafe(
  replayStore: CodeModeReplayStorePort | undefined,
  runId: string,
  log: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
): Promise<void> {
  if (replayStore === undefined) return
  try {
    await replayStore.save(toStoredReplayRecord(runId, log))
  } catch {
    // Replay persistence errors must not mask live tool results.
  }
}

function buildRunCodeDescription(hasMcpTools: boolean, hasAgents: boolean) {
  const namespaces = ['`tools.*`']
  const snippetSdks = ['tools']
  if (hasMcpTools) {
    namespaces.push('`mcp.<server>.*`')
    snippetSdks.push('mcp')
  }
  namespaces.push('`store.*`')
  snippetSdks.push('store')
  if (hasAgents) {
    namespaces.push('`agents.*`')
    snippetSdks.push('agents')
  }
  return {
    description: `Execute a TypeScript/JavaScript program inside an isolated QuickJS-WASM worker thread with typed 1:1 async SDK bindings (${namespaces.join(', ')}, plus \`api()\`, \`searchTools()\`, and \`describe()\`). Filter, join, and transform large outputs locally before returning up to 16 KiB inline (excess spills to CAS with a ReadToolResult handle). Every nested tool call passes through full permission preflight, sink-scoped IFC policy, and approval replay.`,
    promptSnippet: `Run a TypeScript/JavaScript program in an isolated QuickJS-WASM worker over typed ${snippetSdks.join('/')} SDKs to batch and filter large work locally.`,
    promptGuidelines: [
      hasMcpTools
        ? 'Use RunCode to chain multiple reads, searches, MCP queries, or data transformations in a single turn and return only concise structured results (<= 16 KiB inline).'
        : 'Use RunCode to chain multiple reads, searches, edits, or data transformations in a single turn and return only concise structured results (<= 16 KiB inline).',
      hasMcpTools
        ? 'Call api(), searchTools(), or describe() inside RunCode when inspecting unfamiliar tools or MCP schemas.'
        : 'Call api(), searchTools(), or describe() inside RunCode when inspecting unfamiliar tools.',
      'Code Mode strips TypeScript annotations without runtime emit: avoid `enum`, `namespace`, and constructor parameter properties.'
    ]
  }
}

/**
 * Unified `RunCode` Code Mode tool:
 * - Strips TypeScript annotations via Node's built-in `stripTypeScriptTypes` (zero deps).
 * - Generates 1:1 `.d.ts` + runtime manifest from `NestedToolCallRunner.listDescriptors()`.
 * - Executes inside an off-main-thread `WorkerQuickJsCodeExecutor` under `cm_log`
 *   Pause-Teardown-Replay with transactional `store` commit (`NoDirtyStoreOnPauseOrDeny`),
 *   sink-scoped IFC gating, `user_modified` approval replay, CAS 16 KiB spill, and live
 *   `CodeModeExecutionEvent` streaming.
 */
function createRunCodeTool(options: RunCodeToolOptions): AgentTool<RunCodeInput, RunCodeOutput> {
  const promptCopy = buildRunCodeDescription(
    options.hasMcpTools === true,
    options.agents !== undefined
  )
  return defineAgentTool({
    name: 'RunCode',
    description: promptCopy.description,
    promptSnippet: promptCopy.promptSnippet,
    promptGuidelines: promptCopy.promptGuidelines,
    inputSchema: CodeModeInputSchema,
    outputSchema: RunCodeOutputSchema,
    codeMode: { namespace: 'tools', method: 'runCode', hidden: true },
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async execute({ code, timeoutMs }, context) {
      context.signal.throwIfAborted()
      const { signal, toolCallId } = context

      const stripped = stripCodeModeTypeScript(code)
      if (!stripped.ok) {
        throw new ToolValidationError(stripped.error)
      }

      const rawDescriptors = await options.runner.listDescriptors()
      const descriptors = rawDescriptors.filter(
        (descriptor) => descriptor.hidden !== true && descriptor.name !== 'RunCode'
      )
      const sdk = generateCodeModeSdk(descriptors, {
        includeAgents: options.agents !== undefined,
        includeStore: options.store !== undefined,
        includeDiscovery: true
      })

      let currentEpoch = 1
      let innerRawBytes = 0
      let blockedRpcCalls = 0
      let mutatedWorkspace = false
      const pendingPreflights = new Map<
        number,
        {
          readonly preflight?: Extract<
            CodeModeApprovalPreflight,
            { readonly status: 'needs_approval' }
          >
          readonly hardline?: boolean
        }
      >()

      const executor: CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest> =
        options.executor ??
        new WorkerQuickJsCodeExecutor({
          manifest: sdk.manifest,
          onConsole: (entry) => {
            emitSafeCodeModeEvent(options.onCodeModeEvent, {
              type: 'console',
              toolCallId,
              epoch: currentEpoch,
              stream: entry.stream,
              chunk: sliceUtf8Prefix(entry.line, 16 * 1024),
              timestamp: Date.now()
            })
          }
        })

      const initial = options.getInitialTaint?.()
      const initialTaint = {
        privateRead: initial?.privateDataRead === true,
        untrustedIngested: initial?.untrustedExternalIngested === true
      }

      const bridge: CodeModeReplayBridge<CodeModeUnifiedRpcRequest> = {
        async needsApproval(request, replayCtx) {
          if (request.kind === 'discover' || request.kind === 'store') {
            return false
          }
          if (request.kind === 'agent') {
            return false
          }

          const descriptor = resolveToolDescriptorForCall(
            descriptors,
            request.toolName,
            request.args
          )
          const commandArg = NonEmptyStringSchema.safeParse(request.args.command)
          const enforcementArg = NonEmptyStringSchema.safeParse(request.args.enforcement)
          const ifcDecision = evaluateIfcSinkPolicy({
            taint: {
              privateDataRead: replayCtx.taint.privateRead,
              untrustedExternalIngested: replayCtx.taint.untrustedIngested
            },
            toolName: request.toolName,
            isOpenWorldMcp:
              descriptor?.mcp !== undefined ? descriptor.openWorld !== false : undefined,
            isReadOnlyMcp: descriptor?.mcp !== undefined ? descriptor.readOnly === true : undefined,
            command: commandArg.success ? commandArg.data : undefined,
            memoryEnforcement: enforcementArg.success ? enforcementArg.data : undefined,
            sandboxPosture: options.sandboxPosture
          })

          if (ifcDecision.decision === 'block') {
            blockedRpcCalls += 1
            throw new Error(ifcDecision.reason)
          }

          const preflight = await options.runner.preflight({
            parentToolCallId: toolCallId,
            toolName: request.toolName,
            input: request.args,
            signal,
            onOutputDelta: (delta) => {
              context.onOutputDelta?.({ stream: delta.stream, delta: delta.delta })
            },
            telemetry: options.telemetry,
            seq: replayCtx.seq,
            namespace: request.namespace,
            method: request.method
          })

          if (preflight.status === 'block') {
            blockedRpcCalls += 1
            throw new Error(preflight.reason)
          }

          if (ifcDecision.decision === 'ask') {
            pendingPreflights.set(replayCtx.seq, {
              preflight: preflight.status === 'needs_approval' ? preflight : undefined,
              hardline: ifcDecision.hardline
            })
            return { needsApproval: true, reason: ifcDecision.reason }
          }

          if (preflight.status === 'needs_approval') {
            pendingPreflights.set(replayCtx.seq, { preflight, hardline: false })
            return { needsApproval: true, reason: preflight.reason }
          }

          return false
        },

        classifyTaint(request) {
          if (request.kind !== 'tool') return undefined
          const descriptor = resolveToolDescriptorForCall(
            descriptors,
            request.toolName,
            request.args
          )
          const commandArg = NonEmptyStringSchema.safeParse(request.args.command)
          const observation = observeIfcTaintUpdate({
            toolName: request.toolName,
            isOpenWorldMcp:
              descriptor?.mcp !== undefined ? descriptor.openWorld !== false : undefined,
            isReadOnlyMcp: descriptor?.mcp !== undefined ? descriptor.readOnly === true : undefined,
            command: commandArg.success ? commandArg.data : undefined
          })
          const out: MutableReplayTaintUpdate = {}
          if (observation.privateDataRead) out.privateRead = true
          if (observation.untrustedExternalIngested) out.untrustedIngested = true
          return out
        },

        async invoke(request, rpcSignal, invokeContext) {
          const seq = invokeContext?.seq ?? 1
          const innerCallId = randomUUID()
          const startedAt = Date.now()
          const meta = getRpcNamespaceAndMethod(request)

          const emitInnerCall = (
            status: CodeModeInnerCallRecord['status'],
            extra?: { readonly error?: string; readonly durationMs?: number }
          ): void => {
            const record: CodeModeInnerCallRecord = {
              seq,
              toolCallId: innerCallId,
              namespace: meta.namespace,
              method: meta.method,
              toolName: meta.toolName,
              status,
              startedAt
            }
            if (extra?.durationMs !== undefined) {
              record.finishedAt = startedAt + extra.durationMs
              record.durationMs = extra.durationMs
            }
            if (extra?.error !== undefined) {
              record.error = extra.error.slice(0, 2048)
            }
            emitSafeCodeModeEvent(options.onCodeModeEvent, {
              type: 'inner_call',
              toolCallId,
              epoch: currentEpoch,
              call: record,
              timestamp: Date.now()
            })
          }

          emitInnerCall('running')

          try {
            if (request.kind === 'discover') {
              if (request.op === 'api') {
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return sdk.dts
              }
              if (request.op === 'searchTools') {
                const queryParsed = NonEmptyStringSchema.safeParse(request.args.query)
                const nsParsed = NamespaceSchema.safeParse(request.args.namespace)
                const serverParsed = NonEmptyStringSchema.safeParse(request.args.serverName)
                const readOnlyParsed = OptionalBooleanSchema.safeParse(request.args.readOnly)
                const limitParsed = OptionalPositiveIntSchema.safeParse(request.args.limit)
                const searchOpts: {
                  -readonly [K in keyof CodeModeToolSearchOptions]: CodeModeToolSearchOptions[K]
                } = {}
                if (nsParsed.success && nsParsed.data !== undefined) {
                  searchOpts.namespace = nsParsed.data
                }
                if (serverParsed.success) searchOpts.serverName = serverParsed.data
                if (readOnlyParsed.success && readOnlyParsed.data !== undefined) {
                  searchOpts.readOnly = readOnlyParsed.data
                }
                if (limitParsed.success && limitParsed.data !== undefined) {
                  searchOpts.limit = limitParsed.data
                }
                const matches = await options.runner.searchTools(
                  queryParsed.success ? queryParsed.data : undefined,
                  searchOpts
                )
                const summarized = matches.map((item) => {
                  const entry: JsonObject = {
                    name: item.name,
                    namespace: item.namespace,
                    method: item.method,
                    description: item.description
                  }
                  if (item.readOnly !== undefined) entry.readOnly = item.readOnly
                  if (item.openWorld !== undefined) entry.openWorld = item.openWorld
                  if (item.mcp?.serverName !== undefined) entry.serverName = item.mcp.serverName
                  const requiredParams = extractRequiredParamNames(item.inputSchema)
                  if (requiredParams !== undefined) entry.requiredParams = requiredParams
                  return entry
                })
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return summarized
              }

              const nameParsed = NonEmptyStringSchema.safeParse(request.args.name)
              if (!nameParsed.success) {
                throw new Error('describe(nameOrRef) requires a non-empty tool name or reference.')
              }
              const found = await options.runner.describeTool(nameParsed.data)
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              if (found === undefined) return null
              const described: JsonObject = {
                name: found.name,
                namespace: found.namespace,
                method: found.method,
                description: found.description,
                dts: renderSingleToolDeclaration(found),
                inputSchema: found.inputSchema
              }
              if (found.outputSchema !== undefined) described.outputSchema = found.outputSchema
              return described
            }

            if (request.kind === 'agent') {
              const agentResult = await dispatchAgentRpc(
                options.agents,
                request.op,
                request.args,
                toolCallId,
                rpcSignal
              )
              if (didAgentCallMutateWorkspace(request.op, request.args)) {
                mutatedWorkspace = true
              }
              innerRawBytes += Buffer.byteLength(JSON.stringify(agentResult), 'utf8')
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              return agentResult
            }

            if (request.kind === 'store') {
              throw new Error(
                'Branch store (`store.*`) is not configured for this RunCode session.'
              )
            }

            // request.kind === 'tool'
            let preApproved:
              | {
                  approved: true
                  modifiedInput?: JsonObject
                  sessionRule?: NonNullable<
                    NonNullable<typeof invokeContext>['preApproved']
                  >['sessionRule']
                  grant?: NonNullable<NonNullable<typeof invokeContext>['preApproved']>['grant']
                }
              | undefined
            if (invokeContext?.preApproved !== undefined) {
              preApproved = { approved: true }
              if (invokeContext.preApproved.modifiedInput !== undefined) {
                preApproved.modifiedInput = invokeContext.preApproved.modifiedInput
              }
              if (invokeContext.preApproved.sessionRule !== undefined) {
                preApproved.sessionRule = invokeContext.preApproved.sessionRule
              }
              if (invokeContext.preApproved.grant !== undefined) {
                preApproved.grant = invokeContext.preApproved.grant
              }
            }

            const nested = await options.runner.invoke({
              parentToolCallId: toolCallId,
              toolCallId: innerCallId,
              toolName: request.toolName,
              input: request.args,
              signal: rpcSignal,
              preApproved,
              telemetry: options.telemetry,
              seq,
              namespace: request.namespace,
              method: request.method
            })
            innerRawBytes += nested.rawBytes

            if (nested.isError) {
              const status: CodeModeInnerCallRecord['status'] =
                nested.errorKind === 'denied'
                  ? 'denied'
                  : nested.errorKind === 'blocked'
                    ? 'blocked'
                    : 'failed'
              emitInnerCall(status, { durationMs: nested.durationMs, error: nested.output })
              throw new Error(nested.output)
            }

            if (
              didToolCallMutateWorkspace(request.toolName, nested.effectiveInput ?? request.args)
            ) {
              mutatedWorkspace = true
            }

            emitInnerCall('completed', { durationMs: nested.durationMs })
            return nested.structuredContent !== undefined
              ? nested.structuredContent
              : tryParseJson(nested.output)
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Nested call failed.'
            emitInnerCall('failed', { durationMs: Date.now() - startedAt, error: msg })
            throw error
          }
        }
      }

      const effectiveTimeoutMs = Math.min(
        MAX_CODE_MODE_TIMEOUT_MS,
        timeoutMs ?? options.limits?.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS
      )
      const limits: CodeModeExecutionLimits = {
        ...options.limits,
        timeoutMs: effectiveTimeoutMs,
        sdkManifest: sdk.manifest
      }
      const replayLog =
        options.replayLog ??
        createCodeModeReplayLog<CodeModeUnifiedRpcRequest>({
          limits,
          runtimeKind: executor.runtimeKind,
          deterministic: options.deterministic,
          maxEpochs: options.maxEpochs,
          initialTaint
        })

      const replayResult = await executeWithApprovalReplay<CodeModeUnifiedRpcRequest>(
        stripped.jsCode,
        executor,
        bridge,
        {
          limits,
          signal,
          replayLog,
          maxEpochs: options.maxEpochs,
          deterministic: options.deterministic,
          initialTaint,
          store: options.store,
          hooks: {
            onEpochStart: (epoch, phase) => {
              currentEpoch = epoch
              emitSafeCodeModeEvent(options.onCodeModeEvent, {
                type: 'epoch_start',
                toolCallId,
                epoch,
                phase,
                timestamp: Date.now()
              })
            },
            onApprovalPaused: (step, epoch) => {
              const approvalId = randomUUID()
              const meta = getRpcNamespaceAndMethod(step.request)
              const pauseEvent: CodeModeExecutionEvent = {
                type: 'approval_paused',
                toolCallId,
                epoch,
                seq: step.seq,
                approvalId,
                toolName: meta.toolName,
                timestamp: Date.now()
              }
              if (step.reason !== undefined) {
                emitSafeCodeModeEvent(options.onCodeModeEvent, {
                  ...pauseEvent,
                  reason: step.reason.slice(0, 1000)
                })
              } else {
                emitSafeCodeModeEvent(options.onCodeModeEvent, pauseEvent)
              }
            },
            onRpcReplayed: (entry, epoch) => {
              const meta = getRpcNamespaceAndMethod(entry.request)
              emitSafeCodeModeEvent(options.onCodeModeEvent, {
                type: 'inner_call',
                toolCallId,
                epoch,
                call: {
                  seq: entry.seq,
                  toolCallId: `replay-${entry.seq}`,
                  namespace: meta.namespace,
                  method: meta.method,
                  toolName: meta.toolName,
                  status: 'replayed',
                  replayed: true,
                  startedAt: Date.now(),
                  durationMs: 0
                },
                timestamp: Date.now()
              })
            }
          },
          requestStepApproval:
            options.requestStepApproval !== undefined
              ? async (step, approvalSignal) => {
                  await persistReplayRecordSafe(options.replayStore, toolCallId, replayLog)
                  const meta = pendingPreflights.get(step.seq)
                  const req: MutableRunCodeApprovalRequest = { step }
                  if (meta?.preflight !== undefined) req.preflight = meta.preflight
                  if (meta?.hardline !== undefined) req.hardline = meta.hardline
                  return options.requestStepApproval!(req, approvalSignal)
                }
              : undefined
        }
      )

      await persistReplayRecordSafe(options.replayStore, toolCallId, replayResult.log)
      signal.throwIfAborted()

      const observedTaint: IfcTaintFlags = {
        privateDataRead: replayResult.log.taint.privateRead,
        untrustedExternalIngested: replayResult.log.taint.untrustedIngested
      }
      options.onTaintObserved?.(observedTaint)

      const consoleBytes = Buffer.byteLength(replayResult.consoleOutput, 'utf8')

      if (!replayResult.ok) {
        const failureMetrics: CodeModeMetrics = {
          runtimeKind: executor.runtimeKind,
          epochsRun: replayResult.epochsRun,
          rpcCalls: replayResult.rpcCalls,
          liveRpcCalls: replayResult.liveRpcCalls,
          replayedRpcCalls: replayResult.replayedRpcCalls,
          blockedRpcCalls,
          durationMs: replayResult.durationMs,
          consoleBytes,
          consoleTruncated: replayResult.consoleTruncated,
          rawResultBytes: innerRawBytes,
          selectedResultBytes: 0
        }
        const errorText = replayResult.error ?? 'RunCode execution failed.'
        emitSafeCodeModeEvent(options.onCodeModeEvent, {
          type: 'completed',
          toolCallId,
          epoch: Math.max(1, replayResult.log.epoch),
          phase: replayResult.phase,
          metrics: failureMetrics,
          error: errorText.slice(0, 2048),
          timestamp: Date.now()
        })
        const withConsole =
          replayResult.consoleOutput.length > 0
            ? `${errorText}\n\n[Console output before failure]\n${sliceUtf8Prefix(replayResult.consoleOutput, 2048)}`
            : errorText
        const failureDetails: JsonObject = {
          ...failureMetrics,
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
        throw new ToolExecutionFailureError(withConsole, {
          errorKind: replayResult.errorKind === 'denied' ? 'denied' : 'execution',
          details: failureDetails
        })
      }

      const baseCombinedOutput = combineRunCodeOutputs(
        replayResult.consoleOutput,
        replayResult.value
      )
      const collectedHints = options.drainCollectedHints?.(toolCallId) ?? []
      const combinedOutput =
        collectedHints.length > 0
          ? baseCombinedOutput.length > 0
            ? `${baseCombinedOutput}\n${collectedHints.join('\n')}`
            : collectedHints.join('\n')
          : baseCombinedOutput
      const finalized = finalizeRunCodeOutput(combinedOutput, options.onSpillObservation)
      const returnedBytes = Buffer.byteLength(finalized.output, 'utf8')
      const rawCombinedBytes = Buffer.byteLength(combinedOutput, 'utf8')
      const totalRawObservedBytes = Math.max(innerRawBytes, rawCombinedBytes)
      const estimatedTokensSaved = Math.max(
        0,
        Math.round((totalRawObservedBytes - returnedBytes) / 4)
      )

      const protocolMetrics: CodeModeMetrics = {
        runtimeKind: executor.runtimeKind,
        epochsRun: replayResult.epochsRun,
        rpcCalls: replayResult.rpcCalls,
        liveRpcCalls: replayResult.liveRpcCalls,
        replayedRpcCalls: replayResult.replayedRpcCalls,
        blockedRpcCalls,
        durationMs: replayResult.durationMs,
        consoleBytes,
        consoleTruncated: replayResult.consoleTruncated,
        rawResultBytes: totalRawObservedBytes,
        selectedResultBytes: returnedBytes
      }
      if (finalized.spillHandle !== undefined) {
        protocolMetrics.spillHandle = finalized.spillHandle
      }

      emitSafeCodeModeEvent(options.onCodeModeEvent, {
        type: 'completed',
        toolCallId,
        epoch: Math.max(1, replayResult.log.epoch),
        phase: replayResult.phase,
        metrics: protocolMetrics,
        timestamp: Date.now()
      })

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
      if (finalized.spillHandle !== undefined) {
        details.spillHandle = finalized.spillHandle
      }

      return {
        output: finalized.output,
        details,
        structuredContent
      }
    }
  })
}

export {
  createRunCodeTool,
  RunCodeOutputSchema,
  type RunCodeApprovalRequest,
  type RunCodeInput,
  type RunCodeOutput,
  type RunCodeSpillResult,
  type RunCodeToolOptions
}
