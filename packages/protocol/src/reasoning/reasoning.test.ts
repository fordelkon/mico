import { describe, expect, it } from 'vitest'
import {
  applyReasoningCapabilityOverrides,
  type ModelReasoningCapabilities,
  normalizeReasoningLevels,
  resolveThinkingSelection,
  snapReasoningLevel
} from './reasoning'

describe('reasoning capabilities', () => {
  it.each([
    ['low', 'low'],
    ['high', 'default']
  ] as const)(
    'user chooses %s when capabilities offer none and low, then selection resolves to %s',
    (selection, expected) => {
      expect(
        resolveThinkingSelection(selection, {
          availability: 'supported',
          selectableEfforts: ['none', 'low'],
          defaultEffort: 'low'
        })
      ).toBe(expected)
    }
  )

  it('user gets no thinking when capabilities are missing, then the selection is none', () => {
    expect(resolveThinkingSelection('xhigh', null)).toBe('none')
  })

  it('user configures unordered or duplicate reasoning levels when normalizing, then levels are deduplicated in canonical order', () => {
    expect(normalizeReasoningLevels(undefined)).toBeUndefined()
    expect(normalizeReasoningLevels([])).toBeUndefined()
    expect(normalizeReasoningLevels(['xhigh', 'low', 'xhigh', 'medium'])).toEqual([
      'low',
      'medium',
      'xhigh'
    ])
  })

  it('user snaps unavailable reasoning efforts when a subset is configured, then ties prefer higher effort', () => {
    expect(snapReasoningLevel('xhigh', ['low', 'medium', 'high'])).toBe('high')
    expect(snapReasoningLevel('medium', ['low', 'high'])).toBe('high')
    expect(snapReasoningLevel('low', ['high', 'xhigh'])).toBe('high')
    expect(snapReasoningLevel('medium', ['low', 'medium', 'high'])).toBe('medium')
  })

  it('user disables or restricts reasoning via model overrides when resolving capabilities, then effective levels update', () => {
    const base: ModelReasoningCapabilities = {
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium'
    }

    expect(applyReasoningCapabilityOverrides(base, { reasoningEnabled: false })).toBeNull()
    expect(applyReasoningCapabilityOverrides(base, { reasoningLevels: ['low', 'high'] })).toEqual({
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'high'],
      defaultEffort: 'high'
    })
    expect(
      applyReasoningCapabilityOverrides(null, {
        reasoningEnabled: true,
        reasoningLevels: ['high']
      })
    ).toEqual({
      availability: 'supported',
      selectableEfforts: ['none', 'high'],
      defaultEffort: 'high'
    })
  })
})
