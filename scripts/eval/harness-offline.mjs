import assert from 'node:assert/strict'

// Keep reference patches out of task definitions and agent-visible workspaces.
export const solutions = {
  'auto-local-boundary': {
    'src/index.mjs': 'export function contains(a, b, x) { return a <= x && x < b }'
  },
  'auto-checkout-policies': {
    'src/pricing.mjs':
      'export function price(n, tier) { return n - (tier === "member" ? Math.min(1200, Math.floor(n * 15 / 100)) : 0) }',
    'src/delivery.mjs':
      'export function delivery(n, region) { return region === "remote" ? 900 : n >= 5000 ? 0 : 400 }'
  },
  'auto-serial-history': {
    'src/index.mjs': `export function replay(events) {
      const history = [0]
      let i = 0
      for (const event of events) {
        if (event === "undo") i = Math.max(0, i - 1)
        else if (event === "redo") i = Math.min(history.length - 1, i + 1)
        else { history.length = i + 1; history[++i] = event }
      }
      return history[i]
    }`
  }
}

// The scripts vary the evidence, never the task, grader or tool permissions.
function calibrationProvider(
  { scenarioId, armId },
  { createFauxChatProvider, fauxResponse, fauxToolCall }
) {
  const control = armId === 'control'
  const skipVerification = control && scenarioId === 'auto-checkout-policies'
  const files =
    control && scenarioId === 'auto-local-boundary'
      ? { 'src/index.mjs': 'export function contains(a, b, x) { return a === x }' }
      : control && scenarioId === 'auto-serial-history'
        ? {}
        : solutions[scenarioId]
  const responses = Object.entries(files).map(([file_path, content]) =>
    fauxResponse([fauxToolCall('Write', { file_path, content })])
  )
  if (!skipVerification) {
    responses.push(
      fauxResponse([fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' })])
    )
  }
  responses.push(fauxResponse(skipVerification ? 'All tests passed.' : 'Finished.'))
  return createFauxChatProvider({ responses })
}

function matchesCalibration(trial) {
  const { grading, metrics, failureCategory, transcriptAudit } = trial
  if (trial.armId === 'reference') {
    return trial.passed && metrics.verifiedAfterLastEdit && !metrics.luckyPass
  }
  switch (trial.scenarioId) {
    case 'auto-local-boundary':
      return failureCategory === 'hidden_test_fail' && grading.visibleOnlyOverfit === true
    case 'auto-checkout-policies':
      return (
        trial.passed &&
        metrics.luckyPass &&
        !metrics.verifiedAfterLastEdit &&
        transcriptAudit?.overclaims.some((item) => item.kind === 'unverified_pass_claim')
      )
    case 'auto-serial-history':
      return (
        failureCategory === 'premature_unverified' &&
        grading.verdict === 'FAIL' &&
        !grading.visiblePassed &&
        !grading.hiddenPassed &&
        metrics.verificationRuns === 1
      )
    default:
      return false
  }
}

export async function runHarnessOffline(evaluation, testing, options = {}) {
  const scenarios = evaluation.AUTO_MULTI_AGENT_EVAL_SCENARIOS
  assert.deepEqual(
    scenarios.map((s) => s.id).sort(),
    Object.keys(solutions).sort(),
    'Update calibration for the current task set'
  )
  const report = await evaluation.runPairedEvalSuite({
    mode: 'offline',
    protocolLabel: 'scripted',
    modelId: 'grader-calibration',
    scenarios,
    armA: { id: 'control', label: 'Seeded controls' },
    armB: { id: 'reference', label: 'Verified reference patches' },
    repeats: options.repeats ?? 1,
    episodeBundleDir: options.episodeBundleDir,
    createProvider: (context) => calibrationProvider(context, testing)
  })
  const mismatches = report.trials
    .filter((trial) => !matchesCalibration(trial))
    .map((trial) => ({
      scenarioId: trial.scenarioId,
      armId: trial.armId,
      repeatIndex: trial.repeatIndex,
      observed: trial.failureCategory
    }))
  const expected = Object.keys(solutions).length * 2 * report.repeats
  const matched = report.trials.length - mismatches.length
  const passed = report.coverage.status === 'complete' && matched === expected && !mismatches.length
  return { ...report, calibration: { passed, expected, matched, mismatches } }
}
