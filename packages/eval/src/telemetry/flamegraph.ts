import type { PairedEvalReport } from '../contracts'
import { classifyTrialSpans, spanTotalTokens } from './span-profiler'

interface FoldedFlamegraphOptions {
  readonly metric?: 'durationMs' | 'tokens'
  readonly armId?: string
}

function sanitizeFoldedFrame(raw: string): string {
  const cleaned = raw.trim().replace(/[;\s]+/g, '_')
  return cleaned || 'unknown'
}

/**
 * Exports standard Brendan Gregg `.folded` flamegraph lines:
 * `<arm>;<scenario>;<phase>;<op>;<outcome> <weight>`
 * Compatible with `flamegraph.pl` and speedscope.
 */
function exportFoldedFlamegraph(
  report: PairedEvalReport,
  options: FoldedFlamegraphOptions = {}
): string {
  const metric = options.metric ?? 'durationMs'
  const stackWeights = new Map<string, number>()

  for (const trial of report.trials) {
    if (options.armId !== undefined && trial.armId !== options.armId) continue
    const armFrame = sanitizeFoldedFrame(trial.armId)
    const scenarioFrame = sanitizeFoldedFrame(trial.scenarioId)
    const classified = classifyTrialSpans(trial)

    for (const item of classified) {
      let weight: number
      if (metric === 'tokens') {
        const tokens = spanTotalTokens(item.span)
        if (tokens === null || tokens <= 0) continue
        weight = Math.round(tokens)
      } else {
        const duration = Math.round(Math.max(0, item.span.durationMs))
        if (duration <= 0) continue
        weight = duration
      }

      const phaseFrame = sanitizeFoldedFrame(item.phase)
      const opFrame = sanitizeFoldedFrame(item.category)
      const outcomeFrame = sanitizeFoldedFrame(item.span.status)
      const stack = `${armFrame};${scenarioFrame};${phaseFrame};${opFrame};${outcomeFrame}`
      stackWeights.set(stack, (stackWeights.get(stack) ?? 0) + weight)
    }
  }

  const sortedStacks = [...stackWeights.entries()].sort((left, right) =>
    left[0].localeCompare(right[0], 'en')
  )
  if (sortedStacks.length === 0) return ''
  return `${sortedStacks.map(([stack, weight]) => `${stack} ${weight}`).join('\n')}\n`
}

export { exportFoldedFlamegraph, type FoldedFlamegraphOptions }
