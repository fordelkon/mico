import type { ContextProjectionSnapshot, ContextProjectionStepSummary } from '@mico/protocol'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'

export function createStepSummary(
  overrides: Partial<ContextProjectionStepSummary> = {}
): ContextProjectionStepSummary {
  return {
    runId: 'run-1',
    turnOrdinal: 1,
    attempt: 1,
    stepIndex: 1,
    createdAt: 1_700_000_000_000,
    runStatus: 'completed',
    userPromptPreview: 'Explain how context projection builds the prompt',
    modelId: 'claude-sonnet-4-5',
    providerId: 'anthropic',
    estimatedInputTokens: 1_480,
    applicationInputBudgetTokens: 48_000,
    contextWindow: 200_000,
    maxTokens: 8_192,
    breakdown: {
      systemAndTools: 640,
      workspaceGuidance: 180,
      skillsAndMcpCatalog: 80,
      recalledMemory: 60,
      conversationText: 220,
      toolObservations: 300,
      reasoning: 0
    },
    blockCount: 4,
    toolCount: 2,
    shortenedToolResults: 1,
    archivedToolInputs: 0,
    snippedCount: 0,
    foldedCount: 0,
    reclaimedObservationTokens: 410,
    cacheStableBlocks: 2,
    firstDivergenceIndex: null,
    hasRuntimeMeter: false,
    reportedInputTokens: 1_100,
    reportedOutputTokens: 210,
    reportedCachedInputTokens: 350,
    reportedCacheWriteTokens: 0,
    reportedReasoningTokens: null,
    reportedTotalTokens: 1_660,
    toolCallCount: 1,
    hasDetail: true,
    ...overrides
  }
}

export function createProjectionSnapshot(
  overrides: Partial<ContextProjectionSnapshot> = {}
): ContextProjectionSnapshot {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    turnOrdinal: 1,
    attempt: 1,
    stepIndex: 2,
    createdAt: 1_700_000_001_000,
    modelId: 'claude-sonnet-4-5',
    providerId: 'anthropic',
    userPromptPreview: 'Explain how context projection builds the prompt',
    measurement: {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 1_480,
      applicationInputBudgetTokens: 48_000,
      contextWindow: 200_000,
      maxTokens: 8_192,
      shortenedToolResults: 1,
      breakdown: {
        systemAndTools: 640,
        workspaceGuidance: 180,
        skillsAndMcpCatalog: 80,
        recalledMemory: 60,
        conversationText: 220,
        toolObservations: 300,
        reasoning: 0
      }
    },
    pipeline: {
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      toolCount: 2,
      thinkingEffort: 'medium',
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      snippedCount: 0,
      foldedCount: 0,
      shortenedToolResults: 1,
      archivedToolInputs: 0,
      reclaimedObservationTokens: 410,
      calibrationFactor: 1.02,
      calibrationSamples: 2,
      firstDivergenceIndex: null,
      toolsDigestChanged: false,
      prefixCacheStableBlocks: 2,
      wireProtocol: 'anthropic-compatible',
      anthropicCacheBreakpointIndices: [3]
    },
    decisions: [
      {
        source: 'root_guidance',
        label: 'Root project guidance',
        status: 'admitted',
        tokens: 180,
        reason: 'Admitted in Ring-1 immutable prefix'
      },
      {
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        status: 'skipped_budget',
        tokens: 120,
        reason: 'Skipped: exceeds remaining input budget'
      }
    ],
    tools: [
      { name: 'Read', tokens: 240, descriptionPreview: 'Read a file from the workspace.' },
      { name: 'Grep', tokens: 160, descriptionPreview: 'Search lines matching a regex.' }
    ],
    blocks: [
      {
        index: 0,
        role: 'system',
        ring: 'ring1_system',
        source: 'system_prompt',
        bucket: 'systemAndTools',
        label: 'System prompt (standard)',
        estimatedTokens: 240,
        rawBytes: 960,
        projectedBytes: 960,
        cacheStable: true,
        transforms: [],
        parts: [
          {
            type: 'text',
            text: 'You are Mico.',
            rawBytes: 13,
            projectedBytes: 13,
            estimatedTokens: 4,
            transforms: []
          }
        ]
      },
      {
        index: 1,
        role: 'tool',
        ring: 'history',
        source: 'tool_result',
        bucket: 'toolObservations',
        label: 'Tool result: Read',
        detail: '1 result',
        estimatedTokens: 300,
        rawBytes: 4_800,
        projectedBytes: 1_200,
        transforms: ['ingest_cap', 'smart_crusher'],
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            isError: false,
            text: '{"crushed":true}',
            rawBytes: 4_800,
            projectedBytes: 1_200,
            estimatedTokens: 300,
            originalTokens: 710,
            transforms: ['ingest_cap', 'smart_crusher'],
            artifactHandle: 'abcdef0123456789abcdef01'
          }
        ]
      }
    ],
    reportedUsage: {
      inputTokens: 1_100,
      outputTokens: 210,
      reasoningTokens: null,
      cachedInputTokens: 350,
      cacheWriteTokens: 0,
      totalTokens: 1_660
    },
    ...overrides
  }
}

export function createRun(overrides: Partial<RunDiagnostics> = {}): RunDiagnostics {
  return {
    attempt: 1,
    elapsedMs: 420,
    modelSteps: 2,
    permissionDenials: 0,
    repeatedFailures: 0,
    reportedTokens: 1_250,
    sampled: false,
    status: 'completed',
    tokenSteps: 2,
    toolCalls: 1,
    toolFailures: 0,
    toolSuccesses: 1,
    turnOrdinal: 1,
    updatesApplied: 0,
    updatesReceived: 0,
    ...overrides
  }
}

export function createSessionDiagnostics(
  overrides: Partial<SessionDiagnostics> = {}
): SessionDiagnostics {
  return {
    cancelledRuns: 0,
    checkpoints: 0,
    compactionNotices: 0,
    failedRuns: 0,
    interruptedRuns: 0,
    modelSteps: 2,
    recent: [createRun({ turnOrdinal: 1, modelSteps: 2 })],
    runs: 1,
    sessionId: '00000000-0000-4000-8000-000000000001',
    toolCalls: 1,
    toolFailures: 0,
    toolSuccesses: 1,
    turns: 1,
    updatesApplied: 0,
    updatesReceived: 0,
    ...overrides
  }
}
