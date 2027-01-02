import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  isMemoryUnavailableNotice,
  type ContextProjectionCompactionDecision,
  type ContextProjectionOptionalDecision,
  type ContextProjectionPlanFence,
  type ContextProjectionSnapshot,
  type ContextProjectionYoungDaly,
  type MemoryTaskPhase
} from '@mico/protocol'
import type { SessionRuntimeState } from '../session/runtime'
import { clampCalibrationFactor, scaleCalibratedTokenCount } from '../../context/budget/calibration'
import { estimateInputTokens } from '../../context/budget/estimator'
import type { FoldableSpan } from '../../context/pipeline/folding'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import type { ContextBuilder } from '../../context/assembly/context-builder'
import { buildContextProjectionSnapshot } from '../../context/diagnostics/projection-snapshot'
import { ProjectionTraceCollector } from '../../context/trace-collector'
import type { ReplayAnchorReconcileResult } from '../../context/replay-anchors'
import type { TurnRunHandle } from '../../ports/session-store'
import type { PromptPreset } from '../../context/prompt/system-prompt'
import { redactSecrets } from '../../governance/security/secret-redactor'
import type { WorkspaceDiscovery, WorkspaceSources } from './workspace-sources'
import {
  formatStepOptionalDecision,
  type OptionalReferenceAdmissionState
} from './optional-references'
import type { Ring1PrefixBundle } from './ring-assembly'
import { RECOMMENDED_VERIFY_INTERVAL } from './metering'
import type { StepPrepareDiagnostics } from './types'

interface ProjectionTurnBinding {
  readonly acceptedHandle: Pick<TurnRunHandle, 'runId' | 'profile'>
  readonly userRequestText: string
  readonly ring1: Ring1PrefixBundle
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly mcpToolCount: number
  readonly catalogFailed: boolean
  readonly persistedConstraintCount: number
  readonly taskPhase: MemoryTaskPhase
  readonly admission: OptionalReferenceAdmissionState
  readonly effectivePreset: PromptPreset
  readonly effectiveCacheRetention: CacheRetention
  readonly wireProtocol: string | undefined
  readonly cacheTtlMs: number | undefined
  readonly extensionNames: readonly string[] | undefined
  readonly sessionState: SessionRuntimeState
}

interface RecordStepProjectionInput {
  readonly turn: ProjectionTurnBinding
  readonly stepNum: number
  readonly now: number
  readonly stepBuilder: ContextBuilder
  readonly prepared: PreparedProviderInput
  readonly memoryMessages: readonly ChatProviderMessage[]
  readonly thinkingEffort: ThinkingSelection
  readonly diagnostics: StepPrepareDiagnostics | undefined
  readonly tools: {
    readonly allowed: boolean
    readonly choice: 'auto' | 'none'
    readonly pinnedForCache: boolean
  }
  readonly idle: {
    readonly expired: boolean
    readonly elapsedMs: number | undefined
  }
  readonly decisions: {
    readonly verifyNudge: ContextProjectionOptionalDecision | undefined
    readonly runtimeMeter: ContextProjectionOptionalDecision
    readonly compaction: ContextProjectionCompactionDecision | undefined
  }
  readonly state: {
    readonly midTurnCompactedCount: number
    readonly midTurnSnipEnabled: boolean
    readonly anchorReconcile: ReplayAnchorReconcileResult
    readonly lastStepFinalEstimatedTokens: number | undefined
    readonly foldableSpans: readonly FoldableSpan[] | undefined
    readonly planFence: ContextProjectionPlanFence | undefined
    readonly unverifiedModifiedFiles: number
  }
}

function buildStepProjectionSnapshot(input: RecordStepProjectionInput): ContextProjectionSnapshot {
  const { turn, stepNum, state } = input
  const { ring1, admission, sessionState } = turn
  const { midTurnCompactedCount } = state
  const recalledMemoryTokens = estimateInputTokens(input.memoryMessages)
  const memoryUnavailable = input.memoryMessages.some((msg) =>
    msg.parts.some((part) => part.type === 'text' && isMemoryUnavailableNotice(part.text))
  )
  const scopedGuidanceTokens = estimateInputTokens(
    sessionState.latchedScopedGuidance.map((item) => item.message)
  )
  const rawDecisions: ContextProjectionOptionalDecision[] = [
    {
      source: 'root_guidance',
      label: 'Root project guidance',
      status: ring1.rootGuidanceTokens > 0 ? 'admitted' : 'empty',
      tokens: ring1.rootGuidanceTokens,
      reason:
        ring1.rootGuidanceTokens > 0
          ? turn.workspace?.rootGuidanceExceedsRecommended
            ? `Admitted in Ring-1 (${((turn.workspace.rootGuidanceBytes ?? 0) / 1024).toFixed(1)} KiB, exceeds 32 KiB target)`
            : 'Admitted in Ring-1 immutable prefix'
          : 'No root AGENTS.md / CLAUDE.md found'
    },
    {
      source: 'mcp_server_map',
      label: 'L0 MCP server map',
      status: ring1.mcpMapTokens > 0 ? 'admitted' : turn.catalogFailed ? 'skipped_policy' : 'empty',
      tokens: ring1.mcpMapTokens,
      reason:
        ring1.mcpMapTokens > 0
          ? `Admitted in Ring-1 (${turn.mcpToolCount} MCP tools indexed)`
          : turn.catalogFailed
            ? 'MCP catalog unavailable (notice placed in dynamic turn context)'
            : 'No enabled MCP servers'
    },
    {
      source: 'project_references',
      label: 'Project references',
      status: ring1.projectRefTokens > 0 ? 'admitted' : 'empty',
      tokens: ring1.projectRefTokens,
      reason:
        ring1.projectRefTokens > 0
          ? 'Admitted in Ring-1 workspace context'
          : 'No configured project references'
    },
    formatStepOptionalDecision(
      admission.catalogDecision,
      stepNum,
      admission.referencesAdmittedStep,
      midTurnCompactedCount,
      true
    ),
    {
      source: 'session_constraints',
      label: 'Quarantined session constraints',
      status: ring1.constraintsTokens > 0 ? 'admitted' : 'empty',
      tokens: ring1.constraintsTokens,
      reason:
        ring1.constraintsTokens > 0
          ? `Admitted outside checkpoint wrapper (${turn.persistedConstraintCount} active)`
          : 'No active durable session constraints'
    },
    {
      source: 'recalled_memory',
      label: 'Recalled memory (4-slot)',
      status: memoryUnavailable
        ? 'skipped_policy'
        : recalledMemoryTokens > 0
          ? 'admitted'
          : 'empty',
      tokens: recalledMemoryTokens,
      reason: memoryUnavailable
        ? 'Saved memory unavailable (fallback notice emitted)'
        : recalledMemoryTokens > 0
          ? `Admitted at turn boundary (taskPhase=${turn.taskPhase})`
          : `No matching memories for taskPhase=${turn.taskPhase}`
    },
    formatStepOptionalDecision(
      admission.handoffDecision,
      stepNum,
      admission.referencesAdmittedStep,
      midTurnCompactedCount
    ),
    formatStepOptionalDecision(
      admission.matchesDecision,
      stepNum,
      admission.referencesAdmittedStep,
      midTurnCompactedCount
    ),
    {
      source: 'scoped_guidance',
      label: 'Lazy scoped AGENTS.md / DESIGN.md',
      status: scopedGuidanceTokens > 0 ? 'admitted' : 'empty',
      tokens: scopedGuidanceTokens,
      reason:
        scopedGuidanceTokens > 0
          ? `${sessionState.latchedScopedGuidance.length} tail-latched scoped ${sessionState.latchedScopedGuidance.length === 1 ? 'file' : 'files'}`
          : 'No subdirectory guidance triggered yet'
    },
    ...(input.decisions.verifyNudge ? [input.decisions.verifyNudge] : []),
    input.decisions.runtimeMeter
  ]
  const effectiveCalibrationFactor =
    sessionState.usageCalibration.samples > 0
      ? clampCalibrationFactor(sessionState.usageCalibration.factor)
      : 1
  const decisions: ContextProjectionOptionalDecision[] =
    effectiveCalibrationFactor === 1
      ? rawDecisions
      : rawDecisions.map((decision) =>
          decision.tokens > 0
            ? {
                ...decision,
                tokens: scaleCalibratedTokenCount(decision.tokens, effectiveCalibrationFactor)
              }
            : decision
        )

  const youngDaly: ContextProjectionYoungDaly = {
    stepsSinceLastVerify: sessionState.stepsSinceLastVerify,
    recommendedInterval: RECOMMENDED_VERIFY_INTERVAL ?? null,
    unverifiedModifiedFiles: state.unverifiedModifiedFiles
  }

  const activeExtensions =
    input.diagnostics?.activeExtensions ??
    (turn.extensionNames?.length ? [...turn.extensionNames] : undefined)

  const snapshot = buildContextProjectionSnapshot({
    stepIndex: stepNum,
    createdAt: input.now,
    runId: turn.acceptedHandle.runId,
    modelId: turn.acceptedHandle.profile.modelId,
    providerId: turn.acceptedHandle.profile.providerId,
    userPromptText: turn.userRequestText,
    entries: input.stepBuilder.getEntries(),
    messages: input.stepBuilder.getMessages(),
    tools: input.prepared.request.tools,
    toolChoice: input.tools.choice,
    toolsAllowed: input.tools.allowed,
    toolsPinnedForCache: input.tools.pinnedForCache,
    thinkingEffort: input.thinkingEffort,
    thinkingEffortOriginal: input.diagnostics?.thinkingEffortOriginal,
    thinkingEffortOverrideReason: input.diagnostics?.thinkingEffortOverrideReason,
    activeExtensions,
    promptPreset: turn.effectivePreset,
    taskPhase: turn.taskPhase,
    cacheRetention: turn.effectiveCacheRetention,
    wireProtocol: turn.wireProtocol,
    measurement: input.stepBuilder.measurement ?? input.prepared.measurement,
    trace: input.stepBuilder.trace ?? new ProjectionTraceCollector(),
    decisions,
    idleTtlExpired: input.idle.expired,
    idleElapsedMs: input.idle.elapsedMs,
    cacheTtlMs: turn.cacheTtlMs,
    midTurnSnipEnabled: state.midTurnSnipEnabled,
    reclaimedObservationTokens: input.prepared.reclaimedObservationTokens,
    calibrationFactor: sessionState.usageCalibration.factor,
    calibrationSamples: sessionState.usageCalibration.samples,
    anchorReconcile: state.anchorReconcile,
    previousStepEstimatedTokens: state.lastStepFinalEstimatedTokens,
    compactionDecision: input.decisions.compaction,
    foldableSpans: state.foldableSpans?.map((span) => ({
      spanKey: span.spanKey,
      label: span.label,
      toolCount: span.toolCount,
      estimatedTokens: span.estimatedTokens
    })),
    sessionTaint: {
      privateDataRead: sessionState.privateDataRead,
      untrustedExternalIngested: sessionState.untrustedExternalIngested
    },
    planFence: state.planFence,
    youngDaly,
    redactText: redactSecrets
  })
  const cm = sessionState.codeModeMetrics
  if (cm.invocations > 0) {
    const note = `Code Mode ran ${cm.invocations} time(s) with ${cm.liveRpcCalls} live RPCs, ${cm.replayedRpcCalls} replays and ${cm.blockedRpcCalls} blocked calls. Results measured ${cm.rawResultBytes} bytes before selection and ${cm.selectedResultBytes} bytes inline.`
    snapshot.pipeline.wireNotes = snapshot.pipeline.wireNotes
      ? [...snapshot.pipeline.wireNotes, note]
      : [note]
  }
  return snapshot
}

export { buildStepProjectionSnapshot }
export type { ProjectionTurnBinding }
