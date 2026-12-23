import '@testing-library/jest-dom/vitest'

import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ContextReport } from './context-report'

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
    expect(report).toHaveTextContent('Workspace guidance')
    expect(report).toHaveTextContent('Skills & MCP catalog')
    expect(report).toHaveTextContent('Recalled memory')
    expect(report).toHaveTextContent('Conversation')
    expect(report).toHaveTextContent('Tool observations')
    expect(report).toHaveTextContent('Reasoning')
    expect(report).toHaveTextContent('2 tool results shortened')
    expect(report).toHaveTextContent('3 tool inputs archived')
    expect(report).toHaveTextContent('4,200 / 12,000 (35%)')
    expect(report).toHaveTextContent('Reserved for output2,00016.7%')
    expect(report).toHaveTextContent('Free input space5,80048.3%')
    const user = userEvent.setup()
    await user.click(within(report).getByText('System & tools'))
    expect(within(report).getByText('Read')).toBeVisible()
    expect(within(report).getByText('500')).toBeVisible()
    await user.click(within(report).getByRole('button', { name: /Context window/ }))
    expect(waterfall).not.toBeInTheDocument()
    expect(report).toHaveTextContent('4,200 / 12,000 (35%)')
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
    expect(report).toHaveTextContent('Prompt cache hit')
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
})
