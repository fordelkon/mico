/** A saved result can include prior attempts and a final report beyond the assignment limit. */
function formatSubagentSteps({
  stepsUsed,
  maxSteps
}: {
  stepsUsed: number
  maxSteps?: number
}): string {
  if (maxSteps && stepsUsed <= maxSteps) {
    return `${stepsUsed} of ${maxSteps} ${maxSteps === 1 ? 'step' : 'steps'} used`
  }
  return `${stepsUsed} ${stepsUsed === 1 ? 'step' : 'steps'} used`
}

function formatElapsedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSeconds = Math.max(1, Math.round(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

export { formatElapsedDuration, formatSubagentSteps }
