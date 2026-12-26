import type { ToolProgramStep } from '@mico/protocol/schemas'

import {
  type BoundedFinalOutput,
  MAX_RESULT_BYTES,
  SPILL_HANDLE_PATTERN,
  type StepState,
  type ToolProgramOptions
} from './types'

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text).subarray(0, maxBytes)
  // A streaming decode omits a partial final UTF-8 character.
  return new TextDecoder().decode(prefix, { stream: true })
}

function boundedErrorText(text: string): string {
  if (Buffer.byteLength(text) <= MAX_RESULT_BYTES) return text
  const note = '\n[Result truncated. Narrow the selection to see more.]'
  return sliceUtf8Prefix(text, MAX_RESULT_BYTES - Buffer.byteLength(note)) + note
}

function deduplicateHints(hints: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const hint of hints) {
    const trimmed = hint.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  return unique
}

function finalizeProgramOutput(
  combinedOutput: string,
  hints: readonly string[],
  onSpillObservation: ToolProgramOptions['onSpillObservation']
): BoundedFinalOutput {
  const uniqueHints = deduplicateHints(hints)
  const hintBlock = uniqueHints.length > 0 ? uniqueHints.join('\n') : ''
  const withHints =
    hintBlock.length === 0
      ? combinedOutput
      : combinedOutput.length === 0
        ? hintBlock
        : `${combinedOutput}\n${hintBlock}`

  if (Buffer.byteLength(withHints) <= MAX_RESULT_BYTES) {
    return { output: withHints }
  }

  let spillHandle: string | undefined
  if (onSpillObservation !== undefined) {
    const spilled = onSpillObservation(combinedOutput)
    const candidate = spilled?.handle.trim()
    if (candidate !== undefined && SPILL_HANDLE_PATTERN.test(candidate)) {
      spillHandle = candidate
    }
  }

  const truncationNote =
    spillHandle !== undefined
      ? `\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${spillHandle}") to inspect omitted sections.]`
      : '\n[Result truncated. Narrow the selection to see more.]'

  const hintSuffix = hintBlock.length > 0 ? `\n${hintBlock}` : ''
  const fullSuffix =
    hintSuffix.length > 0 &&
    Buffer.byteLength(truncationNote) + Buffer.byteLength(hintSuffix) <= MAX_RESULT_BYTES / 2
      ? `${truncationNote}${hintSuffix}`
      : truncationNote

  const prefixBudget = Math.max(0, MAX_RESULT_BYTES - Buffer.byteLength(fullSuffix))
  const bounded = sliceUtf8Prefix(combinedOutput, prefixBudget) + fullSuffix
  if (spillHandle !== undefined) {
    return { output: bounded, spillHandle }
  }
  return { output: bounded }
}

function formatReturnedOutput(
  steps: readonly ToolProgramStep[],
  stepStates: readonly (StepState | undefined)[],
  returnSteps: readonly number[] | undefined
): string {
  if (returnSteps === undefined) {
    const last = stepStates[steps.length - 1]
    if (!last) return ''
    if (last.status === 'failed' && last.output.length === 0 && last.errorMessage !== undefined) {
      return `[Step ${steps.length} (${steps[steps.length - 1].tool}) failed: ${last.errorMessage}]`
    }
    return last.output
  }

  if (returnSteps.length === 1) {
    const idx = returnSteps[0] - 1
    const state = stepStates[idx]
    if (!state) return ''
    if (
      state.status === 'failed' &&
      state.output.length === 0 &&
      state.errorMessage !== undefined
    ) {
      return `[Step ${returnSteps[0]} (${steps[idx].tool}) failed: ${state.errorMessage}]`
    }
    return state.output
  }

  const sections: string[] = []
  for (const stepNumber of returnSteps) {
    const idx = stepNumber - 1
    const step = steps[idx]
    const state = stepStates[idx]
    if (!state || state.status === 'skipped') {
      sections.push(`=== Step ${stepNumber} (${step.tool}) [skipped] ===`)
      continue
    }
    if (state.status === 'failed') {
      const body = state.output.length > 0 ? state.output : (state.errorMessage ?? 'Step failed.')
      sections.push(`=== Step ${stepNumber} (${step.tool}) [failed] ===\n${body}`)
      continue
    }
    sections.push(`=== Step ${stepNumber} (${step.tool}) ===\n${state.output}`)
  }
  return sections.join('\n\n')
}

export { boundedErrorText, finalizeProgramOutput, formatReturnedOutput }
