import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentEvent, TelemetryCollector, ToolExecutionTrace } from '@mico/agent-core'
import {
  type AgentSessionCompactionResult,
  type Extension,
  isVerificationInput,
  parseEvictionLandmarksSection,
  parsePinnedConstraintsSection
} from '@mico/coding-agent'
import type { CodeModeExecutionEvent, CodeModeMetrics } from '@mico/protocol'
import * as z from 'zod'
import type { EvalTrajectoryStep } from '../contracts'
import { normalizeRelPath } from '../shared/fs'
import { EDIT_TOOL_NAMES } from '../shared/tools'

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

type ToolObservation = Pick<ToolExecutionTrace, 'toolName' | 'input' | 'isError'>

function normalizeTrajectoryPath(workspaceDir: string, rawPath: string): string {
  const abs = resolve(workspaceDir, rawPath)
  const rel = normalizeRelPath(relative(workspaceDir, abs))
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
    if (EDIT_TOOL_NAMES.has(trace.toolName)) recordEdit(trace)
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

type TrialRecorder = ReturnType<typeof createTrialRecorder>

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

export {
  checkpointMetrics,
  createTrialRecorder,
  measureTurn,
  normalizeTrajectoryPath,
  type TrialRecorder,
  trajectoryStep
}
