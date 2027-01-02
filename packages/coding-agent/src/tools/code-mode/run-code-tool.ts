import { createHash, randomUUID } from 'node:crypto'
import type { TelemetryContext, ToolOutputDelta } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  type CodeModeAgentOp,
  type CodeModeDeterministicConfig,
  type CodeModeExecutionLimits,
  type CodeModeReplayBridge,
  type CodeModeReplayLog,
  type CodeModeReplayStorePort,
  type CodeModeSandboxExecutor,
  type CodeModeStorePort,
  type CodeModeUnifiedRpcRequest,
  type CodeModeWorkerConsoleEvent,
  codeModeToolPath,
  createCodeModeReplayLog,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  executeWithApprovalReplay,
  getSharedQuickJsWarmWorkerPool,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWarmWorkerPool,
  resolvePreparedCodeModeCatalog,
  stripCodeModeTypeScript
} from '@mico/code-mode'
import {
  type CodeModeExecutionEvent,
  type CodeModeInnerCallRecord,
  type IfcTaintFlags,
  sliceUtf8Start
} from '@mico/protocol'
import {
  CodeModeInputSchema,
  SubagentRoleIdSchema,
  SubagentRunStateSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { isWorkspaceBashBlocked, type SandboxPosture } from '../../governance/sandbox-posture'
import { isReadOnlyBashCommand } from '../../governance/shell'
import type { AgentOrchestrationPort } from '../../ports/subagent-store'
import { type AgentTool, defineAgentTool, ToolValidationError } from '../contract/contract'
import { isJsonObject, parseStructuredJson } from '../output/structured-json'
import { discoverSdk } from './discovery'
import type { NestedToolCallRunner } from './nested-runner'
import {
  AGENT_TOOLS,
  createReplayPolicy,
  createStepApprovalBridge,
  getRpcNamespaceAndMethod,
  persistReplayRecordSafe,
  resolveAgentAlias,
  type RunCodeApprovalRequest,
  type StepApprovalHandler
} from './replay'
import {
  buildRunCodeResult,
  type ExecutedInnerCallEntry,
  type RunCodeOutput,
  RunCodeOutputSchema,
  type RunCodeSpillResult,
  type SpillObservation
} from './result'

const NonEmptyStringSchema = z.string().min(1)
const AgentListFilterSchema = z.strictObject({
  state: SubagentRunStateSchema.optional(),
  role: SubagentRoleIdSchema.optional()
})

type RunCodeInput = z.infer<typeof CodeModeInputSchema>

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
  readonly sandboxPosture?: SandboxPosture
  readonly telemetry?: TelemetryContext
  readonly limits?: CodeModeExecutionLimits
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly replayLog?: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
  readonly getInitialTaint?: () => Partial<IfcTaintFlags> | undefined
  readonly onTaintObserved?: (taint: IfcTaintFlags) => void
  readonly onSpillObservation?: SpillObservation
  readonly drainCollectedHints?: (parentToolCallId: string) => readonly string[]
  readonly onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  readonly requestStepApproval?: StepApprovalHandler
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

function parseJsonArrayField(value: JsonValue | undefined): readonly JsonValue[] | undefined {
  if (Array.isArray(value)) return value
  const text = NonEmptyStringSchema.safeParse(value)
  if (!text.success) return undefined
  const parsed = parseStructuredJson(text.data)
  return Array.isArray(parsed) ? parsed : undefined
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

  const specs = parseJsonArrayField(args.agents) ?? [args]
  return specs.some((spec) => {
    if (!isJsonObject(spec)) return false
    if (
      spec.role === 'coder' ||
      spec.isolationMode === 'worktree' ||
      spec.isolationMode === 'shared-workspace'
    ) {
      return true
    }
    const ownedPaths = parseJsonArrayField(spec.ownedPaths)
    return ownedPaths !== undefined && ownedPaths.length > 0
  })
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
      const agentOps: CodeModeAgentOp[] = []
      if (options.agents !== undefined) {
        for (const op of ['spawn', 'send', 'wait', 'stop'] as const) {
          if (
            rawDescriptors.some(
              (descriptor) => descriptor.hidden !== true && descriptor.name === AGENT_TOOLS[op]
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
      const { syntheticDescriptors, sdk } = preparedCatalog

      // A replay changes the VM epoch, not the identity of a call. Bound the prefix even
      // when a provider supplies a maximum-length parent id or a worker adds attribution.
      const scope = createHash('sha256').update(toolCallId).digest('base64url')
      const stepId = (seq: number): string => `cm:${scope}:${seq}`
      let currentEpoch = 1
      let pendingApproval: CodeModeInnerCallRecord | undefined
      let innerRawBytes = 0
      let mutatedWorkspace = false
      let sawStructuredInnerCall = false
      const executedInnerCalls: ExecutedInnerCallEntry[] = []
      const handleWorkerConsole = (entry: CodeModeWorkerConsoleEvent): void => {
        emitSafeCodeModeEvent(options.onCodeModeEvent, {
          type: 'console',
          toolCallId,
          epoch: currentEpoch,
          stream: entry.stream,
          chunk: sliceUtf8Start(entry.line, 16 * 1024),
          timestamp: Date.now()
        })
      }
      const baseExecutor = options.executor ?? getSharedQuickJsWarmWorkerPool()
      const executor =
        baseExecutor instanceof QuickJsWarmWorkerPool
          ? baseExecutor.withRunContext({
              manifest: preparedCatalog.workerManifest,
              onConsole: handleWorkerConsole
            })
          : baseExecutor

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

      const policy = createReplayPolicy(
        options,
        context,
        preparedCatalog,
        agentOps,
        stepId,
        reportProgress
      )
      const bridge: CodeModeReplayBridge<CodeModeUnifiedRpcRequest> = {
        needsApproval: policy.needsApproval,
        classifyTaint: policy.classifyTaint,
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
              ...meta,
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
              const result = await discoverSdk(request, options.runner, preparedCatalog)
              emitInnerCall('completed', { durationMs: Date.now() - startedAt })
              return result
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
                .map(({ runId, assignmentId, role, state }) => {
                  const entry: JsonObject = { runId, role, state }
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

            const descriptor = policy.descriptorFor(request)
            const callPath = descriptor
              ? codeModeToolPath(descriptor)
              : `${meta.namespace}.${meta.method}`
            let nested
            try {
              nested = await policy.invokeTool(request, rpcSignal, seq, invokeContext?.preApproved)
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
              didToolCallMutateWorkspace(request.toolName, nested.effectiveInput ?? request.args)
            ) {
              mutatedWorkspace = true
            }

            emitInnerCall('completed', { durationMs: nested.durationMs })
            return nested.structuredContent !== undefined
              ? nested.structuredContent
              : (parseStructuredJson(nested.output) ?? nested.output)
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
                  ...meta,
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
                  const meta = policy.pendingApproval(step.seq)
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

      return buildRunCodeResult({
        replayResult,
        runtimeKind: executor.runtimeKind,
        blockedRpcCalls: policy.blockedRpcCalls,
        innerRawBytes,
        executedInnerCalls,
        sawStructuredInnerCall,
        mutatedWorkspace,
        observedTaint,
        onSpillObservation: options.onSpillObservation,
        takeHints() {
          const hints = options.drainCollectedHints?.(toolCallId) ?? []
          signal.throwIfAborted()
          return hints
        },
        complete(metrics, error) {
          const epoch = Math.max(1, replayResult.log.epoch)
          // A declined call never reaches invoke(), which normally settles its trace.
          if (!replayResult.ok && pendingApproval && replayResult.phase === 'denied') {
            const timestamp = Date.now()
            emitSafeCodeModeEvent(options.onCodeModeEvent, {
              type: 'inner_call',
              toolCallId,
              epoch,
              call: { ...pendingApproval, status: 'denied', finishedAt: timestamp },
              timestamp
            })
          }
          const event: CodeModeExecutionEvent = {
            type: 'completed',
            toolCallId,
            epoch,
            phase: replayResult.phase,
            metrics,
            timestamp: Date.now()
          }
          if (error !== undefined) event.error = error
          emitSafeCodeModeEvent(options.onCodeModeEvent, event)
        }
      })
    }
  })
}

export {
  createRunCodeTool,
  createStepApprovalBridge,
  type RunCodeApprovalRequest,
  type RunCodeInput,
  type RunCodeOutput,
  RunCodeOutputSchema,
  type RunCodeSpillResult,
  type RunCodeToolOptions
}
