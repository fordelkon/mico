import '@testing-library/jest-dom/vitest'

import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ChatContextEstimate } from './context-estimate'

describe('ChatContextEstimate', () => {
  it('user opens context diagnostics when a 7-bucket breakdown is present, then all buckets render and sum to total', async () => {
    const user = userEvent.setup()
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
      shortenedToolResults: 2,
      archivedToolInputs: 3,
      breakdown
    }

    render(
      <ChatContextEstimate canCompact measurement={measurement} onCompact={vi.fn<() => void>()} />
    )

    await user.click(screen.getByRole('button', { name: /Approximate input: 4,200 tokens/i }))
    const dialog = screen.getByRole('dialog', { name: 'Conversation context' })
    const waterfall = within(dialog).getByRole('img', { name: 'Context token breakdown' })

    const segments = waterfall.querySelectorAll('[data-bucket]')
    expect(segments).toHaveLength(7)

    const items = within(dialog).getAllByRole('listitem')
    expect(items).toHaveLength(7)

    let renderedSum = 0
    for (const item of items) {
      const match = /([\d,]+)\s*\(\d+%\)/.exec(item.textContent ?? '')
      expect(match).not.toBeNull()
      renderedSum += Number.parseInt(match![1].replaceAll(',', ''), 10)
    }
    expect(renderedSum).toBe(total)
    expect(dialog).toHaveTextContent('System & tools')
    expect(dialog).toHaveTextContent('Workspace guidance')
    expect(dialog).toHaveTextContent('Skills & MCP catalog')
    expect(dialog).toHaveTextContent('Recalled memory')
    expect(dialog).toHaveTextContent('Conversation')
    expect(dialog).toHaveTextContent('Tool observations')
    expect(dialog).toHaveTextContent('Reasoning')
    expect(dialog).toHaveTextContent('2 tool results shortened')
    expect(dialog).toHaveTextContent('3 tool inputs archived')
  })

  it('user opens context diagnostics when prompt cache hit rate is measured, then the rounded percentage is shown', async () => {
    const user = userEvent.setup()
    const measurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 2_500,
      applicationInputBudgetTokens: 10_000,
      cacheHitRate: 0.846
    }

    render(
      <ChatContextEstimate canCompact measurement={measurement} onCompact={vi.fn<() => void>()} />
    )

    await user.click(screen.getByRole('button', { name: /Approximate input: 2,500 tokens/i }))
    const dialog = screen.getByRole('dialog', { name: 'Conversation context' })
    expect(dialog).toHaveTextContent('Prompt cache hit')
    expect(dialog).toHaveTextContent('85%')
  })

  it('user opens context diagnostics when AGENTS.md exceeds 32 KiB, then an inline warning recommends trimming it', async () => {
    const user = userEvent.setup()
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
      <ChatContextEstimate canCompact measurement={measurement} onCompact={vi.fn<() => void>()} />
    )

    await user.click(screen.getByRole('button', { name: /Approximate input: 3,100 tokens/i }))
    const dialog = screen.getByRole('dialog', { name: 'Conversation context' })
    const alertNote = within(dialog).getByRole('note')
    expect(alertNote).toHaveTextContent('AGENTS.md is 38.0 KiB (recommended <= 32 KiB)')
    expect(alertNote).toHaveTextContent('Trim verbose directory listings')

    rerender(
      <ChatContextEstimate
        canCompact
        measurement={{
          ...measurement,
          guidanceDiagnostics: {
            rootBytes: 12_288,
            recommendedMaxBytes: 32_768,
            exceedsRecommendedBytes: false
          }
        }}
        onCompact={vi.fn<() => void>()}
      />
    )
    expect(within(dialog).queryByRole('note')).not.toBeInTheDocument()
  })
})
