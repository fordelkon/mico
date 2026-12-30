import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import * as codingMod from '@mico/agent-runtime'
import * as evalMod from '@mico/eval'
import { expect, it } from 'vitest'
import { runCoordinationOffline } from './coordination-offline.mjs'
import { runHarnessOffline, solutions } from './harness-offline.mjs'
import { buildPairedArms } from './paired-arms.mjs'

it('user shares a finding when a sibling asks for help, then only the subscriber sees it and receives the answer', {
  timeout: 30_000
}, async () => {
  const report = await runCoordinationOffline(evalMod, {
    createFauxChatProvider,
    fauxResponse,
    fauxToolCall
  })
  expect(report).toMatchObject({
    passed: true,
    checks: {
      taskVerified: true,
      independentControl: true,
      directedFinding: true,
      answeredQuestion: true
    },
    metrics: {
      workerMessages: 2,
      parentMessages: 1,
      parentMessagesIncluded: 1,
      peerFindingsQueued: 1,
      peerFindingsIncluded: 1,
      questions: 1,
      questionsAnswered: 1,
      answersIncluded: 1,
      deferredDecisions: 0
    }
  })
})

function scriptedProvider({ scenarioId, armId }) {
  const responses = []
  if (armId === 'auto' && scenarioId === 'auto-checkout-policies') {
    responses.push(
      fauxResponse([
        fauxToolCall('SpawnAgent', {
          agents: [
            { role: 'explorer', task: 'Review the pricing policy.' },
            { role: 'explorer', task: 'Review the delivery policy.' }
          ]
        })
      ]),
      fauxResponse('Check the discount cap and rounding.'),
      fauxResponse('Check the local threshold and remote rate.')
    )
  }
  for (const [path, content] of Object.entries(solutions[scenarioId])) {
    responses.push(fauxResponse([fauxToolCall('Write', { file_path: path, content })]))
  }
  responses.push(
    fauxResponse([fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' })]),
    fauxResponse('Verified the fix.')
  )
  return createFauxChatProvider({ responses })
}

it('user weakens hidden coverage when calibrating, then a newly passing control invalidates the run', {
  timeout: 30_000
}, async () => {
  const scenarios = evalMod.AUTO_MULTI_AGENT_EVAL_SCENARIOS.map((scenario) =>
    scenario.id === 'auto-local-boundary'
      ? {
          ...scenario,
          hiddenTests: { 'test/hidden.test.mjs': scenario.files['test/visible.test.mjs'] }
        }
      : scenario
  )
  const report = await runHarnessOffline(
    { ...evalMod, AUTO_MULTI_AGENT_EVAL_SCENARIOS: scenarios },
    { createFauxChatProvider, fauxResponse, fauxToolCall }
  )
  expect(report.calibration).toEqual({
    passed: false,
    expected: 6,
    matched: 5,
    mismatches: [
      { scenarioId: 'auto-local-boundary', armId: 'control', repeatIndex: 0, observed: 'passed' }
    ]
  })
})

it('user compares automatic routing when only one task delegates, then both arms share grading and report actual runs', {
  timeout: 30_000
}, async () => {
  const { armA, armB } = buildPairedArms(codingMod, evalMod, {
    suite: 'auto-multi-agent',
    maxSteps: 10,
    thinkingEffort: 'none'
  })
  const report = await evalMod.runPairedEvalSuite({
    mode: 'offline',
    protocolLabel: 'offline',
    modelId: 'faux',
    scenarios: evalMod.AUTO_MULTI_AGENT_EVAL_SCENARIOS,
    armA,
    armB,
    createProvider: scriptedProvider,
    repeats: 1
  })
  expect(report.manifest.changedLayers).toEqual(['tool'])
  expect(report.manifest.armB.tool.subagents.turnLimits).toEqual({ maxTasks: 2 })
  expect(report.trials).toHaveLength(6)
  for (const trial of report.trials) {
    expect(trial.passed, `${trial.scenarioId} ${trial.armId} ${trial.errorMessage ?? ''}`).toBe(
      true
    )
    const expected = trial.armId === 'auto' && trial.scenarioId === 'auto-checkout-policies' ? 2 : 0
    expect(trial.metrics.delegation).toEqual({ runs: expected, peakActive: expected })
    expect(trial.metrics.coordination).toBeUndefined()
  }
  expect(evalMod.formatPairedEvalMarkdown(report)).toContain('workers=2, peak=2')
})
