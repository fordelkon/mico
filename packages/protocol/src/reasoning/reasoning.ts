const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

type ThinkingEffort = (typeof THINKING_EFFORTS)[number]

const THINKING_SELECTIONS = [
  'default',
  'none',
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

type ThinkingSelection = (typeof THINKING_SELECTIONS)[number]

type ModelReasoningCapabilities = {
  availability?: 'supported' | 'unknown'
  selectableEfforts: ThinkingSelection[]
  defaultEffort: ThinkingSelection
}

const EFFORT_SCALE: readonly ThinkingSelection[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

function normalizeReasoningLevels(
  levels: readonly ThinkingEffort[] | undefined
): ThinkingEffort[] | undefined {
  if (!levels?.length) return undefined
  const set = new Set<ThinkingEffort>(levels)
  const ordered = THINKING_EFFORTS.filter((level) => set.has(level))
  return ordered.length > 0 ? ordered : undefined
}

/**
 * Snaps a requested effort to the closest allowed reasoning level.
 * On equal distance (e.g. `medium` with `['low', 'high']`), prefers the higher level.
 */
function snapReasoningLevel(
  requested: ThinkingSelection,
  allowed: readonly ThinkingEffort[]
): ThinkingEffort {
  const ordered = normalizeReasoningLevels(allowed)
  if (!ordered?.length) return 'medium'
  const exactMatch = ordered.find((level) => level === requested)
  if (exactMatch) return exactMatch
  const requestedIndex = EFFORT_SCALE.indexOf(requested)
  if (requestedIndex < 0) return ordered.includes('medium') ? 'medium' : ordered[0]

  let best = ordered[0]
  let bestIndex = EFFORT_SCALE.indexOf(best)
  let bestDistance = Math.abs(bestIndex - requestedIndex)
  for (let i = 1; i < ordered.length; i += 1) {
    const candidate = ordered[i]
    const candidateIndex = EFFORT_SCALE.indexOf(candidate)
    const distance = Math.abs(candidateIndex - requestedIndex)
    if (distance < bestDistance || (distance === bestDistance && candidateIndex > bestIndex)) {
      best = candidate
      bestIndex = candidateIndex
      bestDistance = distance
    }
  }
  return best
}

function applyReasoningCapabilityOverrides(
  base: ModelReasoningCapabilities | null,
  overrides:
    | {
        reasoningEnabled?: boolean
        reasoningLevels?: readonly ThinkingEffort[]
      }
    | undefined
): ModelReasoningCapabilities | null {
  if (!overrides) return base
  if (overrides.reasoningEnabled === false) return null

  const levels = normalizeReasoningLevels(overrides.reasoningLevels)
  if (!base) {
    if (overrides.reasoningEnabled !== true) return null
    const resolvedLevels = levels ?? [...THINKING_EFFORTS]
    return {
      availability: 'supported',
      selectableEfforts: ['none', ...resolvedLevels],
      defaultEffort: snapReasoningLevel('medium', resolvedLevels)
    }
  }

  if (!levels) {
    return overrides.reasoningEnabled === true ? { ...base, availability: 'supported' } : base
  }

  return {
    availability: overrides.reasoningEnabled === true ? 'supported' : base.availability,
    selectableEfforts: ['none', ...levels],
    defaultEffort: snapReasoningLevel(base.defaultEffort, levels)
  }
}

function resolveThinkingSelection(
  selection: ThinkingSelection,
  capabilities: ModelReasoningCapabilities | null
): ThinkingSelection {
  if (!capabilities) return 'none'
  return capabilities.selectableEfforts.includes(selection) ? selection : 'default'
}

export type { ModelReasoningCapabilities, ThinkingEffort, ThinkingSelection }
export {
  applyReasoningCapabilityOverrides,
  normalizeReasoningLevels,
  resolveThinkingSelection,
  snapReasoningLevel,
  THINKING_EFFORTS,
  THINKING_SELECTIONS
}
