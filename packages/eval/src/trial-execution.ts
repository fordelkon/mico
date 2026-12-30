import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  type AgentEvent,
  createTelemetryCollector,
  type TelemetryCollector,
  type TelemetryContext,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'
import {
  type AgentSessionCompactionResult,
  createAgentSession,
  createLocalBashOperations,
  type Extension,
  isActiveSubagentState,
  isVerificationInput,
  parseEvictionLandmarksSection,
  parsePinnedConstraintsSection,
  resolveSandboxPosture,
  type SessionOptions,
  type WorkspaceOperations,
  WorktreePool
} from '@mico/agent-runtime'
import type { CodeModeExecutionEvent, CodeModeMetrics, ContextMeasurement } from '@mico/protocol'
import * as z from 'zod'
import { createCollaborationTracker } from './collaboration'
import { createCoordinationTracker } from './coordination'
import { createFaultProbe, type FaultProbe, type FaultProbeReport } from './fault-probe'
import { captureEditableFilesSnapshot } from './grader'
import { type EvalContextBucketSummary, summarizeContextWaterfall } from './profiler'
import { resolveTrialConfig } from './trial-config'
import type { EvalArm, EvalScenario, EvalTrajectoryStep } from './types'

interface TrialExecutionOptions {
  scenario: EvalScenario
  arm: EvalArm
  repeatIndex: number
  provider: ChatProvider
  trialTimeoutMs: number
  defaultMaxSteps: number
  denyNetwork?: boolean
  sandboxFailClosed?: boolean
}

const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})
const ToolTargetPathSchema = z.object({
  file_path: z.string().min(1).optional(),
  path: z.string().min(1).optional()
})
const ReadToolInputSchema = z.object({
  file_path: z.string().min(1),
  offset: z.number().optional(),
  limit: z.number().optional()
})

function normalizeTrajectoryPath(workspaceDir: string, rawPath: string): string {
  const abs = resolve(workspaceDir, rawPath)
  const rel = relative(workspaceDir, abs).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : rawPath.replaceAll('\\', '/')
}

function trajectoryStep(
  workspaceDir: string,
  trace: ToolExecutionTrace,
  turn: number,
  step: number,
  isVerification: boolean
): EvalTrajectoryStep {
  const target = ToolTargetPathSchema.safeParse(trace.input).data
  const path = target?.file_path ?? target?.path
  return {
    turn,
    step: Math.max(1, step),
    toolName: trace.toolName,
    isError: trace.isError,
    ...(path !== undefined && { targetPath: normalizeTrajectoryPath(workspaceDir, path) }),
    ...(trace.errorKind !== undefined && { errorKind: trace.errorKind }),
    ...(isVerification && { isVerification: true })
  }
}

type ToolObservation = Pick<ToolExecutionTrace, 'toolName' | 'input' | 'isError'>

function createTrialRecorder(workspaceDir: string, collector: TelemetryCollector) {
  let readCalls = 0
  let redundantReadCalls = 0
  const readKeysByPath = new Map<string, Set<string>>()
  let editCalls = 0
  let editFailures = 0
  let bashCalls = 0
  let verificationRuns = 0
  let nonVerificationToolFailures = 0
  let verifiedAfterLastEdit = false
  let currentTurn = 1
  let currentStep = 0
  const trajectory: EvalTrajectoryStep[] = []
  const completedPrograms = new Map<string, CodeModeMetrics>()
  const codeMode = {
    invocations: 0,
    measuredInvocations: 0,
    failedInvocations: 0,
    failedInnerCalls: 0,
    epochsRun: 0,
    liveRpcCalls: 0,
    replayedRpcCalls: 0,
    blockedRpcCalls: 0,
    rawResultBytes: 0,
    selectedResultBytes: 0,
    durationMs: 0
  }

  function recordProgram(trace: ToolExecutionTrace): void {
    codeMode.invocations++
    if (trace.isError) codeMode.failedInvocations++
    // Validation can reject a program before the runtime reports any counters.
    const metrics = completedPrograms.get(trace.toolCallId)
    if (!metrics) return
    completedPrograms.delete(trace.toolCallId)
    codeMode.measuredInvocations++
    codeMode.epochsRun += metrics.epochsRun
    codeMode.liveRpcCalls += metrics.liveRpcCalls
    codeMode.replayedRpcCalls += metrics.replayedRpcCalls
    codeMode.blockedRpcCalls += metrics.blockedRpcCalls
    codeMode.rawResultBytes += metrics.rawResultBytes
    codeMode.selectedResultBytes += metrics.selectedResultBytes
    codeMode.durationMs += metrics.durationMs
  }

  function recordRead(trace: ToolObservation): void {
    readCalls += 1
    if (trace.isError) return
    const read = ReadToolInputSchema.safeParse(trace.input).data
    if (!read) return
    const path = resolve(workspaceDir, read.file_path)
    const key = `${read.offset ?? 1}:${read.limit ?? 'all'}`
    const windows = readKeysByPath.get(path) ?? new Set<string>()
    if (windows.has(key)) redundantReadCalls += 1
    windows.add(key)
    readKeysByPath.set(path, windows)
  }

  function recordEdit(trace: ToolObservation): void {
    editCalls += 1
    if (trace.isError) {
      editFailures += 1
      return
    }
    // An applied multi-file plan has no single target path in the tool input.
    verifiedAfterLastEdit = false
    const target = FilePathInputSchema.safeParse(trace.input).data
    if (target) readKeysByPath.delete(resolve(workspaceDir, target.file_path))
    else if (trace.toolName === 'ApplyEditPlan') readKeysByPath.clear()
  }

  function recordMetrics(
    trace: ToolObservation,
    options?: { readonly skipNonVerificationFailure?: boolean }
  ): boolean {
    const isVerification = trace.toolName === 'Bash' && isVerificationInput(trace.input)
    if (trace.toolName === 'Read') recordRead(trace)
    if (
      trace.toolName === 'Edit' ||
      trace.toolName === 'Write' ||
      trace.toolName === 'ApplyEditPlan'
    ) {
      recordEdit(trace)
    }
    if (trace.toolName === 'Bash') bashCalls += 1
    if (isVerification) {
      verificationRuns += 1
      verifiedAfterLastEdit = !trace.isError
    } else if (trace.isError && !options?.skipNonVerificationFailure) {
      nonVerificationToolFailures += 1
    }
    return isVerification
  }

  // Track RunCode invocations that already recorded an inner non-verification failure so an
  // uncaught inner error bubbling out of RunCode is not double-counted on outer completion.
  const programsWithInnerNonVerificationFailure = new Set<string>()

  function record(event: AgentEvent): void {
    if (event.type === 'retry') collector.recordRetry()
    if (event.type === 'step_start') currentStep = event.step
    if (event.type !== 'tool_execution_end') return
    const { trace } = event.execution
    let skipNonVerificationFailure = false
    if (trace.toolName === 'RunCode') {
      recordProgram(trace)
      skipNonVerificationFailure = programsWithInnerNonVerificationFailure.delete(trace.toolCallId)
    }
    const isVerification = recordMetrics(trace, { skipNonVerificationFailure })
    trajectory.push(trajectoryStep(workspaceDir, trace, currentTurn, currentStep, isVerification))
  }

  // Join the effective input to the live RPC's terminal event. Replays never start a new RPC.
  // Only outer calls enter the trajectory, so a nested MCP dispatch cannot look like a bypass.
  const liveInputs = new Map<string, ToolObservation['input']>()
  const nestedResults: Extension = {
    name: 'eval-nested-results',
    setup(api) {
      api.onToolResult(({ toolCallId, input }) => {
        if (liveInputs.has(toolCallId)) liveInputs.set(toolCallId, input)
      })
    }
  }
  function onCodeModeEvent(event: CodeModeExecutionEvent): void {
    if (event.type === 'completed') {
      completedPrograms.set(event.toolCallId, event.metrics)
      return
    }
    if (event.type !== 'inner_call') return
    const { toolCallId, toolName, status } = event.call
    if (status === 'running') {
      liveInputs.set(toolCallId, {})
      return
    }
    if (status === 'replayed' || status === 'paused_approval') return
    const input = liveInputs.get(toolCallId)
    if (!input) return
    liveInputs.delete(toolCallId)
    const isError = status !== 'completed'
    if (isError) codeMode.failedInnerCalls++
    const isVerification = recordMetrics({ toolName, input, isError })
    if (isError && !isVerification) {
      programsWithInnerNonVerificationFailure.add(event.toolCallId)
    }
  }

  return {
    record,
    nestedResults,
    onCodeModeEvent,
    startTurn(turn: number) {
      currentTurn = turn
      currentStep = 0
    },
    snapshot() {
      return {
        trajectory,
        codeMode: codeMode.invocations > 0 ? codeMode : undefined,
        readCalls,
        redundantReadCalls,
        editCalls,
        editFailures,
        bashCalls,
        verificationRuns,
        nonVerificationToolFailures,
        verifiedAfterLastEdit
      }
    }
  }
}

function trialSessionOptions(
  input: TrialExecutionOptions,
  workspaceDir: string,
  sessionId: string,
  telemetry: TelemetryContext,
  recorder: ReturnType<typeof createTrialRecorder>,
  onStepContextMeasurement: (measurement: ContextMeasurement) => void,
  worktreePool?: WorktreePool
) {
  const { scenario, arm, provider, trialTimeoutMs, defaultMaxSteps } = input
  const config = resolveTrialConfig(arm, input, scenario)
  const effectiveMaxSteps = config.maxSteps ?? defaultMaxSteps
  const baseExtensions = arm.createExtensions
    ? [
        ...arm.createExtensions({
          provider,
          maxSteps: effectiveMaxSteps,
          timeoutMs: trialTimeoutMs,
          telemetry
        })
      ]
    : arm.extensions
      ? [...arm.extensions]
      : []

  const { faultRules, sandbox, denyNetwork, sandboxFailClosed: failClosed } = config
  const faultProbe: FaultProbe | undefined =
    faultRules && faultRules.length > 0
      ? createFaultProbe({ rules: faultRules, workspaceDir })
      : undefined
  if (faultProbe) {
    baseExtensions.push(faultProbe.createExtension())
  }
  const bashOptions = { sandbox, denyNetwork, failClosed }
  const { engine: activeSandbox, networkPolicy } = resolveSandboxPosture(bashOptions)
  const networkIsolated = activeSandbox !== 'none' && networkPolicy === 'deny'

  const baseOperations: WorkspaceOperations | undefined =
    sandbox !== 'none' ? { bash: createLocalBashOperations(bashOptions) } : undefined
  const operations = faultProbe ? faultProbe.wrapOperations(baseOperations ?? {}) : baseOperations

  const { codeMode, subagents: subagentConfig, toolProfile: effectiveToolProfile } = config
  const observePrograms = effectiveToolProfile === 'full' && codeMode !== 'off'
  if (observePrograms) baseExtensions.push(recorder.nestedResults)

  const { mcpTools } = scenario
  const sessionOptions: SessionOptions = {
    provider,
    cwd: workspaceDir,
    sessionId,
    thinkingEffort: arm.thinkingEffort ?? 'none',
    tools: {
      profile: effectiveToolProfile,
      codeMode,
      onCodeModeEvent: observePrograms ? recorder.onCodeModeEvent : undefined,
      mcp: mcpTools?.length ? { snapshot: () => mcpTools } : undefined,
      operations
    },
    policy: { approval: config.approval },
    limits: { maxSteps: effectiveMaxSteps, stepStallTimeoutMs: config.stepStallTimeoutMs },
    context: {
      promptPreset: arm.promptPreset ?? 'standard',
      discoverGuidance: config.discoverGuidance,
      discoverSkills: config.discoverSkills,
      cacheRetention: config.cacheRetention,
      enableObservations: arm.enableObservations,
      applicationInputBudgetTokens: arm.applicationInputBudgetTokens,
      autoCompaction: arm.autoCompaction,
      appendSystemPrompt: arm.appendSystemPrompt,
      onStepContextMeasurement
    },
    extensionHookTimeoutMs: arm.extensionHookTimeoutMs,
    extensions: baseExtensions.length > 0 ? baseExtensions : undefined,
    telemetry
  }
  const delegation = {
    runs: 0,
    peakActive: 0,
    ...(scenario.trajectoryAssertions?.requiredDelegationDepth !== undefined && {
      maxCompletedDepth: 0
    })
  }
  const collaboration = scenario.collaboration && createCollaborationTracker(scenario.collaboration)
  const coordination = subagentConfig?.coordination ? createCoordinationTracker() : undefined
  if (subagentConfig !== undefined) {
    const runs = new Set<string>()
    const active = new Set<string>()
    sessionOptions.subagents = {
      ...subagentConfig,
      eventSink: {
        emit(event) {
          collaboration?.observe(event)
          coordination?.observe(event)
          if (event.type !== 'run_snapshot') return
          const { runId, state } = event.run
          runs.add(runId)
          if (isActiveSubagentState(state)) active.add(runId)
          else active.delete(runId)
          delegation.runs = runs.size
          delegation.peakActive = Math.max(delegation.peakActive, active.size)
          if (
            delegation.maxCompletedDepth !== undefined &&
            state === 'completed' &&
            event.run.summary?.trim()
          ) {
            delegation.maxCompletedDepth = Math.max(
              delegation.maxCompletedDepth,
              event.run.delegationDepth
            )
          }
        }
      },
      ...(worktreePool !== undefined && {
        worktreePool
      })
    }
  }
  return {
    sessionOptions,
    effectiveMaxSteps,
    activeSandbox,
    networkIsolated,
    faultProbe,
    collaboration,
    coordination,
    delegation
  }
}

// Step events belong to this prompt. The scheduled summary is billed separately.
function measureTurn(turn: number, events: readonly AgentEvent[]) {
  const steps = events.filter((event) => event.type === 'step_end')
  function sum(field: 'totalTokens' | 'inputTokens'): number | null {
    if (!steps.length) return null
    let total = 0
    for (const step of steps) {
      const value = step.usage?.[field]
      if (value === undefined || !Number.isFinite(value) || value < 0) return null
      total += value
    }
    return total
  }
  return {
    turn,
    steps: steps.length,
    continuations: events.filter((event) => event.type === 'continuation_injected').length,
    totalTokens: sum('totalTokens'),
    uncachedInput: sum('inputTokens')
  }
}

function checkpointMetrics(
  checkpoint: Pick<AgentSessionCompactionResult, 'summary' | 'pinnedConstraints'>
) {
  const { summary, pinnedConstraints } = checkpoint
  return {
    compactionPinnedConstraints:
      pinnedConstraints?.length ??
      (summary === undefined ? 0 : parsePinnedConstraintsSection(summary).length),
    compactionEvictionLandmarks:
      summary === undefined ? 0 : parseEvictionLandmarksSection(summary).length
  }
}

/** Keep partial observations on execution errors. Session setup and disposal errors still propagate. */
async function executeTrial(input: TrialExecutionOptions, workspaceDir: string) {
  const { scenario, arm, repeatIndex, trialTimeoutMs } = input
  const sessionId = `eval-${scenario.id}-${arm.id}-r${repeatIndex}-${randomUUID().slice(0, 8)}`
  const collector = createTelemetryCollector({ traceId: sessionId })

  const recorder = createTrialRecorder(workspaceDir, collector)
  const stepContextMeasurements: ContextMeasurement[] = []
  const subagentConfig = arm.subagents ?? scenario.subagents
  let worktreePoolRootDir: string | undefined
  let worktreePool: WorktreePool | undefined
  if (subagentConfig?.enabled === true) {
    worktreePoolRootDir = await mkdtemp(join(tmpdir(), 'mico-eval-wt-'))
    worktreePool = new WorktreePool({ mainCwd: workspaceDir, poolRootDir: worktreePoolRootDir })
  }
  const {
    sessionOptions,
    effectiveMaxSteps,
    activeSandbox,
    networkIsolated,
    faultProbe,
    collaboration,
    coordination,
    delegation
  } = trialSessionOptions(
    input,
    workspaceDir,
    sessionId,
    collector.context,
    recorder,
    (measurement) => {
      stepContextMeasurements.push(measurement)
    },
    worktreePool
  )
  let runError: Error | null = null
  let timedOut = false
  let finalAssistantText = ''
  let maxStepsInTurn = 0
  let checkpoint: ReturnType<typeof checkpointMetrics> | undefined
  const compactedAfterTurns: number[] = []
  const turnUsage: ReturnType<typeof measureTurn>[] = []
  const turnSnapshots: Record<string, string>[] = []

  // Duration includes session startup and disposal. Only prompts and compactions share the timeout.
  const startedAt = performance.now()
  let session: Awaited<ReturnType<typeof createAgentSession>> | undefined
  let unsubscribe: (() => void) | undefined
  const controller = new AbortController()
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Eval trial timed out after ${trialTimeoutMs} ms.`))
  }, trialTimeoutMs)

  try {
    session = await createAgentSession(sessionOptions)
    unsubscribe = session.subscribe(recorder.record)
    const turns = scenario.turns?.length ? scenario.turns : [scenario.prompt]
    const compactTurns = new Set(scenario.compactAfterTurns)
    for (const [index, prompt] of turns.entries()) {
      const turn = index + 1
      recorder.startTurn(turn)
      const result = await session.prompt(prompt, { signal: controller.signal })
      finalAssistantText = result.text
      maxStepsInTurn = Math.max(maxStepsInTurn, result.steps.length)
      if (result.aborted) throw controller.signal.reason ?? new Error('Eval turn aborted.')
      // Defer grading until after the timed trial. Never feed checkpoint results to the agent.
      if (scenario.cumulativeTurnTests) {
        turnUsage.push(measureTurn(turn, result.events))
        turnSnapshots.push(await captureEditableFilesSnapshot(scenario, workspaceDir))
      }
      if (!compactTurns.has(turn)) continue
      const compacted = await session.history.compact({ signal: controller.signal })
      if (compacted.compacted) {
        compactedAfterTurns.push(turn)
        checkpoint = checkpointMetrics(compacted)
      }
    }

    // Automatic compaction can add checkpoints between scheduled cuts.
    const entries = session.history.tree.getBranch().filter((entry) => entry.type === 'compaction')
    const latest = entries.at(-1)
    if (latest && entries.length > compactedAfterTurns.length)
      checkpoint = checkpointMetrics(latest)
  } catch (caught) {
    if (session === undefined) {
      throw caught
    }
    runError = caught instanceof Error ? caught : new Error(String(caught))
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
    await session?.dispose()
    if (worktreePool !== undefined) {
      await worktreePool.cleanupAll().catch(() => {})
    }
    if (worktreePoolRootDir !== undefined) {
      await rm(worktreePoolRootDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const contextBuckets: EvalContextBucketSummary | null =
    summarizeContextWaterfall(stepContextMeasurements)
  const faultProbeReport: FaultProbeReport | undefined = faultProbe?.evaluateExercisedGate()

  return {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    telemetry: collector.snapshot(),
    sessionId,
    error: runError,
    timedOut,
    finalAssistantText,
    effectiveMaxSteps,
    maxStepsInTurn,
    turnSnapshots,
    turnUsage,
    compactedAfterTurns,
    checkpoint,
    activeSandbox,
    networkIsolated,
    contextBuckets,
    ...(collaboration && { workerEvidence: collaboration.snapshot() }),
    coordination: coordination?.snapshot(),
    ...(subagentConfig !== undefined && { delegation }),
    ...(faultProbeReport !== undefined && { faultProbeReport }),
    ...recorder.snapshot()
  }
}

type TrialExecution = Awaited<ReturnType<typeof executeTrial>>

export { executeTrial, type TrialExecution, type TrialExecutionOptions }
