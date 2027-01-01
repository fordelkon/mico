import type { TelemetryContext, ToolOutputDelta } from '@mico/agent-core'
import type { JsonObject } from '@mico/ai-providers'
import {
  type CodeModeAgentOp,
  type CodeModePendingApprovalStep,
  type CodeModePreApprovedDecision,
  type CodeModeReplayBridge,
  type CodeModeReplayInvokeContext,
  type CodeModeReplayLog,
  type CodeModeReplayStorePort,
  type CodeModeStepApprovalOutcome,
  type CodeModeStoredReplayRecord,
  type CodeModeToolDescriptor,
  type CodeModeUnifiedRpcRequest,
  normalizeRequestAsJson,
  type PreparedCodeModeCatalog
} from '@mico/code-mode'
import type { CodeModeNamespace } from '@mico/protocol'
import * as z from 'zod'
import {
  evaluateIfcSinkPolicy,
  observeIfcTaintUpdate
} from '../../governance/policy/ifc-sink-policy'
import type { ToolApprovalRequest } from '../../governance/policy/types'
import type { SandboxPosture } from '../../governance/sandbox/sandbox-posture'
import type { ToolExecutionContext } from '../core/contract'
import type {
  CodeModeApprovalPreflight,
  CodeModeApprovalPromptHost,
  NestedToolCallRunner
} from '../execution/nested-runner'

const NonEmptyStringSchema = z.string().min(1)

type RunCodeApprovalRequest = {
  readonly toolCallId: string
  readonly approvalWait?: ToolExecutionContext['approvalWait']
  readonly step: CodeModePendingApprovalStep<CodeModeUnifiedRpcRequest>
  readonly preflight?: Extract<CodeModeApprovalPreflight, { readonly status: 'needs_approval' }>
  readonly hardline?: boolean
}

type StepApprovalHandler = (
  request: RunCodeApprovalRequest,
  signal: AbortSignal
) => Promise<CodeModeStepApprovalOutcome>

type RpcNamespaceAndMethod = {
  readonly namespace: CodeModeNamespace
  readonly method: string
  readonly toolName: string
}

type MutableReplayTaintUpdate = {
  privateRead?: boolean
  untrustedIngested?: boolean
}

function createStepApprovalBridge(host: CodeModeApprovalPromptHost): StepApprovalHandler {
  return async ({ toolCallId, step, preflight, approvalWait }, signal) => {
    const request: ToolApprovalRequest = preflight?.request ?? {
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

type ToolRequest = Extract<CodeModeUnifiedRpcRequest, { kind: 'tool' }>

function toolFacts(request: ToolRequest, descriptor?: CodeModeToolDescriptor) {
  return {
    toolName: request.toolName,
    isOpenWorldMcp: descriptor?.mcp !== undefined ? descriptor.openWorld !== false : undefined,
    isReadOnlyMcp: descriptor?.mcp !== undefined ? descriptor.readOnly === true : undefined,
    command: NonEmptyStringSchema.safeParse(request.args.command).data
  }
}

type ReplayBridge = CodeModeReplayBridge<CodeModeUnifiedRpcRequest>

function createReplayPolicy(
  options: {
    readonly runner: NestedToolCallRunner
    readonly sandboxPosture?: SandboxPosture
    readonly telemetry?: TelemetryContext
  },
  { toolCallId, signal }: ToolExecutionContext,
  preparedCatalog: PreparedCodeModeCatalog,
  agentOps: readonly CodeModeAgentOp[],
  stepId: (seq: number) => string,
  reportProgress: (delta: ToolOutputDelta) => void
) {
  let blockedRpcCalls = 0
  const pendingPreflights = new Map<
    number,
    Pick<RunCodeApprovalRequest, 'preflight' | 'hardline'>
  >()
  const descriptorFor = (request: ToolRequest) =>
    resolveToolDescriptorForCall(preparedCatalog.descriptors, request.toolName, request.args)
  const nestedCall = (request: ToolRequest, seq: number, callSignal: AbortSignal) => ({
    toolCallId: stepId(seq),
    parentToolCallId: toolCallId,
    toolName: request.toolName,
    input: request.args,
    signal: callSignal,
    onOutputDelta: reportProgress,
    telemetry: options.telemetry,
    seq,
    namespace: request.namespace,
    method: request.method
  })

  const needsApproval: NonNullable<ReplayBridge['needsApproval']> = async (rpc, replayCtx) => {
    const request = resolveAgentAlias(rpc, agentOps)
    if (request.kind !== 'tool') return false
    const descriptor = descriptorFor(request)
    const ifcDecision = evaluateIfcSinkPolicy({
      ...toolFacts(request, descriptor),
      taint: {
        privateDataRead: replayCtx.taint.privateRead,
        untrustedExternalIngested: replayCtx.taint.untrustedIngested
      },
      memoryEnforcement: NonEmptyStringSchema.safeParse(request.args.enforcement).data,
      sandboxPosture: options.sandboxPosture
    })
    if (ifcDecision.decision === 'block') {
      blockedRpcCalls += 1
      throw new Error(ifcDecision.reason)
    }

    const preflight = await options.runner.preflight(nestedCall(request, replayCtx.seq, signal))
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

    const review = preflight.status === 'needs_approval' ? preflight : undefined
    const guard = ifcDecision.decision === 'ask' ? ifcDecision : undefined
    if (!guard && !review) return false

    pendingPreflights.set(replayCtx.seq, { preflight: review, hardline: guard?.hardline ?? false })
    // Keep the authorized scope visible alongside the information-flow warning.
    const reasons = new Set([guard?.reason, review?.request?.reason ?? review?.reason])
    return { needsApproval: true, reason: [...reasons].filter(Boolean).join('\n') }
  }

  const classifyTaint: NonNullable<ReplayBridge['classifyTaint']> = (request) => {
    if (request.kind !== 'tool') return undefined
    const observation = observeIfcTaintUpdate(toolFacts(request, descriptorFor(request)))
    const out: MutableReplayTaintUpdate = {}
    if (observation.privateDataRead) out.privateRead = true
    if (observation.untrustedExternalIngested) out.untrustedIngested = true
    return out
  }

  function invokeTool(
    request: ToolRequest,
    rpcSignal: AbortSignal,
    seq: number,
    consent?: CodeModeReplayInvokeContext['preApproved']
  ) {
    const preApproved: CodeModePreApprovedDecision | undefined = consent
      ? {
          approved: true,
          expectedInput:
            consent.modifiedInput ?? pendingPreflights.get(seq)?.preflight?.input ?? request.args,
          modifiedInput: consent.modifiedInput,
          sessionRule: consent.sessionRule,
          grant: consent.grant
        }
      : undefined

    return options.runner.invoke({ ...nestedCall(request, seq, rpcSignal), preApproved })
  }

  return {
    needsApproval,
    classifyTaint,
    descriptorFor,
    invokeTool,
    pendingApproval: (seq: number) => pendingPreflights.get(seq),
    get blockedRpcCalls() {
      return blockedRpcCalls
    }
  }
}

export {
  AGENT_TOOLS,
  createReplayPolicy,
  createStepApprovalBridge,
  getRpcNamespaceAndMethod,
  persistReplayRecordSafe,
  resolveAgentAlias,
  type RunCodeApprovalRequest,
  type StepApprovalHandler
}
