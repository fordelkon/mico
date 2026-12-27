import { createHash, randomUUID } from 'node:crypto'
import type { TelemetryContext } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type {
  CodeModeExecutionEvent,
  CodeModeInnerCallRecord,
  CodeModeMetrics,
  CodeModeNamespace
} from '@mico/protocol'
import {
  CodeModeInputSchema,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  SubagentRoleIdSchema,
  SubagentRunStateSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import { previewStructuredJson } from '../../context/smart-crusher'
import {
  evaluateIfcSinkPolicy,
  observeIfcTaintUpdate,
  type IfcTaintFlags
} from '../../governance/policy/ifc-sink-policy'
import {
  type CodeModeAgentOp,
  type CodeModeDeterministicConfig,
  type CodeModeExecutionLimits,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  type CodeModeReplayLog,
  type CodeModeSandboxExecutor,
  type CodeModeStepApprovalOutcome,
  type CodeModeUnifiedRpcRequest,
  codeModeToolPath,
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
import {
  isWorkspaceBashBlocked,
  type SandboxPosture
} from '../../governance/sandbox/sandbox-posture'
import { isReadOnlyBashCommand } from '../../governance/shell'
import type {
  CodeModeApprovalPreflight,
  CodeModePreApprovedDecision,
  CodeModeReplayStorePort,
  CodeModeStoredReplayRecord,
  CodeModeStorePort,
  CodeModeToolDescriptor,
  CodeModeToolSearchOptions,
  NestedToolCallRunner
} from '../../ports/code-mode'
import type { AgentOrchestrationPort } from '../../ports/subagent-orchestrator'
import { isJsonObject } from '../projection'
import { prepareSpawnArguments } from '../subagent-arguments'
import type { ToolRegistry } from '../registry'
import {
  defineAgentTool,
  ToolExecutionFailureError,
  ToolValidationError,
  type ToolExecutionContext,
  type AgentTool
} from '../contract'

const SPILL_HANDLE_PATTERN = /^[a-f0-9]{24}$/
const JsonValueSchema = z.json()
const NonEmptyStringSchema = z.string().min(1)
const OptionalBooleanSchema = z.boolean().optional()
const OptionalPositiveIntSchema = z.number().int().positive().optional()
const AgentListFilterSchema = z.strictObject({
  state: SubagentRunStateSchema.optional(),
  role: SubagentRoleIdSchema.optional()
})
const SearchPageSchema = z.object({
  offset: z.number().int().nonnegative().optional(),
  limit: OptionalPositiveIntSchema
})
const DEFAULT_SEARCH_PAGE_SIZE = 5
const MAX_SEARCH_PAGE_SIZE = 50
const NamespaceSchema = z
  .enum(['tools', 'ws', 'obs', 'mem', 'skills', 'mcp', 'agents', 'tasks', 'store'])
  .optional()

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
  readonly toolCallId: string
  readonly approvalWait?: ToolExecutionContext['approvalWait']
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
  readonly managedDelegation?: boolean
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

function createStepApprovalBridge(
  registry: ToolRegistry
): NonNullable<RunCodeToolOptions['requestStepApproval']> {
  return async ({ toolCallId, step, preflight, approvalWait }, signal) => {
    const request = preflight?.request ?? {
      toolCallId,
      toolName: step.request.kind === 'tool' ? step.request.toolName : 'RunCode',
      input: step.request.kind === 'tool' ? step.request.args : {},
      cwd: registry.cwd,
      reason: 'Code Mode step requires approval.'
    }
    const outcome = await registry.promptApproval(
      { ...request, toolCallId, reason: step.reason ?? request.reason },
      signal,
      approvalWait
    )
    return outcome ?? false
  }
}

function finalizeRunCodeOutput(
  combinedOutput: string,
  onSpillObservation: RunCodeToolOptions['onSpillObservation'],
  standaloneValue?: JsonValue
): FinalizedRunCodeOutput {
  const originalBytes = Buffer.byteLength(combinedOutput, 'utf8')
  if (originalBytes <= MAX_CODE_PROGRAM_RESULT_BYTES) {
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

function summarizeTool(item: CodeModeToolDescriptor): JsonObject {
  const entry: JsonObject = {
    name: item.name,
    namespace: item.namespace,
    method: item.method,
    path: codeModeToolPath(item),
    description: item.description
  }
  if (item.readOnly !== undefined) entry.readOnly = item.readOnly
  if (item.openWorld !== undefined) entry.openWorld = item.openWorld
  if (item.mcp?.serverName !== undefined) entry.serverName = item.mcp.serverName
  const requiredParams = extractRequiredParamNames(item.inputSchema)
  if (requiredParams !== undefined) entry.requiredParams = requiredParams
  return entry
}

async function searchSdkTools(
  runner: NestedToolCallRunner,
  catalog: readonly CodeModeToolDescriptor[],
  args: JsonObject
): Promise<JsonValue> {
  const query = NonEmptyStringSchema.safeParse(args.query)
  const namespace = NamespaceSchema.safeParse(args.namespace)
  const server = NonEmptyStringSchema.safeParse(args.serverName)
  const readOnly = OptionalBooleanSchema.safeParse(args.readOnly)
  const limit = OptionalPositiveIntSchema.safeParse(args.limit)
  const page = args.page === true ? SearchPageSchema.safeParse(args) : undefined
  if (page && !page.success) {
    throw new Error(
      'searchTools page requires a nonnegative integer offset and positive integer limit.'
    )
  }
  const filter: CodeModeToolSearchOptions = {
    namespace: namespace.success ? namespace.data : undefined,
    serverName: server.success ? server.data : undefined,
    readOnly: readOnly.success ? readOnly.data : undefined,
    limit: !page && limit.success ? limit.data : undefined
  }
  const matches = await runner.searchTools(query.success ? query.data : undefined, filter, catalog)
  if (!page) return matches.map(summarizeTool)
  const offset = page.data.offset ?? 0
  const size = Math.min(page.data.limit ?? DEFAULT_SEARCH_PAGE_SIZE, MAX_SEARCH_PAGE_SIZE)
  const results = matches.slice(offset, offset + size).map(summarizeTool)
  const response: JsonObject = { results, total: matches.length }
  if (offset + results.length < matches.length) response.nextOffset = offset + results.length
  return response
}

const AGENT_TOOLS = {
  spawn: 'SpawnAgent',
  send: 'SendAgent',
  wait: 'WaitAgents',
  stop: 'StopAgent'
} satisfies Record<Exclude<CodeModeAgentOp, 'list'>, string>

// Agent SDK methods are aliases for registry tools. Only list has no top-level tool.
function resolveAgentAlias(
  request: CodeModeUnifiedRpcRequest,
  available: readonly CodeModeAgentOp[]
): CodeModeUnifiedRpcRequest {
  if (request.kind !== 'agent') return request
  if (!available.includes(request.op)) {
    throw new Error(`agents.${request.op} is unavailable in this RunCode session.`)
  }
  if (request.op === 'list') return request
  const args = { ...request.args }
  if (request.op === 'spawn' && args.runInBackground !== undefined) {
    if (args.runInBackground === true) args.background = true
    delete args.runInBackground
  }
  return {
    kind: 'tool',
    toolName: AGENT_TOOLS[request.op],
    args,
    namespace: 'agents',
    method: request.op
  }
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
    return {
      namespace: 'agents',
      method: request.op,
      toolName: request.op === 'list' ? 'agents.list' : AGENT_TOOLS[request.op]
    }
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
  if (toolName !== 'SpawnAgent') return false

  const spawn = prepareSpawnArguments(args)
  const specs = Array.isArray(spawn.agents) ? spawn.agents : [spawn]
  return specs.some(
    (spec) =>
      isJsonObject(spec) &&
      (spec.role === 'coder' ||
        spec.isolationMode === 'worktree' ||
        (Array.isArray(spec.ownedPaths) && spec.ownedPaths.length > 0))
  )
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
      deliverySeq: entry.deliverySeq,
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

function buildRunCodeDescription(options: RunCodeToolOptions): string {
  const namespaces = ['tools.*']
  if (options.hasMcpTools) namespaces.push('mcp.<server>.*')
  if (options.store) namespaces.push('store.*')
  if (options.agents) namespaces.push('agents.*')
  const lines = [
    `Run JavaScript or erasable TypeScript in QuickJS-WASM. Await typed calls through ${namespaces.join(', ')}.`,
    'Use searchTools(query, { page: true }) and describe(path) for discovery. api() returns all declarations.',
    'Return a compact result (16 KiB inline). The host checks each nested call separately.'
  ]
  const posture = options.sandboxPosture
  if (isWorkspaceBashBlocked(posture)) {
    lines.push('Shell commands are blocked because the requested OS sandbox is unavailable.')
  } else if (posture?.engine === 'none' || posture?.mode === 'full-access') {
    lines.push(
      'No OS sandbox is active for shell commands. Do not assume file or network isolation.'
    )
  } else if (posture) {
    lines.push(
      `Shell sandbox uses ${posture.engine} with ${posture.mode} access and ${posture.networkPolicy} networking.`
    )
  }
  return lines.join(' ')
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
  return defineAgentTool({
    name: 'RunCode',
    description: buildRunCodeDescription(options),
    promptSnippet:
      'Run JavaScript or erasable TypeScript in QuickJS-WASM. Return up to 16 KiB inline.',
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
      const agentOps: CodeModeAgentOp[] = []
      if (options.agents !== undefined) {
        for (const op of ['spawn', 'send', 'wait', 'stop'] as const) {
          if (descriptors.some((descriptor) => descriptor.name === AGENT_TOOLS[op]))
            agentOps.push(op)
        }
        agentOps.push('list')
      }
      const sdk = generateCodeModeSdk(descriptors, {
        includeAgents: agentOps,
        managedDelegation: options.managedDelegation,
        includeStore: options.store !== undefined,
        includeDiscovery: true
      })

      // A replay changes the VM epoch, not the identity of a call. Bound the prefix even
      // when a provider supplies a maximum-length parent id or a worker adds attribution.
      const scope = createHash('sha256').update(toolCallId).digest('base64url')
      const stepId = (seq: number): string => `cm:${scope}:${seq}`
      let currentEpoch = 1
      let pendingApproval: CodeModeInnerCallRecord | undefined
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
        async needsApproval(rpc, replayCtx) {
          const request = resolveAgentAlias(rpc, agentOps)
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
            toolCallId: stepId(replayCtx.seq),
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

        async invoke(rpc, rpcSignal, invokeContext) {
          const request = resolveAgentAlias(rpc, agentOps)
          const seq = invokeContext?.seq ?? 1
          const innerCallId = stepId(seq)
          const startedAt = Date.now()
          let failureStatus: CodeModeInnerCallRecord['status'] = 'failed'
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
                const results = await searchSdkTools(options.runner, descriptors, request.args)
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return results
              }

              const nameParsed = NonEmptyStringSchema.safeParse(request.args.name)
              if (!nameParsed.success) {
                throw new Error('describe(nameOrRef) requires a non-empty tool name or reference.')
              }
              const found = await options.runner.describeTool(nameParsed.data, descriptors)
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              if (found === undefined) return null
              const described: JsonObject = {
                name: found.name,
                namespace: found.namespace,
                method: found.method,
                path: codeModeToolPath(found),
                description: found.description,
                dts: renderSingleToolDeclaration(found),
                inputSchema: found.inputSchema
              }
              if (found.outputSchema !== undefined) described.outputSchema = found.outputSchema
              return described
            }

            if (request.kind === 'agent') {
              if (request.op !== 'list' || !options.agents) {
                throw new Error(`agents.${request.op} is unavailable in this RunCode session.`)
              }
              const filter = AgentListFilterSchema.parse(request.args)
              const runs = await options.agents.list(filter.state ? { states: [filter.state] } : {})
              const agentResult = runs
                .filter((run) => filter.role === undefined || run.role === filter.role)
                .map(({ runId, workerId, role, state }) => ({ runId, workerId, role, state }))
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
            const consent = invokeContext?.preApproved
            const preApproved: CodeModePreApprovedDecision | undefined = consent
              ? {
                  approved: true,
                  expectedInput:
                    consent.modifiedInput ??
                    pendingPreflights.get(seq)?.preflight?.input ??
                    request.args,
                  modifiedInput: consent.modifiedInput,
                  sessionRule: consent.sessionRule,
                  grant: consent.grant
                }
              : undefined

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
              if (nested.errorKind === 'denied' || nested.errorKind === 'blocked') {
                failureStatus = nested.errorKind
              }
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
            emitInnerCall(failureStatus, { durationMs: Date.now() - startedAt, error: msg })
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
              pendingApproval = undefined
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
              const timestamp = Date.now()
              pendingApproval = {
                ...meta,
                seq: step.seq,
                toolCallId: stepId(step.seq),
                status: 'paused_approval',
                approvalId,
                startedAt: timestamp
              }
              emitSafeCodeModeEvent(options.onCodeModeEvent, {
                type: 'approval_paused',
                toolCallId,
                epoch,
                seq: step.seq,
                approvalId,
                toolName: meta.toolName,
                timestamp,
                reason: step.reason?.slice(0, 1000)
              })
            },
            onRpcReplayed: (entry, epoch) => {
              const meta = getRpcNamespaceAndMethod(entry.request)
              emitSafeCodeModeEvent(options.onCodeModeEvent, {
                type: 'inner_call',
                toolCallId,
                epoch,
                call: {
                  seq: entry.seq,
                  toolCallId: stepId(entry.seq),
                  namespace: meta.namespace,
                  method: meta.method,
                  toolName: meta.toolName,
                  status: entry.isError ? 'failed' : 'replayed',
                  replayed: true,
                  startedAt: Date.now()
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
                  return options.requestStepApproval!(
                    {
                      toolCallId: stepId(step.seq),
                      approvalWait: context.approvalWait,
                      step: { ...step, request: resolveAgentAlias(step.request, agentOps) },
                      preflight: meta?.preflight,
                      hardline: meta?.hardline
                    },
                    approvalSignal
                  )
                }
              : undefined
        }
      )

      await persistReplayRecordSafe(options.replayStore, toolCallId, replayResult.log)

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
        // A declined call never reaches invoke(), which normally settles its trace.
        if (pendingApproval && replayResult.phase === 'denied') {
          const timestamp = Date.now()
          emitSafeCodeModeEvent(options.onCodeModeEvent, {
            type: 'inner_call',
            toolCallId,
            epoch: Math.max(1, replayResult.log.epoch),
            call: { ...pendingApproval, status: 'denied', finishedAt: timestamp },
            timestamp
          })
        }
        emitSafeCodeModeEvent(options.onCodeModeEvent, {
          type: 'completed',
          toolCallId,
          epoch: Math.max(1, replayResult.log.epoch),
          phase: replayResult.phase,
          metrics: failureMetrics,
          error: errorText.slice(0, 2048),
          timestamp: Date.now()
        })
        signal.throwIfAborted()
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

      signal.throwIfAborted()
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
      const finalized = finalizeRunCodeOutput(
        combinedOutput,
        options.onSpillObservation,
        collectedHints.length === 0 && !replayResult.consoleOutput ? replayResult.value : undefined
      )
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
  createStepApprovalBridge,
  RunCodeOutputSchema,
  type RunCodeApprovalRequest,
  type RunCodeInput,
  type RunCodeOutput,
  type RunCodeSpillResult,
  type RunCodeToolOptions
}
