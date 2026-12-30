import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type {
  ContextProjectionCompactionDecision,
  ContextProjectionOptionalDecision,
  ContextProjectionPlanFence,
  ContextProjectionSnapshot,
  ContextProjectionYoungDaly
} from '@mico/protocol'
import type { LatchedScopedGuidance, SessionTurnState } from '../session-runtime'
import {
  buildContextProjectionSnapshot,
  type BuildContextProjectionInput,
  type ContextBuilder,
  type ProjectionTraceCollector
} from '../../context/context-builder'
import type { FoldableSpan } from '../../context/observations/foldable-spans'
import type { MemoryTaskPhase } from '../../memory/schema'
import type { PreparedProviderInput } from '../../context/compression/budget-projection'
import type { ReplayAnchorReconcileResult } from '../../context/replay-anchors'
import type { TurnRunHandle } from '../../ports'
import type { PromptPreset } from '../../prompt/system-prompt'
import { redactSecrets } from '../../security/secret-redactor'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import {
  formatStepOptionalDecision,
  type OptionalReferenceAdmissionState
} from './reference-admission'
import { estimateMessagesTokens, type Ring1PrefixBundle } from './ring-assembly'

interface ProjectionTurnBinding {
  readonly acceptedHandle: Pick<TurnRunHandle, 'runId' | 'profile'>
  readonly userRequestText: string
  readonly ring1: Ring1PrefixBundle
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly mcpToolCount: number
  readonly catalogFailed: boolean
  readonly persistedConstraintCount: number
  readonly taskPhase: MemoryTaskPhase
  readonly latchedScopedGuidance: readonly LatchedScopedGuidance[]
  readonly admission: OptionalReferenceAdmissionState
  readonly effectivePreset: PromptPreset
  readonly effectiveCacheRetention: CacheRetention
  readonly wireProtocol: string | undefined
  readonly cacheTtlMs: number | undefined
  readonly sessionState: SessionTurnState | undefined
}

interface RecordStepProjectionInput {
  readonly turn: ProjectionTurnBinding
  readonly stepNum: number
  readonly now: number
  readonly stepBuilder: ContextBuilder
  readonly prepared: PreparedProviderInput
  readonly trace: ProjectionTraceCollector
  readonly memoryMessages: readonly ChatProviderMessage[]
  readonly midTurnCompactedCount: number
  readonly verifyNudgeDecision: ContextProjectionOptionalDecision | undefined
  readonly runtimeMeterDecision: ContextProjectionOptionalDecision
  readonly resolvedToolChoice: 'auto' | 'none'
  readonly toolsAllowed: boolean
  readonly toolsPinnedForCache: boolean
  readonly thinkingEffort: ThinkingSelection
  readonly thinkingEffortOriginal: ThinkingSelection | undefined
  readonly thinkingEffortOverrideReason: string | undefined
  readonly activeExtensions: readonly string[] | undefined
  readonly idleTtlExpired: boolean
  readonly idleElapsedMs: number | undefined
  readonly midTurnSnipEnabled: boolean
  readonly anchorReconcile: ReplayAnchorReconcileResult
  readonly lastStepFinalEstimatedTokens: number | undefined
  readonly compactionDecision: ContextProjectionCompactionDecision | undefined
  readonly foldableSpans: readonly FoldableSpan[] | undefined
  readonly planFence: ContextProjectionPlanFence | undefined
  readonly stepsSinceLastVerify: number
  readonly recommendedVerifyInterval: number | undefined
  readonly unverifiedModifiedFiles: number
}

function recordStepProjectionSnapshot(input: RecordStepProjectionInput): ContextProjectionSnapshot {
  const { turn, stepNum, midTurnCompactedCount } = input
  const { ring1, admission } = turn
  const recalledMemoryTokens = estimateMessagesTokens(input.memoryMessages)
  const memoryUnavailable = input.memoryMessages.some((msg) =>
    msg.parts.some(
      (part) => part.type === 'text' && part.text.includes('Saved memory is unavailable')
    )
  )
  const scopedGuidanceTokens = estimateMessagesTokens(
    turn.latchedScopedGuidance.map((item) => item.message)
  )
  const decisions: ContextProjectionOptionalDecision[] = [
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
          ? `${turn.latchedScopedGuidance.length} tail-latched scoped ${turn.latchedScopedGuidance.length === 1 ? 'file' : 'files'}`
          : 'No subdirectory guidance triggered yet'
    },
    ...(input.verifyNudgeDecision ? [input.verifyNudgeDecision] : []),
    input.runtimeMeterDecision
  ]

  const youngDaly: ContextProjectionYoungDaly = {
    stepsSinceLastVerify: input.stepsSinceLastVerify,
    recommendedInterval: input.recommendedVerifyInterval ?? null,
    unverifiedModifiedFiles: input.unverifiedModifiedFiles
  }

  const projectionInput: BuildContextProjectionInput = {
    stepIndex: stepNum,
    createdAt: input.now,
    runId: turn.acceptedHandle.runId,
    modelId: turn.acceptedHandle.profile.modelId,
    providerId: turn.acceptedHandle.profile.providerId,
    userPromptText: turn.userRequestText,
    entries: input.stepBuilder.getEntries(),
    messages: input.prepared.request.messages,
    tools: input.prepared.request.tools,
    toolChoice: input.resolvedToolChoice,
    toolsAllowed: input.toolsAllowed,
    toolsPinnedForCache: turn.wireProtocol === 'ollama' ? false : input.toolsPinnedForCache,
    thinkingEffort: input.thinkingEffort,
    thinkingEffortOriginal: input.thinkingEffortOriginal,
    thinkingEffortOverrideReason: input.thinkingEffortOverrideReason,
    activeExtensions: input.activeExtensions,
    promptPreset: turn.effectivePreset,
    taskPhase: turn.taskPhase,
    cacheRetention: turn.effectiveCacheRetention,
    wireProtocol: turn.wireProtocol,
    measurement: input.prepared.measurement,
    trace: input.trace,
    decisions,
    idleTtlExpired: input.idleTtlExpired,
    idleElapsedMs: input.idleElapsedMs,
    cacheTtlMs: turn.cacheTtlMs,
    midTurnSnipEnabled: input.midTurnSnipEnabled,
    reclaimedObservationTokens: input.prepared.reclaimedObservationTokens,
    calibrationFactor: turn.sessionState?.usageCalibration.factor ?? 1,
    calibrationSamples: turn.sessionState?.usageCalibration.samples ?? 0,
    anchorReconcile: input.anchorReconcile,
    previousStepEstimatedTokens: input.lastStepFinalEstimatedTokens,
    compactionDecision: input.compactionDecision,
    foldableSpans: input.foldableSpans?.map((span) => ({
      spanKey: span.spanKey,
      label: span.label,
      toolCount: span.toolCount,
      estimatedTokens: span.estimatedTokens
    })),
    sessionTaint: turn.sessionState
      ? {
          privateDataRead: turn.sessionState.privateDataRead,
          untrustedExternalIngested: turn.sessionState.untrustedExternalIngested
        }
      : undefined,
    planFence: input.planFence,
    youngDaly,
    redactText: redactSecrets
  }

  const snapshot = buildContextProjectionSnapshot(projectionInput)
  const cm = turn.sessionState?.codeModeMetrics
  if (cm && cm.invocations > 0) {
    const note = `Code Mode ran ${cm.invocations} time(s) with ${cm.liveRpcCalls} live RPCs, ${cm.replayedRpcCalls} replays and ${cm.blockedRpcCalls} blocked calls. Results measured ${cm.rawResultBytes} bytes before selection and ${cm.selectedResultBytes} bytes inline.`
    snapshot.pipeline.wireNotes = snapshot.pipeline.wireNotes
      ? [...snapshot.pipeline.wireNotes, note]
      : [note]
  }
  return snapshot
}

export { recordStepProjectionSnapshot }
export type { ProjectionTurnBinding }
