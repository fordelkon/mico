import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTelemetryCollector, type TelemetryContext } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'
import {
  createAgentSession,
  createLocalBashOperations,
  resolveSandboxPosture,
  type SessionOptions,
  type WorkspaceOperations,
  WorktreePool
} from '@mico/coding-agent'
import type { ContextMeasurement } from '@mico/protocol'
import type { EvalArm, EvalScenario } from '../contracts'
import { captureEditableFilesSnapshot } from '../grading/workspace'
import { resolveTrialConfig } from '../manifest/trial-config'
import { createFaultProbe, type FaultProbe, type FaultProbeReport } from '../replay/fault-probe'
import {
  type EvalContextBucketSummary,
  summarizeContextWaterfall
} from '../telemetry/context-waterfall'
import { createSubagentTelemetryTracker, type SubagentTelemetryTracker } from './subagent-telemetry'
import {
  checkpointMetrics,
  createTrialRecorder,
  measureTurn,
  type TrialRecorder
} from './trial-recorder'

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

type ResolvedTrialConfig = ReturnType<typeof resolveTrialConfig>

function trialSessionOptions(
  input: TrialExecutionOptions,
  config: ResolvedTrialConfig,
  workspaceDir: string,
  sessionId: string,
  telemetry: TelemetryContext,
  recorder: TrialRecorder,
  onStepContextMeasurement: (measurement: ContextMeasurement) => void
) {
  const { scenario, arm, provider, trialTimeoutMs, defaultMaxSteps } = input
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

  const subagentTelemetry: SubagentTelemetryTracker | undefined =
    subagentConfig !== undefined || scenario.collaboration !== undefined
      ? createSubagentTelemetryTracker({
          collaboration: scenario.collaboration,
          coordination: subagentConfig?.coordination === true,
          trackMaxCompletedDepth:
            scenario.trajectoryAssertions?.requiredDelegationDepth !== undefined
        })
      : undefined
  if (subagentConfig !== undefined && subagentTelemetry !== undefined) {
    sessionOptions.subagents = {
      ...subagentConfig,
      eventSink: {
        emit(event) {
          subagentTelemetry.observe(event)
        }
      }
    }
  }

  return {
    sessionOptions,
    effectiveMaxSteps,
    activeSandbox,
    networkIsolated,
    faultProbe,
    subagentTelemetry
  }
}

/** Keep partial observations on execution errors. Session setup and disposal errors still propagate. */
async function executeTrial(input: TrialExecutionOptions, workspaceDir: string) {
  const { scenario, arm, repeatIndex, trialTimeoutMs } = input
  const config = resolveTrialConfig(arm, input, scenario)
  const sessionId = `eval-${scenario.id}-${arm.id}-r${repeatIndex}-${randomUUID().slice(0, 8)}`
  const collector = createTelemetryCollector({ traceId: sessionId })

  const recorder = createTrialRecorder(workspaceDir, collector)
  const stepContextMeasurements: ContextMeasurement[] = []
  const setup = trialSessionOptions(
    input,
    config,
    workspaceDir,
    sessionId,
    collector.context,
    recorder,
    (measurement) => {
      stepContextMeasurements.push(measurement)
    }
  )

  let worktreePoolRootDir: string | undefined
  let worktreePool: WorktreePool | undefined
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
    if (config.subagents?.enabled === true) {
      worktreePoolRootDir = await mkdtemp(join(tmpdir(), 'mico-eval-wt-'))
      worktreePool = new WorktreePool({ mainCwd: workspaceDir, poolRootDir: worktreePoolRootDir })
    }
    const sessionOptions: SessionOptions =
      worktreePool !== undefined && setup.sessionOptions.subagents !== undefined
        ? {
            ...setup.sessionOptions,
            subagents: { ...setup.sessionOptions.subagents, worktreePool }
          }
        : setup.sessionOptions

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
  const faultProbeReport: FaultProbeReport | undefined = setup.faultProbe?.evaluateExercisedGate()
  const subagentSnapshot = setup.subagentTelemetry?.snapshot()

  return {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    telemetry: collector.snapshot(),
    sessionId,
    error: runError,
    timedOut,
    finalAssistantText,
    effectiveMaxSteps: setup.effectiveMaxSteps,
    maxStepsInTurn,
    turnSnapshots,
    turnUsage,
    compactedAfterTurns,
    checkpoint,
    activeSandbox: setup.activeSandbox,
    networkIsolated: setup.networkIsolated,
    contextBuckets,
    ...(subagentSnapshot?.workerEvidence && { workerEvidence: subagentSnapshot.workerEvidence }),
    coordination: subagentSnapshot?.coordination,
    ...(config.subagents !== undefined &&
      subagentSnapshot && { delegation: subagentSnapshot.delegation }),
    ...(faultProbeReport !== undefined && { faultProbeReport }),
    ...recorder.snapshot()
  }
}

type TrialExecution = Awaited<ReturnType<typeof executeTrial>>

export { executeTrial, type TrialExecution, type TrialExecutionOptions }
