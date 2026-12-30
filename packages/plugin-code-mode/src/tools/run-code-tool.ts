import { createHash, randomUUID } from 'node:crypto'
import type { TelemetryContext, ToolOutputDelta } from '@mico/agent-core'
import {
  type AgentOrchestrationPort,
  type AgentTool,
  defineAgentTool,
  isJsonObject,
  prepareSpawnArguments,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  ToolValidationError
} from '@mico/coding-agent/primitives'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type {
  CodeModeExecutionEvent,
  CodeModeInnerCallRecord,
  CodeModeMetrics,
  CodeModeNamespace,
  IfcTaintFlags,
  OsSandboxBackend,
  SandboxMode,
  SandboxNetworkPolicy
} from '@mico/protocol'
import {
  CodeModeInputSchema,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  SubagentRoleIdSchema,
  SubagentRunStateSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type {
  CodeModeApprovalPreflight,
  CodeModeApprovalPromptHost,
  CodeModePreApprovedDecision,
  CodeModePreflightApprovalRequest,
  CodeModeToolDescriptor,
  CodeModeToolSearchOptions,
  NestedToolCallRunner
} from '../ports/dispatch'
import type {
  CodeModeReplayStorePort,
  CodeModeStoredReplayRecord,
  CodeModeStorePort
} from '../ports/store'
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
  type CodeModeWorkerConsoleEvent,
  codeModeToolPath,
  createCodeModeReplayLog,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  executeWithApprovalReplay,
  getSharedQuickJsWarmWorkerPool,
  MAX_CODE_MODE_TIMEOUT_MS,
  normalizeLooseIdentifier,
  normalizeRequestAsJson,
  type PreparedCodeModeCatalog,
  QuickJsWarmWorkerPool,
  renderFilteredSdkDeclarations,
  renderSingleToolDeclaration,
  resolvePreparedCodeModeCatalog,
  stripCodeModeTypeScript
} from '../sandbox'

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

const PRIVATE_LOCAL_READ_TOOLS = new Set([
  'Read',
  'Grep',
  'ReadToolResult',
  'SearchMemory',
  'PlanEdits',
  'RunCode'
])

type CodeModeSandboxPosture = {
  engine: OsSandboxBackend
  unavailableBackend?: Exclude<OsSandboxBackend, 'none'> | 'auto'
  mode: SandboxMode
  networkPolicy: SandboxNetworkPolicy
  failClosed: boolean
  allowlistDomains: readonly string[]
  inWorktree: boolean
}

type CodeModeIfcSinkEvalInput = {
  readonly taint: IfcTaintFlags
  readonly toolName: string
  readonly isOpenWorldMcp?: boolean
  readonly isReadOnlyMcp?: boolean
  readonly command?: string
  readonly memoryEnforcement?: string
  readonly sandboxPosture?: CodeModeSandboxPosture
}

type CodeModeIfcSinkDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'ask'; readonly reason: string; readonly hardline: boolean }
  | { readonly decision: 'block'; readonly reason: string }

type CodeModeIfcTaintObserveInput = {
  readonly toolName: string
  readonly isOpenWorldMcp?: boolean
  readonly isReadOnlyMcp?: boolean
  readonly command?: string
}

type CodeModeIfcTaintObservation = {
  readonly privateDataRead?: boolean
  readonly untrustedExternalIngested?: boolean
}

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
  readonly coordination?: boolean
  readonly foregroundOnly?: boolean
  readonly hasMcpTools?: boolean
  readonly sandboxPosture?: CodeModeSandboxPosture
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
  /** Optional host-injected sink-scoped IFC evaluator (defaults to conservative MCP/memory gate). */
  readonly evaluateIfcSink?: (input: CodeModeIfcSinkEvalInput) => CodeModeIfcSinkDecision
  /** Optional host-injected IFC taint classifier (defaults to conservative local/MCP observation). */
  readonly observeIfcTaint?: (input: CodeModeIfcTaintObserveInput) => CodeModeIfcTaintObservation
  /** Optional host-injected read-only Bash classifier (defaults to `() => false`, assuming mutating). */
  readonly isReadOnlyBash?: (command: string) => boolean
  /** Optional host-injected check for fail-closed unavailable workspace Bash sandboxes. */
  readonly isWorkspaceBashBlocked?: (posture?: CodeModeSandboxPosture) => boolean
  /** Optional host-injected structured JSON previewer for oversized return values. */
  readonly previewJson?: (value: JsonObject | JsonValue[], byteBudget: number) => JsonValue
}

function defaultEvaluateIfcSink(input: CodeModeIfcSinkEvalInput): CodeModeIfcSinkDecision {
  if (input.toolName === 'RememberMemory' && input.memoryEnforcement === 'hard_guardrail') {
    if (input.taint.untrustedExternalIngested) {
      return {
        decision: 'block',
        reason:
          'IFC policy block: untrusted external context cannot save hard_guardrail enforcement memories.'
      }
    }
    return { decision: 'allow' }
  }
  if (!input.taint.privateDataRead || !input.taint.untrustedExternalIngested) {
    return { decision: 'allow' }
  }
  if (input.toolName === 'CallMcpTool' && input.isOpenWorldMcp !== false) {
    if (input.isReadOnlyMcp === true) {
      return {
        decision: 'ask',
        hardline: false,
        reason:
          'IFC sink guard: session has read private data and ingested untrusted external output before calling a read-only external sink (which may still leak parameters via URL or query arguments). Confirm to proceed.'
      }
    }
    return {
      decision: 'ask',
      hardline: true,
      reason:
        'IFC hardline sink guard: session has read private data and ingested untrusted external output before calling an external write/outbound sink. Explicit user approval is required.'
    }
  }
  return { decision: 'allow' }
}

function defaultObserveIfcTaint(input: CodeModeIfcTaintObserveInput): CodeModeIfcTaintObservation {
  if (input.toolName === 'CallMcpTool') {
    return input.isOpenWorldMcp === false
      ? { privateDataRead: true }
      : { untrustedExternalIngested: true }
  }
  if (PRIVATE_LOCAL_READ_TOOLS.has(input.toolName)) {
    return { privateDataRead: true }
  }
  return {}
}

function defaultIsReadOnlyBash(): boolean {
  return false
}

function defaultIsWorkspaceBashBlocked(posture?: CodeModeSandboxPosture): boolean {
  return posture?.failClosed === true && posture.mode !== 'full-access' && posture.engine === 'none'
}

function safeSliceUtf16Prefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (text.length <= maxUnits) return text
  const lastCode = text.charCodeAt(maxUnits - 1)
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxUnits - 1 : maxUnits
  return text.slice(0, end)
}

function defaultPreviewJson(value: JsonObject | JsonValue[], byteBudget: number): JsonValue {
  if (byteBudget <= 4) return null
  const serialized = JSON.stringify(value)
  if (Buffer.byteLength(serialized, 'utf8') <= byteBudget) return value
  let low = 0
  let high = Math.min(serialized.length, byteBudget)
  let best: JsonValue = null
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${safeSliceUtf16Prefix(serialized, mid)}…`
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= byteBudget) {
      best = candidate
      low = mid
    } else {
      high = mid - 1
    }
  }
  return best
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
  host: CodeModeApprovalPromptHost
): NonNullable<RunCodeToolOptions['requestStepApproval']> {
  return async ({ toolCallId, step, preflight, approvalWait }, signal) => {
    const request: CodeModePreflightApprovalRequest = preflight?.request ?? {
      toolCallId,
      toolName: step.request.kind === 'tool' ? step.request.toolName : 'RunCode',
      input: step.request.kind === 'tool' ? step.request.args : {},
      cwd: host.cwd,
      reason: 'Code Mode step requires approval.'
    }
    const outcome = await host.promptApproval(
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
  previewJson: (value: JsonObject | JsonValue[], byteBudget: number) => JsonValue,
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
    const preview = previewJson(standaloneValue, MAX_CODE_PROGRAM_RESULT_BYTES - reserved)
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

const OBJECT_COERCION_HINT =
  'Use JSON.stringify(...) or return the object directly instead of string concatenation.'

const StringArraySchema = z.array(z.string().min(1))

function extractRequiredParamNames(inputSchema: JsonObject): string[] | undefined {
  const parsed = z.array(z.string().min(1)).safeParse(inputSchema.required)
  if (!parsed.success || parsed.data.length === 0) return undefined
  return parsed.data
}

function summarizeTool(
  item: CodeModeToolDescriptor,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  const entry: JsonObject = {
    name: item.name,
    namespace: item.namespace,
    method: item.method,
    path: codeModeToolPath(item),
    signature: preparedCatalog.getCompactSignature(item),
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
  preparedCatalog: PreparedCodeModeCatalog,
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
  const matches = await runner.searchTools(
    query.success ? query.data : undefined,
    filter,
    preparedCatalog.discoveryCatalog
  )
  if (!page) return matches.map((item) => summarizeTool(item, preparedCatalog))
  const offset = page.data.offset ?? 0
  const size = Math.min(page.data.limit ?? DEFAULT_SEARCH_PAGE_SIZE, MAX_SEARCH_PAGE_SIZE)
  const results = matches
    .slice(offset, offset + size)
    .map((item) => summarizeTool(item, preparedCatalog))
  const response: JsonObject = { results, total: matches.length }
  if (offset + results.length < matches.length) response.nextOffset = offset + results.length
  return response
}

type NamespaceMatch = {
  readonly path: string
  readonly namespace: CodeModeNamespace
  readonly members: readonly CodeModeToolDescriptor[]
}

function matchNamespaceLookup(
  rawRef: string,
  catalog: readonly CodeModeToolDescriptor[]
): NamespaceMatch | undefined {
  const trimmed = rawRef.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'tools' || lower === 'store' || lower === 'agents' || lower === 'mcp') {
    const members = catalog.filter((item) =>
      lower === 'tools'
        ? item.mcp === undefined && item.namespace !== 'store' && item.namespace !== 'agents'
        : lower === 'mcp'
          ? item.mcp !== undefined
          : item.namespace === lower
    )
    if (members.length === 0) return undefined
    return { path: lower, namespace: lower, members }
  }
  const mcpPrefix = /^mcp[.:]([^.:]+)$/i.exec(trimmed)
  if (mcpPrefix) {
    const targetSlug = normalizeLooseIdentifier(mcpPrefix[1])
    const members = catalog.filter(
      (item) =>
        item.mcp !== undefined &&
        (normalizeLooseIdentifier(item.mcp.serverSlug ?? item.mcp.serverName) === targetSlug ||
          normalizeLooseIdentifier(item.mcp.serverName) === targetSlug)
    )
    if (members.length === 0) return undefined
    const canonicalSlug = members[0].mcp?.serverSlug ?? mcpPrefix[1]
    return { path: `mcp.${canonicalSlug}`, namespace: 'mcp', members }
  }
  return undefined
}

function formatDescribeToolEntry(
  found: CodeModeToolDescriptor,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  const described: JsonObject = {
    name: found.name,
    namespace: found.namespace,
    method: found.method,
    path: codeModeToolPath(found),
    signature: preparedCatalog.getCompactSignature(found),
    description: found.description,
    dts: renderSingleToolDeclaration(found, preparedCatalog.agentOptions),
    inputSchema: found.inputSchema
  }
  if (found.outputSchema !== undefined) described.outputSchema = found.outputSchema
  return described
}

function formatDescribeNamespaceEntry(
  match: NamespaceMatch,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  return {
    name: match.path,
    namespace: match.namespace,
    method: match.path,
    path: match.path,
    kind: 'namespace',
    description: `Namespace ${match.path} (${match.members.length} callable method(s)).`,
    dts: renderFilteredSdkDeclarations(match.members, preparedCatalog.agentOptions),
    methods: match.members.map((member) => ({
      name: member.name,
      method: member.method,
      path: codeModeToolPath(member),
      signature: preparedCatalog.getCompactSignature(member),
      description: member.description
    }))
  }
}

async function describeSingleRef(
  ref: string,
  runner: NestedToolCallRunner,
  preparedCatalog: PreparedCodeModeCatalog
): Promise<JsonObject | null> {
  const catalog = preparedCatalog.discoveryCatalog
  const trimmed = ref.trim()
  if (!trimmed) return null
  const nsMatch = matchNamespaceLookup(trimmed, catalog)
  if (nsMatch !== undefined) {
    return formatDescribeNamespaceEntry(nsMatch, preparedCatalog)
  }
  const found = await runner.describeTool(trimmed, catalog)
  if (found === undefined) return null
  return formatDescribeToolEntry(found, preparedCatalog)
}

async function resolveApiTargets(
  rawTargets: readonly JsonValue[],
  runner: NestedToolCallRunner,
  preparedCatalog: PreparedCodeModeCatalog
): Promise<string> {
  const catalog = preparedCatalog.discoveryCatalog
  const flattened: JsonValue[] = []
  for (const item of rawTargets) {
    if (Array.isArray(item)) flattened.push(...item)
    else flattened.push(item)
  }
  const selected: CodeModeToolDescriptor[] = []
  const seenPaths = new Set<string>()
  const addDescriptor = (descriptor: CodeModeToolDescriptor): void => {
    const path = codeModeToolPath(descriptor)
    if (seenPaths.has(path)) return
    seenPaths.add(path)
    selected.push(descriptor)
  }

  for (const target of flattened) {
    if (isJsonString(target)) {
      const trimmed = target.trim()
      if (!trimmed) continue
      const nsMatch = matchNamespaceLookup(trimmed, catalog)
      if (nsMatch !== undefined) {
        for (const member of nsMatch.members) addDescriptor(member)
        continue
      }
      const exactOrLoose = await runner.describeTool(trimmed, catalog)
      if (exactOrLoose !== undefined) {
        addDescriptor(exactOrLoose)
        continue
      }
      const searched = await runner.searchTools(trimmed, { limit: 5 }, catalog)
      for (const hit of searched) addDescriptor(hit)
      continue
    }
    if (isJsonObject(target)) {
      const query = NonEmptyStringSchema.safeParse(target.query)
      const namespace = NamespaceSchema.safeParse(target.namespace)
      const server = NonEmptyStringSchema.safeParse(target.serverName)
      const readOnly = OptionalBooleanSchema.safeParse(target.readOnly)
      const limit = OptionalPositiveIntSchema.safeParse(target.limit)
      const searched = await runner.searchTools(
        query.success ? query.data : undefined,
        {
          namespace: namespace.success ? namespace.data : undefined,
          serverName: server.success ? server.data : undefined,
          readOnly: readOnly.success ? readOnly.data : undefined,
          limit: limit.success ? limit.data : undefined
        },
        catalog
      )
      for (const hit of searched) addDescriptor(hit)
    }
  }

  if (selected.length === 0) {
    return '// No matching SDK declarations found. Call searchTools() or api() for the full SDK.'
  }
  return renderFilteredSdkDeclarations(selected, preparedCatalog.agentOptions)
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

function collectUniqueHints(hints: readonly string[], existingText: string): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of hints) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    if (existingText.includes(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  return unique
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

function didToolCallMutateWorkspace(
  toolName: string,
  args: JsonObject,
  isReadOnlyBash: (command: string) => boolean
): boolean {
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'ApplyEditPlan') {
    return true
  }
  if (toolName === 'Bash') {
    const parsed = NonEmptyStringSchema.safeParse(args.command)
    return !parsed.success || !isReadOnlyBash(parsed.data)
  }
  if (toolName !== 'SpawnAgent') return false

  const spawn = prepareSpawnArguments(args)
  const specs = Array.isArray(spawn.agents) ? spawn.agents : [spawn]
  return specs.some(
    (spec) =>
      isJsonObject(spec) &&
      (spec.role === 'coder' ||
        spec.isolationMode === 'worktree' ||
        spec.isolationMode === 'shared-workspace' ||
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
  const checkWorkspaceBashBlocked = options.isWorkspaceBashBlocked ?? defaultIsWorkspaceBashBlocked
  if (checkWorkspaceBashBlocked(posture)) {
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
  const evaluateIfcSink = options.evaluateIfcSink ?? defaultEvaluateIfcSink
  const observeIfcTaint = options.observeIfcTaint ?? defaultObserveIfcTaint
  const isReadOnlyBash = options.isReadOnlyBash ?? defaultIsReadOnlyBash
  const previewJson = options.previewJson ?? defaultPreviewJson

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
      const agentOps: CodeModeAgentOp[] = []
      if (options.agents !== undefined) {
        for (const op of ['spawn', 'send', 'wait', 'stop'] as const) {
          if (
            rawDescriptors.some(
              (descriptor) =>
                descriptor.hidden !== true &&
                descriptor.name !== 'RunCode' &&
                descriptor.name === AGENT_TOOLS[op]
            )
          )
            agentOps.push(op)
        }
        agentOps.push('list')
      }
      const preparedCatalog = resolvePreparedCodeModeCatalog(rawDescriptors, {
        includeAgents: agentOps,
        managedDelegation: options.managedDelegation,
        foregroundOnly: options.foregroundOnly,
        coordination: options.coordination === true,
        includeStore: options.store !== undefined,
        includeDiscovery: true
      })
      const { descriptors, syntheticDescriptors, sdk } = preparedCatalog

      // A replay changes the VM epoch, not the identity of a call. Bound the prefix even
      // when a provider supplies a maximum-length parent id or a worker adds attribution.
      const scope = createHash('sha256').update(toolCallId).digest('base64url')
      const stepId = (seq: number): string => `cm:${scope}:${seq}`
      let currentEpoch = 1
      let pendingApproval: CodeModeInnerCallRecord | undefined
      let innerRawBytes = 0
      let blockedRpcCalls = 0
      let mutatedWorkspace = false
      let sawStructuredInnerCall = false
      const executedInnerCalls: ExecutedInnerCallEntry[] = []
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

      const handleWorkerConsole = (entry: CodeModeWorkerConsoleEvent): void => {
        emitSafeCodeModeEvent(options.onCodeModeEvent, {
          type: 'console',
          toolCallId,
          epoch: currentEpoch,
          stream: entry.stream,
          chunk: sliceUtf8Prefix(entry.line, 16 * 1024),
          timestamp: Date.now()
        })
      }
      const executor: CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest> =
        options.executor === undefined
          ? getSharedQuickJsWarmWorkerPool().withRunContext({
              manifest: preparedCatalog.workerManifest,
              onConsole: handleWorkerConsole
            })
          : options.executor instanceof QuickJsWarmWorkerPool
            ? options.executor.withRunContext({
                manifest: preparedCatalog.workerManifest,
                onConsole: handleWorkerConsole
              })
            : options.executor

      const initial = options.getInitialTaint?.()
      const initialTaint = {
        privateRead: initial?.privateDataRead === true,
        untrustedIngested: initial?.untrustedExternalIngested === true
      }

      // Forward lifecycle metadata only. Inner tool text and summaries stay inside RunCode.
      const reportProgress = ({ nestedCall }: ToolOutputDelta): void => {
        if (!nestedCall || nestedCall.phase === 'delta') return
        const { summary: _summary, ...progress } = nestedCall
        context.onOutputDelta?.({ stream: 'preview', delta: '', nestedCall: progress })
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
          const ifcDecision = evaluateIfcSink({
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
            onOutputDelta: reportProgress,
            telemetry: options.telemetry,
            seq: replayCtx.seq,
            namespace: request.namespace,
            method: request.method
          })

          if (preflight.status === 'block') {
            if (preflight.errorKind !== 'validation') {
              blockedRpcCalls += 1
            }
            if (preflight.errorKind === 'validation' && descriptor !== undefined) {
              const signature = preparedCatalog.getCompactSignature(descriptor)
              throw new Error(`${preflight.reason}\nExpected signature: ${signature}`)
            }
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
          const observation = observeIfcTaint({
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
                const rawTargets = Array.isArray(request.args.targets)
                  ? request.args.targets
                  : undefined
                const result =
                  rawTargets !== undefined && rawTargets.length > 0
                    ? await resolveApiTargets(rawTargets, options.runner, preparedCatalog)
                    : sdk.dts
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return result
              }
              if (request.op === 'searchTools') {
                const results = await searchSdkTools(options.runner, preparedCatalog, request.args)
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return results
              }

              const namesParsed = StringArraySchema.safeParse(request.args.names)
              if (namesParsed.success) {
                const entries: Array<JsonObject | null> = []
                for (const ref of namesParsed.data) {
                  entries.push(await describeSingleRef(ref, options.runner, preparedCatalog))
                }
                emitInnerCall('completed', { durationMs: Date.now() - startedAt })
                return entries
              }

              const nameParsed = NonEmptyStringSchema.safeParse(request.args.name)
              if (!nameParsed.success) {
                throw new Error(
                  'describe(nameOrRefs) requires a non-empty tool name, namespace, or string[].'
                )
              }
              const described = await describeSingleRef(
                nameParsed.data,
                options.runner,
                preparedCatalog
              )
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              return described
            }

            if (request.kind === 'agent') {
              if (request.op !== 'list' || !options.agents) {
                throw new Error(`agents.${request.op} is unavailable in this RunCode session.`)
              }
              const filterParsed = AgentListFilterSchema.safeParse(request.args)
              if (!filterParsed.success) {
                const listDesc = syntheticDescriptors.find((item) => item.name === 'agents.list')
                const sig = listDesc
                  ? `\nExpected signature: ${preparedCatalog.getCompactSignature(listDesc)}`
                  : ''
                throw new Error(`Invalid agents.list filter: ${filterParsed.error.message}${sig}`)
              }
              const filter = filterParsed.data
              let runs
              try {
                runs = await options.agents.list(filter.state ? { states: [filter.state] } : {})
              } catch (listErr) {
                executedInnerCalls.push({ path: 'agents.list', ok: false })
                throw listErr
              }
              const agentResult = runs
                .filter((run) => filter.role === undefined || run.role === filter.role)
                .map(({ runId, assignmentId, workerId, role, state }) => {
                  const entry: JsonObject = { runId, workerId, role, state }
                  if (preparedCatalog.agentOptions.coordination && assignmentId) {
                    entry.assignmentId = assignmentId
                  }
                  return entry
                })
              innerRawBytes += Buffer.byteLength(JSON.stringify(agentResult), 'utf8')
              executedInnerCalls.push({ path: 'agents.list', ok: true })
              sawStructuredInnerCall = true
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              return agentResult
            }

            if (request.kind === 'store') {
              throw new Error(
                'Branch store (`store.*`) is not configured for this RunCode session.'
              )
            }

            // request.kind === 'tool'
            const descriptor = resolveToolDescriptorForCall(
              descriptors,
              request.toolName,
              request.args
            )
            const callPath =
              descriptor !== undefined
                ? codeModeToolPath(descriptor)
                : meta.namespace === 'mcp'
                  ? `mcp.${meta.method}`
                  : `${meta.namespace}.${meta.method}`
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

            let nested
            try {
              nested = await options.runner.invoke({
                parentToolCallId: toolCallId,
                toolCallId: innerCallId,
                toolName: request.toolName,
                input: request.args,
                signal: rpcSignal,
                preApproved,
                onOutputDelta: reportProgress,
                telemetry: options.telemetry,
                seq,
                namespace: request.namespace,
                method: request.method
              })
            } catch (invokeErr) {
              executedInnerCalls.push({ path: callPath, ok: false })
              throw invokeErr
            }
            innerRawBytes += nested.rawBytes

            if (nested.isError) {
              executedInnerCalls.push({ path: callPath, ok: false })
              if (nested.errorKind === 'denied' || nested.errorKind === 'blocked') {
                failureStatus = nested.errorKind
              }
              if (nested.errorKind === 'validation' && descriptor !== undefined) {
                const signature = preparedCatalog.getCompactSignature(descriptor)
                throw new Error(`${nested.output}\nExpected signature: ${signature}`)
              }
              throw new Error(nested.output)
            }

            executedInnerCalls.push({ path: callPath, ok: true })
            if (nested.structuredContent !== undefined) {
              sawStructuredInnerCall = true
            }

            if (
              didToolCallMutateWorkspace(
                request.toolName,
                nested.effectiveInput ?? request.args,
                isReadOnlyBash
              )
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
        const drainedFailureHints = options.drainCollectedHints?.(toolCallId) ?? []
        signal.throwIfAborted()
        const failureSections: string[] = [errorText]
        if (replayResult.consoleOutput.length > 0) {
          failureSections.push(
            `[Console output before failure]\n${sliceUtf8Prefix(replayResult.consoleOutput, 2048)}`
          )
        }
        if (executedInnerCalls.length > 0) {
          failureSections.push(formatExecutedCallsReceipt(executedInnerCalls))
        }
        const failureBaseText = failureSections.join('\n\n')
        const uniqueFailureHints = collectUniqueHints(drainedFailureHints, failureBaseText)
        if (
          sawStructuredInnerCall &&
          failureBaseText.includes('[object Object]') &&
          !uniqueFailureHints.includes(OBJECT_COERCION_HINT)
        ) {
          uniqueFailureHints.push(OBJECT_COERCION_HINT)
        }
        if (uniqueFailureHints.length > 0) {
          failureSections.push(uniqueFailureHints.join('\n'))
        }
        const withFailureContext = failureSections.join('\n\n')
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
        throw new ToolExecutionFailureError(withFailureContext, {
          errorKind: replayResult.errorKind === 'denied' ? 'denied' : 'execution',
          details: failureDetails
        })
      }

      const rawCollectedHints = options.drainCollectedHints?.(toolCallId) ?? []
      signal.throwIfAborted()
      const baseCombinedOutput = combineRunCodeOutputs(
        replayResult.consoleOutput,
        replayResult.value
      )
      const collectedHints = collectUniqueHints(rawCollectedHints, baseCombinedOutput)
      if (
        sawStructuredInnerCall &&
        baseCombinedOutput.includes('[object Object]') &&
        !collectedHints.includes(OBJECT_COERCION_HINT)
      ) {
        collectedHints.push(OBJECT_COERCION_HINT)
      }
      const combinedOutput =
        collectedHints.length > 0
          ? baseCombinedOutput.length > 0
            ? `${baseCombinedOutput}\n${collectedHints.join('\n')}`
            : collectedHints.join('\n')
          : baseCombinedOutput
      const finalized = finalizeRunCodeOutput(
        combinedOutput,
        options.onSpillObservation,
        previewJson,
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
  type CodeModeIfcSinkDecision,
  type CodeModeIfcSinkEvalInput,
  type CodeModeIfcTaintObservation,
  type CodeModeIfcTaintObserveInput,
  type CodeModeSandboxPosture,
  createRunCodeTool,
  createStepApprovalBridge,
  type RunCodeApprovalRequest,
  type RunCodeInput,
  type RunCodeOutput,
  RunCodeOutputSchema,
  type RunCodeSpillResult,
  type RunCodeToolOptions
}
