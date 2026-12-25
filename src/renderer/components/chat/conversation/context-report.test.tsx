import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ContextReport } from './context-report'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

afterEach(() => {
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('ContextReport', () => {
  it('user opens context diagnostics when a 7-bucket breakdown is present, then all buckets render and sum to total', async () => {
    const breakdown = {
      systemAndTools: 1_000,
      workspaceGuidance: 600,
      skillsAndMcpCatalog: 400,
      recalledMemory: 300,
      conversationText: 900,
      toolObservations: 800,
      reasoning: 200
    }
    const total = Object.values(breakdown).reduce((sum, count) => sum + count, 0)
    const measurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: total,
      applicationInputBudgetTokens: 10_000,
      contextWindow: 12_000,
      toolDefinitions: [
        { name: 'Read', tokens: 320 },
        { name: 'Bash', tokens: 180 }
      ],
      shortenedToolResults: 2,
      archivedToolInputs: 3,
      breakdown
    }

    render(<ContextReport measurement={measurement} onClose={vi.fn<() => void>()} />)

    const report = screen.getByRole('region', { name: 'Context usage' })
    const waterfall = within(report).getByRole('img', { name: 'Context token breakdown' })

    const segments = waterfall.querySelectorAll('[data-bucket]')
    expect(segments).toHaveLength(7)

    const items = within(report).getAllByRole('listitem')
    expect(items).toHaveLength(7)

    let renderedSum = 0
    for (const item of items) {
      const count = within(item).getByText(/^[\d,]+$/, { selector: 'span' })
      renderedSum += Number(count.textContent?.replaceAll(',', ''))
    }
    expect(renderedSum).toBe(total)
    expect(report).toHaveTextContent('System & tools')
    expect(report).toHaveTextContent('Workspace instructions')
    expect(report).toHaveTextContent('Skills & integrations')
    expect(report).toHaveTextContent('Memory')
    expect(report).toHaveTextContent('Conversation')
    expect(report).toHaveTextContent('Tool outputs')
    expect(report).toHaveTextContent('Thinking')
    expect(report).toHaveTextContent('2 tool results shortened')
    expect(report).toHaveTextContent('3 tool inputs archived')
    expect(report).toHaveTextContent('4,200 / 12,000 (35%)')
    expect(report).toHaveTextContent('Reserved for output2,00016.7%')
    expect(report).toHaveTextContent('Free input space5,80048.3%')
    expect(report.textContent).not.toContain('·')
    expect(report.textContent).not.toContain('/context')
    const user = userEvent.setup()
    await user.click(within(report).getByText('System & tools'))
    expect(within(report).getByText('Read')).toBeVisible()
    expect(within(report).getByText('500')).toBeVisible()
    await user.click(within(report).getByRole('button', { name: /Context usage/ }))
    expect(waterfall).not.toBeInTheDocument()
    expect(report).toHaveTextContent('4,200 / 12,000 (35%)')
  })

  it('user expands tool definitions when more than five tools exist, then Show more reveals the rest', async () => {
    const user = userEvent.setup()
    const measurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 2_000,
      applicationInputBudgetTokens: 10_000,
      breakdown: {
        systemAndTools: 2_000,
        workspaceGuidance: 0,
        skillsAndMcpCatalog: 0,
        recalledMemory: 0,
        conversationText: 0,
        toolObservations: 0,
        reasoning: 0
      },
      toolDefinitions: [
        { name: 'ToolA', tokens: 400 },
        { name: 'ToolB', tokens: 350 },
        { name: 'ToolC', tokens: 300 },
        { name: 'ToolD', tokens: 250 },
        { name: 'ToolE', tokens: 200 },
        { name: 'ToolF', tokens: 150 }
      ]
    }

    render(<ContextReport measurement={measurement} onClose={vi.fn<() => void>()} />)

    const report = screen.getByRole('region', { name: 'Context usage' })
    await user.click(within(report).getByRole('button', { name: /System & tools/ }))

    expect(within(report).getByText('ToolE')).toBeVisible()
    expect(within(report).queryByText('ToolF')).not.toBeInTheDocument()

    await user.click(within(report).getByRole('button', { name: 'Show more' }))
    expect(within(report).getByText('ToolF')).toBeVisible()

    await user.click(within(report).getByRole('button', { name: 'Show less' }))
    expect(within(report).queryByText('ToolF')).not.toBeInTheDocument()
  })

  it('user retries session history when diagnostics fail once, then message and summary counts appear', async () => {
    const user = userEvent.setup()
    const diagnostics = vi
      .fn<(sessionId: string) => Promise<SessionDiagnostics>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        cancelledRuns: 0,
        checkpoints: 1,
        compactionNotices: 0,
        failedRuns: 0,
        interruptedRuns: 0,
        modelSteps: 2,
        recent: [],
        runs: 2,
        sessionId: '00000000-0000-4000-8000-000000000001',
        toolCalls: 0,
        toolFailures: 0,
        toolSuccesses: 0,
        turns: 2,
        updatesApplied: 0,
        updatesReceived: 0
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { diagnostics } }
    })

    render(<ContextReport conversationId="session-1" onClose={vi.fn<() => void>()} />)

    const report = screen.getByRole('region', { name: 'Context usage' })
    expect(await within(report).findByText('Could not read session history.')).toBeVisible()
    await user.click(within(report).getByRole('button', { name: 'Retry' }))

    expect(await within(report).findByText('2 messages')).toBeVisible()
    expect(within(report).getByText('1 summary')).toBeVisible()
    expect(report.textContent).not.toContain('·')
  })

  it('user opens context diagnostics when prompt cache hit rate is measured, then the rounded percentage is shown', async () => {
    const measurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 2_500,
      applicationInputBudgetTokens: 10_000,
      cacheHitRate: 0.846
    }

    render(<ContextReport measurement={measurement} onClose={vi.fn<() => void>()} />)

    const report = screen.getByRole('region', { name: 'Context usage' })
    expect(report).toHaveTextContent('Cached input')
    expect(report).toHaveTextContent('85%')
  })

  it('user opens context diagnostics when AGENTS.md exceeds 32 KiB, then an inline warning recommends trimming it', async () => {
    const measurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 3_100,
      guidanceDiagnostics: {
        rootBytes: 38_912,
        recommendedMaxBytes: 32_768,
        exceedsRecommendedBytes: true
      }
    }

    const { rerender } = render(
      <ContextReport measurement={measurement} onClose={vi.fn<() => void>()} />
    )

    const report = screen.getByRole('region', { name: 'Context usage' })
    const alertNote = within(report).getByRole('note')
    expect(alertNote).toHaveTextContent('AGENTS.md is 38.0 KiB (recommended <= 32 KiB)')
    expect(alertNote).toHaveTextContent('Trim verbose directory listings')

    rerender(
      <ContextReport
        measurement={{
          ...measurement,
          guidanceDiagnostics: {
            rootBytes: 12_288,
            recommendedMaxBytes: 32_768,
            exceedsRecommendedBytes: false
          }
        }}
        onClose={vi.fn<() => void>()}
      />
    )
    expect(within(report).queryByRole('note')).not.toBeInTheDocument()
  })

  it('user opens context usage on a restored chat when persisted steps exist, then the bar, buckets, and cache rate render', async () => {
    const projections: SessionContextProjections = {
      sessionId: '00000000-0000-4000-8000-000000000002',
      diagnostics: {
        cancelledRuns: 0,
        checkpoints: 1,
        compactionNotices: 0,
        failedRuns: 0,
        interruptedRuns: 0,
        modelSteps: 3,
        recent: [],
        runs: 2,
        sessionId: '00000000-0000-4000-8000-000000000002',
        toolCalls: 4,
        toolFailures: 0,
        toolSuccesses: 4,
        turns: 2,
        updatesApplied: 0,
        updatesReceived: 0
      },
      steps: [
        {
          runId: 'run-restored-1',
          turnOrdinal: 2,
          attempt: 1,
          stepIndex: 1,
          createdAt: 1_700_000_000_000,
          runStatus: 'completed',
          userPromptPreview: 'Summarize recent changes',
          modelId: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          estimatedInputTokens: 4_500,
          applicationInputBudgetTokens: 10_000,
          contextWindow: 12_000,
          maxTokens: 2_000,
          breakdown: {
            systemAndTools: 1_200,
            workspaceGuidance: 500,
            skillsAndMcpCatalog: 300,
            recalledMemory: 200,
            compactionCheckpoint: 400,
            conversationText: 1_100,
            toolObservations: 600,
            reasoning: 200
          },
          blockCount: 8,
          toolCount: 2,
          shortenedToolResults: 1,
          archivedToolInputs: 2,
          snippedCount: 0,
          foldedCount: 0,
          reclaimedObservationTokens: 0,
          cacheStableBlocks: 4,
          firstDivergenceIndex: null,
          hasRuntimeMeter: false,
          reportedInputTokens: 1_000,
          reportedOutputTokens: 420,
          reportedCachedInputTokens: 3_000,
          reportedCacheWriteTokens: 1_000,
          reportedReasoningTokens: null,
          reportedTotalTokens: 5_420,
          toolCallCount: 2,
          hasDetail: true
        }
      ]
    }
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue(projections)
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { contextProjections } }
    })

    const { rerender } = render(
      <ContextReport conversationId="session-restored" onClose={vi.fn<() => void>()} />
    )

    const report = screen.getByRole('region', { name: 'Context usage' })
    const waterfall = await within(report).findByRole('img', {
      name: 'Context token breakdown'
    })

    expect(contextProjections).toHaveBeenCalledWith('session-restored')
    expect(waterfall.querySelectorAll('[data-bucket]')).toHaveLength(8)
    expect(within(report).getAllByRole('listitem')).toHaveLength(8)
    expect(report).toHaveTextContent('4,500 / 12,000 (37.5%)')
    expect(report).toHaveTextContent('System & tools')
    expect(report).toHaveTextContent('Workspace instructions')
    expect(report).toHaveTextContent('Skills & integrations')
    expect(report).toHaveTextContent('Memory')
    expect(report).toHaveTextContent('Conversation summary')
    expect(report).toHaveTextContent('Conversation')
    expect(report).toHaveTextContent('Tool outputs')
    expect(report).toHaveTextContent('Thinking')
    expect(report).toHaveTextContent('Reserved for output2,00016.7%')
    expect(report).toHaveTextContent('Free input space5,50045.8%')
    expect(report).toHaveTextContent('Cached input')
    expect(report).toHaveTextContent('60%')
    expect(report).toHaveTextContent('1 tool result shortened')
    expect(report).toHaveTextContent('2 tool inputs archived')
    expect(report.textContent).not.toContain('·')

    const liveMeasurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 6_000,
      applicationInputBudgetTokens: 10_000,
      contextWindow: 12_000
    }
    rerender(
      <ContextReport
        conversationId="session-restored"
        measurement={liveMeasurement}
        onClose={vi.fn<() => void>()}
      />
    )
    expect(report).toHaveTextContent('6,000 / 12,000 (50%)')
  })

  it('user opens context usage on a restored chat when projections have no steps, then session history fallback renders', async () => {
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue({
        sessionId: '00000000-0000-4000-8000-000000000003',
        diagnostics: {
          cancelledRuns: 0,
          checkpoints: 1,
          compactionNotices: 0,
          failedRuns: 0,
          interruptedRuns: 0,
          modelSteps: 0,
          recent: [],
          runs: 0,
          sessionId: '00000000-0000-4000-8000-000000000003',
          toolCalls: 0,
          toolFailures: 0,
          toolSuccesses: 0,
          turns: 3,
          updatesApplied: 0,
          updatesReceived: 0
        },
        steps: []
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { contextProjections } }
    })

    render(<ContextReport conversationId="session-empty" onClose={vi.fn<() => void>()} />)

    const report = screen.getByRole('region', { name: 'Context usage' })
    expect(await within(report).findByText('3 messages')).toBeVisible()
    expect(within(report).getByText('1 summary')).toBeVisible()
    expect(within(report).queryByRole('img', { name: 'Context token breakdown' })).toBeNull()
    expect(report.textContent).not.toContain('·')
  })
})
