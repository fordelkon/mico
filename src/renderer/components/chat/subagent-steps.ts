import type { SubagentRunRecord } from '@mico/protocol'

/** A report and previous attempts count toward usage, but cannot spend the current tool budget. */
function formatSubagentSteps({ stepsUsed, maxSteps }: SubagentRunRecord['budget']): string {
  return stepsUsed > maxSteps ? `${stepsUsed} total steps` : `${stepsUsed}/${maxSteps} steps`
}

export { formatSubagentSteps }
