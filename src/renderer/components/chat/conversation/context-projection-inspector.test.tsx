import type {
  ContextMeasurement,
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionDetailRequest,
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/coding-agent/contracts'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ContextProjectionWorkbench } from './context-projection-inspector'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

function createStepSummary(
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

function createProjectionSnapshot(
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

function createRun(overrides: Partial<RunDiagnostics> = {}): RunDiagnostics {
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

function createSessionDiagnostics(overrides: Partial<SessionDiagnostics> = {}): SessionDiagnostics {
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

afterEach(() => {
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('ContextProjectionWorkbench', () => {
  it('user opens context workbench when diagnostics are loading, then sees loading status until empty report resolves', async () => {
    let resolveReport: ((report: SessionDiagnostics) => void) | undefined
    const diagnostics = vi.fn<(sessionId: string) => Promise<SessionDiagnostics>>(
      () =>
        new Promise<SessionDiagnostics>((resolve) => {
          resolveReport = resolve
        })
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: { diagnostics }
      }
    })

    const { container } = render(<ContextProjectionWorkbench embedded sessionId="session-1" />)

    expect(screen.getByRole('status')).toHaveTextContent('Loading context projection…')

    await act(async () => {
      resolveReport?.({
        cancelledRuns: 0,
        checkpoints: 1,
        compactionNotices: 0,
        failedRuns: 0,
        interruptedRuns: 0,
        modelSteps: 0,
        recent: [],
        runs: 0,
        sessionId: '00000000-0000-4000-8000-000000000001',
        toolCalls: 0,
        toolFailures: 0,
        toolSuccesses: 0,
        turns: 0,
        updatesApplied: 0,
        updatesReceived: 0
      })
    })

    expect(screen.queryByText('Loading context projection…')).not.toBeInTheDocument()
    expect(screen.getByText('No activity yet.')).toBeVisible()
    expect(container.textContent).not.toContain('0 failed')
    expect(container.textContent).not.toContain('Showing')
    expect(container.textContent).not.toContain('·')
  })

  it('user reviews runs fallback when more than five runs exist without steps, then badges and Show more work', async () => {
    const user = userEvent.setup()
    const recent: RunDiagnostics[] = [
      createRun({ turnOrdinal: 6, status: 'completed', toolCalls: 0, reportedTokens: null }),
      createRun({
        turnOrdinal: 5,
        attempt: 2,
        status: 'failed',
        toolFailures: 2,
        permissionDenials: 1,
        repeatedFailures: 1
      }),
      createRun({ turnOrdinal: 4, status: 'cancelled' }),
      createRun({ turnOrdinal: 3, status: 'interrupted' }),
      createRun({ turnOrdinal: 2, sampled: true }),
      createRun({ turnOrdinal: 1 })
    ]
    const diagnostics = vi
      .fn<(sessionId: string) => Promise<SessionDiagnostics>>()
      .mockResolvedValue({
        cancelledRuns: 1,
        checkpoints: 1,
        compactionNotices: 0,
        failedRuns: 1,
        interruptedRuns: 1,
        modelSteps: 12,
        recent,
        runs: 6,
        sessionId: '00000000-0000-4000-8000-000000000001',
        toolCalls: 5,
        toolFailures: 2,
        toolSuccesses: 3,
        turns: 6,
        updatesApplied: 0,
        updatesReceived: 0
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { diagnostics } }
    })

    const { container } = render(<ContextProjectionWorkbench embedded sessionId="session-1" />)

    expect(await screen.findByText('6 messages')).toBeVisible()
    expect(screen.getByText('1 summary')).toBeVisible()
    expect(screen.getByText('Message 6')).toBeVisible()
    expect(screen.getByText('Retry 1')).toBeVisible()
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByText('Stopped')).toBeVisible()
    expect(screen.getByText('Interrupted')).toBeVisible()
    expect(screen.getByText('2 failed')).toBeVisible()
    expect(screen.getByText('1 denied')).toBeVisible()
    expect(screen.getByText('1 repeated')).toBeVisible()
    expect(screen.getByText('Partial log')).toBeVisible()
    expect(screen.queryByText('completed', { exact: false })).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('Usage unavailable')
    expect(container.textContent).not.toContain('·')
    expect(screen.queryByText('Message 1')).not.toBeInTheDocument()
    expect(screen.getByText('Showing 5 of 6')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Show more' }))
    expect(screen.getByText('Message 1')).toBeVisible()
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument()
  })

  it('user inspects context projections across steps when step data exists, then assembly, pipeline, tools, and runs sub-tabs work', async () => {
    const user = userEvent.setup()
    const step2 = createStepSummary({ stepIndex: 2, estimatedInputTokens: 1_480 })
    const step1 = createStepSummary({
      stepIndex: 1,
      estimatedInputTokens: 820,
      shortenedToolResults: 0,
      reclaimedObservationTokens: 0
    })
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics(),
        steps: [step2, step1]
      })
    const step2Detail = createProjectionSnapshot({ stepIndex: 2 })
    const step1Detail = createProjectionSnapshot({
      stepIndex: 1,
      measurement: {
        ...step2Detail.measurement,
        estimatedInputTokens: 820
      },
      blocks: [step2Detail.blocks[0]]
    })
    const contextProjectionDetail = vi.fn<
      (input: ContextProjectionDetailRequest) => Promise<ContextProjectionSnapshot | null>
    >(async ({ stepIndex }) => (stepIndex === 2 ? step2Detail : step1Detail))

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: { contextProjections, contextProjectionDetail }
      }
    })

    const { container } = render(<ContextProjectionWorkbench embedded sessionId="session-1" />)

    // Defaults to the latest step (Step 2) with trajectory and budget details collapsed by default.
    expect(await screen.findByText('Message 1 / Step 2')).toBeVisible()
    expect(screen.getByText('System prompt (standard)')).toBeVisible()
    expect(screen.getByText('Tool result: Read')).toBeVisible()
    expect(screen.getByText('SmartCrusher')).toBeVisible()
    expect(screen.queryByRole('listbox', { name: 'Step token trajectory' })).not.toBeInTheDocument()
    expect(screen.queryByText(/70% meter/)).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')

    // Expanding budget Details reveals bucket legend, thresholds, and technical metadata.
    const detailsToggle = screen.getByRole('button', { name: 'Details' })
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(detailsToggle)
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/70% meter/)).toBeVisible()
    expect(screen.getByText(/Preset: standard/)).toBeVisible()

    // Toggling the trajectory control reveals the collapsible step sparkline.
    const trajectoryToggle = screen.getByRole('button', { name: 'Toggle step trajectory' })
    expect(trajectoryToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(trajectoryToggle)
    expect(trajectoryToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('listbox', { name: 'Step token trajectory' })).toBeVisible()

    // Filter to Processed blocks and expand the crushed tool observation to view formatted JSON and CAS handle.
    const filters = screen.getByRole('group', { name: 'Filter context blocks' })
    await user.click(within(filters).getByRole('button', { name: /^Processed/ }))
    expect(screen.queryByText('System prompt (standard)')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Tool result: Read/ }))
    const payload = screen.getByRole('region', { name: 'Block payload' })
    expect(payload).toHaveTextContent('"crushed": true')
    expect(screen.getByText('handle=abcdef0123456789abcdef01')).toBeVisible()

    // Switch to Pipeline tab to inspect dynamic assembly decisions and wire framing.
    await user.click(screen.getByRole('tab', { name: /Pipeline/ }))
    expect(screen.getByText('Root project guidance')).toBeVisible()
    expect(screen.getByText('Budget skipped')).toBeVisible()
    expect(screen.getByText('Anthropic Messages')).toBeVisible()

    // Switch to Tools tab to inspect declared tool schemas.
    await user.click(screen.getByRole('tab', { name: /Tools/ }))
    expect(screen.getByText('Read')).toBeVisible()
    expect(screen.getByText('Grep')).toBeVisible()

    // Switch to Runs sub-tab (hiding the budget meter), verify diagnostics, and jump to Step 1.
    await user.click(screen.getByRole('tab', { name: /^Runs 1$/ }))
    expect(
      screen.queryByRole('img', { name: 'Step context token breakdown' })
    ).not.toBeInTheDocument()
    expect(screen.getByText('Message 1')).toBeVisible()
    expect(screen.getByText('2 steps')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Step 1/ }))

    expect(await screen.findByText('Message 1 / Step 1')).toBeVisible()
    expect(screen.getByRole('tab', { name: /Assembly/ })).toHaveAttribute('aria-selected', 'true')
    expect(contextProjectionDetail).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'run-1',
      stepIndex: 1
    })

    // Step bar Next step button navigates forward back to Step 2.
    await user.click(screen.getByRole('button', { name: 'Next step' }))
    expect(await screen.findByText('Message 1 / Step 2')).toBeVisible()
  })

  it('user selects a historical step when projection detail is absent, then sees fallback token counts and Runs tab', async () => {
    const user = userEvent.setup()
    const legacyStep = createStepSummary({
      stepIndex: 1,
      hasDetail: false,
      estimatedInputTokens: null,
      reportedInputTokens: 900,
      reportedOutputTokens: 120
    })
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics({
          modelSteps: 1,
          recent: [createRun({ turnOrdinal: 1, modelSteps: 1 })],
          toolCalls: 0,
          toolSuccesses: 0
        }),
        steps: [legacyStep]
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: { contextProjections }
      }
    })

    render(<ContextProjectionWorkbench embedded sessionId="session-1" />)

    expect(
      await screen.findByText('Full context projection was not recorded for this earlier step.')
    ).toBeVisible()
    expect(screen.getByText('900 tokens')).toBeVisible()

    await user.click(screen.getByRole('tab', { name: /^Runs 1$/ }))
    expect(screen.getByText('Message 1')).toBeVisible()
  })

  it('user inspects a diverged step when rich telemetry exists, then prefix boundary, anatomy cards, ROI, guidance, and auxiliary calls render', async () => {
    const user = userEvent.setup()
    const baseSnapshot = createProjectionSnapshot({ stepIndex: 2 })
    const richSnapshot = createProjectionSnapshot({
      stepIndex: 2,
      measurement: {
        ...baseSnapshot.measurement,
        guidanceDiagnostics: {
          rootBytes: 40_960,
          recommendedMaxBytes: 32_768,
          exceedsRecommendedBytes: true
        }
      },
      pipeline: {
        ...baseSnapshot.pipeline,
        firstDivergenceIndex: 1,
        prefixCacheStableBlocks: 1,
        thinkingEffortOriginal: 'high',
        thinkingEffort: 'medium',
        thinkingEffortOverrideReason: 'reasoning-sandwich middle step',
        activeExtensions: ['plan-fence', 'verification-gate'],
        stepDiff: {
          previousStepIndex: 1,
          addedBlocks: 1,
          modifiedBlocks: 1,
          unchangedPrefixBlocks: 1,
          tokenDelta: 620,
          divergenceReason: 'Recalled memory refreshed'
        },
        compactionDecision: {
          outcome: 'skipped_roi',
          effectiveTokens: 32_000,
          thresholdTokens: 30_000,
          cacheWriteReadRatio: 1.25,
          rebuildCostTokens: 8_400,
          projectedSavingsTokens: 2_100,
          remainingSteps: 2,
          reason: 'Cache rebuild exceeds expected remaining savings'
        },
        sessionTaint: {
          privateDataRead: true,
          untrustedExternalIngested: true
        },
        planFence: {
          goal: 'Ship workbench telemetry',
          nextCount: 2,
          blockerCount: 1,
          staleFiles: ['src/renderer/old.ts'],
          staleMemories: ['mem-1']
        },
        youngDaly: {
          stepsSinceLastVerify: 4,
          recommendedInterval: 3.5,
          unverifiedModifiedFiles: 2
        },
        foldableSpans: [
          {
            spanKey: 'span-read-1',
            label: 'Initial workspace reads',
            toolCount: 3,
            estimatedTokens: 1_900
          }
        ],
        wireNotes: ['Anthropic system and tool prefix pinned']
      },
      blocks: [
        {
          ...baseSnapshot.blocks[0],
          cacheStatus: 'cached_prefix',
          sections: [
            { id: 'identity', title: 'Identity & tone', tokens: 120 },
            { id: 'working_method', title: 'Working method', tokens: 120 }
          ]
        },
        {
          index: 1,
          role: 'user',
          ring: 'dynamic',
          source: 'recalled_memory',
          bucket: 'recalledMemory',
          label: 'Recalled memory',
          estimatedTokens: 180,
          rawBytes: 720,
          projectedBytes: 720,
          cacheStatus: 'diverged',
          diffStatus: 'modified',
          transforms: [],
          memorySlots: {
            totalRecords: 4,
            totalBytes: 720,
            slots: [
              { slot: 'pinned_guardrails', count: 1, bytes: 180 },
              { slot: 'preferences', count: 1, bytes: 140 },
              { slot: 'topics', count: 2, bytes: 400 }
            ],
            drift: {
              fresh: 2,
              moved: 0,
              changed: 1,
              unresolved: 0,
              missing: 1,
              unverified: 0
            }
          },
          parts: [
            {
              type: 'text',
              text: 'Memory snippet',
              rawBytes: 14,
              projectedBytes: 14,
              estimatedTokens: 4,
              transforms: []
            }
          ]
        },
        {
          index: 2,
          role: 'user',
          ring: 'checkpoint',
          source: 'compaction_checkpoint',
          bucket: 'compactionCheckpoint',
          label: 'Conversation summary checkpoint',
          estimatedTokens: 210,
          rawBytes: 840,
          projectedBytes: 840,
          cacheStatus: 'appended_tail',
          diffStatus: 'added',
          transforms: [],
          checkpointSections: {
            pinnedConstraints: 2,
            readFiles: 5,
            modifiedFiles: 3,
            verifiedDeadEnds: 1,
            evictionLandmarks: 2,
            retainedHandles: 4
          },
          parts: [
            {
              type: 'text',
              text: '<checkpoint/>',
              rawBytes: 13,
              projectedBytes: 13,
              estimatedTokens: 4,
              transforms: []
            }
          ]
        }
      ]
    })

    const step2 = createStepSummary({ stepIndex: 2, firstDivergenceIndex: 1 })
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics(),
        steps: [step2],
        auxiliarySteps: [
          {
            id: 'aux-1',
            runId: 'run-1',
            sourceKind: 'critic_step',
            role: 'spec-reviewer',
            modelId: 'claude-haiku-4-5',
            providerId: 'anthropic',
            inputTokens: 420,
            outputTokens: 80,
            cachedInputTokens: 120,
            cacheWriteTokens: 0,
            totalTokens: 620,
            durationMs: 310,
            createdAt: 1_700_000_002_000
          }
        ]
      })
    const contextProjectionDetail = vi
      .fn<(input: ContextProjectionDetailRequest) => Promise<ContextProjectionSnapshot | null>>()
      .mockResolvedValue(richSnapshot)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { contextProjections, contextProjectionDetail } }
    })

    const { container } = render(<ContextProjectionWorkbench embedded sessionId="session-1" />)

    expect(await screen.findByText(/Frozen KV-Cache Prefix/)).toBeVisible()
    expect(screen.getByText('Recalled memory refreshed')).toBeVisible()
    expect(screen.getByText('+620 vs Step 1')).toBeVisible()
    expect(screen.getByText(/Thinking: medium \(from high\)/)).toBeVisible()

    // Expand System prompt, Recalled memory, and Compaction checkpoint blocks to verify anatomy cards.
    await user.click(screen.getByRole('button', { name: /System prompt \(standard\)/ }))
    expect(screen.getByText('System prompt sections')).toBeVisible()
    expect(screen.getByText('Identity & tone')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Recalled memory/ }))
    expect(screen.getByText('Recalled memory slots')).toBeVisible()
    expect(screen.getByText('Guardrails')).toBeVisible()
    expect(screen.getByText('Fresh 2')).toBeVisible()
    expect(screen.getByText('Changed 1')).toBeVisible()
    expect(screen.getByText('Missing 1')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Conversation summary checkpoint/ }))
    expect(screen.getByText('Compaction XML summary')).toBeVisible()
    expect(screen.getByText('Pinned constraints')).toBeVisible()
    expect(screen.getByText('Retained handles')).toBeVisible()

    // Inspect Pipeline tab telemetry.
    await user.click(screen.getByRole('tab', { name: /Pipeline/ }))
    expect(screen.getByRole('note')).toHaveTextContent(
      'AGENTS.md is 40.0 KiB (recommended <= 32 KiB)'
    )
    expect(screen.getByText('Compaction ROI economics')).toBeVisible()
    expect(screen.getByText('Skipped (ROI)')).toBeVisible()
    expect(screen.getByText('Cache rebuild exceeds expected remaining savings')).toBeVisible()
    expect(screen.getByText('Runtime guards & extensions')).toBeVisible()
    expect(screen.getByText('Lethal Trifecta guarded')).toBeVisible()
    expect(screen.getByText('Ship workbench telemetry')).toBeVisible()
    expect(screen.getByText('Initial workspace reads')).toBeVisible()
    expect(screen.getByText('Auxiliary model calls (1)')).toBeVisible()
    expect(screen.getByText('Spec critic')).toBeVisible()
    expect(screen.getByText('spec-reviewer')).toBeVisible()
    expect(container.textContent).not.toContain('·')
  })

  it('user searches blocks, jumps from ledger, toggles JSON, and compares raw CAS when inspecting crushed output, then views update', async () => {
    const user = userEvent.setup()
    const step2 = createStepSummary({ stepIndex: 2 })
    const step2Detail = createProjectionSnapshot({ stepIndex: 2 })
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics(),
        steps: [step2]
      })
    const contextProjectionDetail = vi
      .fn<(input: ContextProjectionDetailRequest) => Promise<ContextProjectionSnapshot | null>>()
      .mockResolvedValue(step2Detail)
    const readArtifactPreview = vi
      .fn<
        (
          input: ContextProjectionArtifactRequest
        ) => Promise<ContextProjectionArtifactPreview | null>
      >()
      .mockResolvedValue({
        handle: 'abcdef0123456789abcdef01',
        text: '{"full":"raw-cas-content","secret":"[REDACTED]"}',
        rawBytes: 4_800,
        truncated: true,
        redactedSecretsCount: 2
      })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: { contextProjections, contextProjectionDetail, readArtifactPreview }
      }
    })

    render(<ContextProjectionWorkbench embedded sessionId="session-1" />)
    await screen.findByText('Message 1 / Step 2')

    // Search filters blocks by tool name / handle.
    const searchInput = screen.getByRole('searchbox', { name: 'Search context blocks' })
    await user.type(searchInput, 'abcdef012345')
    expect(screen.queryByText('System prompt (standard)')).not.toBeInTheDocument()
    expect(screen.getByText('Tool result: Read')).toBeVisible()

    // Jump from Pipeline compression ledger clears search and expands the target block in Assembly.
    await user.click(screen.getByRole('tab', { name: /Pipeline/ }))
    await user.click(screen.getByRole('button', { name: /#1.*Read/ }))

    const payload = await screen.findByRole('region', { name: 'Block payload' })
    expect(payload).toHaveTextContent('"crushed": true')

    // Toggle Pretty <-> Raw JSON formatting.
    const jsonToggle = screen.getByRole('group', { name: 'JSON format view' })
    await user.click(within(jsonToggle).getByRole('button', { name: 'Raw' }))
    expect(screen.getByRole('region', { name: 'Block payload' })).toHaveTextContent(
      '{"crushed":true}'
    )
    await user.click(within(jsonToggle).getByRole('button', { name: 'Pretty' }))
    expect(screen.getByRole('region', { name: 'Block payload' })).toHaveTextContent(
      '"crushed": true'
    )

    // Compare raw lazily fetches the redacted CAS artifact and toggles between Projected and Raw (CAS).
    await user.click(screen.getByRole('button', { name: 'Compare raw' }))
    const rawPayload = await screen.findByRole('region', { name: 'Raw CAS payload' })
    expect(readArtifactPreview).toHaveBeenCalledWith({
      sessionId: 'session-1',
      handle: 'abcdef0123456789abcdef01'
    })
    expect(rawPayload).toHaveTextContent('"full": "raw-cas-content"')
    expect(screen.getByText('2 secrets redacted')).toBeVisible()
    expect(screen.getByText('Preview truncated')).toBeVisible()

    const sourceToggle = screen.getByRole('group', { name: 'Payload source view' })
    await user.click(within(sourceToggle).getByRole('button', { name: 'Projected' }))
    expect(screen.getByRole('region', { name: 'Block payload' })).toBeVisible()
  })

  it('user watches an in-flight step settle when reported usage arrives, then stale detail invalidates and displays reported tokens', async () => {
    const runningStep = createStepSummary({
      stepIndex: 2,
      runStatus: 'running',
      reportedInputTokens: null,
      reportedCachedInputTokens: null,
      reportedCacheWriteTokens: null,
      reportedOutputTokens: null,
      reportedTotalTokens: null
    })
    const settledStep = createStepSummary({
      stepIndex: 2,
      runStatus: 'running',
      reportedInputTokens: 1_100,
      reportedCachedInputTokens: 350,
      reportedCacheWriteTokens: 0,
      reportedOutputTokens: 210,
      reportedTotalTokens: 1_660
    })
    const initialDetail = createProjectionSnapshot({
      stepIndex: 2,
      reportedUsage: undefined
    })
    const settledDetail = createProjectionSnapshot({ stepIndex: 2 })

    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValueOnce({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics(),
        steps: [runningStep]
      })
      .mockResolvedValueOnce({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: createSessionDiagnostics(),
        steps: [settledStep]
      })
    const contextProjectionDetail = vi
      .fn<(input: ContextProjectionDetailRequest) => Promise<ContextProjectionSnapshot | null>>()
      .mockResolvedValueOnce(initialDetail)
      .mockResolvedValueOnce(settledDetail)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { contextProjections, contextProjectionDetail } }
    })

    const initialMeasurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 1_480,
      applicationInputBudgetTokens: 48_000
    }
    const updatedMeasurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 1_490,
      applicationInputBudgetTokens: 48_000
    }

    const { rerender } = render(
      <ContextProjectionWorkbench
        contextMeasurement={initialMeasurement}
        embedded
        isResponding={true}
        sessionId="session-1"
      />
    )

    expect(await screen.findByText('Message 1 / Step 2')).toBeVisible()
    expect(screen.queryByText('24% cached')).not.toBeInTheDocument()
    expect(contextProjectionDetail).toHaveBeenCalledTimes(1)

    // Quiet measurement update arrives with settled reported usage in step summary (no force clear).
    rerender(
      <ContextProjectionWorkbench
        contextMeasurement={updatedMeasurement}
        embedded
        isResponding={true}
        sessionId="session-1"
      />
    )

    expect(await screen.findByText('24% cached')).toBeVisible()
    expect(contextProjectionDetail).toHaveBeenCalledTimes(2)
  })

  it('user opens workbench under React StrictMode when projections exist, then IPC fires once and Compact now triggers compaction', async () => {
    const user = userEvent.setup()
    const step2 = createStepSummary({ stepIndex: 2 })
    const step2Detail = createProjectionSnapshot({ stepIndex: 2 })
    const diagnosticsReport = createSessionDiagnostics()
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000001',
        diagnostics: diagnosticsReport,
        steps: [step2]
      })
    const contextProjectionDetail = vi
      .fn<(input: ContextProjectionDetailRequest) => Promise<ContextProjectionSnapshot | null>>()
      .mockResolvedValue(step2Detail)
    const onCompact = vi.fn<() => void>()
    const onDiagnosticsChange = vi.fn<(report: SessionDiagnostics | undefined) => void>()

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { contextProjections, contextProjectionDetail } }
    })

    const { rerender } = render(
      <React.StrictMode>
        <ContextProjectionWorkbench
          canCompact={true}
          embedded
          sessionId="session-1"
          onCompact={onCompact}
          onDiagnosticsChange={onDiagnosticsChange}
        />
      </React.StrictMode>
    )

    expect(await screen.findByText('Message 1 / Step 2')).toBeVisible()
    expect(contextProjections).toHaveBeenCalledTimes(1)
    expect(contextProjectionDetail).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(onDiagnosticsChange).toHaveBeenCalledWith(diagnosticsReport))

    // Embedded mode omits the standalone close button because WorkspaceDock owns the close control.
    expect(
      screen.queryByRole('button', { name: 'Close context workbench' })
    ).not.toBeInTheDocument()

    const compactButton = screen.getByRole('button', { name: 'Compact now' })
    expect(compactButton).toBeEnabled()
    await user.click(compactButton)
    expect(onCompact).toHaveBeenCalledTimes(1)

    rerender(
      <React.StrictMode>
        <ContextProjectionWorkbench
          canCompact={false}
          embedded
          sessionId="session-1"
          onCompact={onCompact}
          onDiagnosticsChange={onDiagnosticsChange}
        />
      </React.StrictMode>
    )
    expect(screen.getByRole('button', { name: 'Compact now' })).toBeDisabled()
  })
})
