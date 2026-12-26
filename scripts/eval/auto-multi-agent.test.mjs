import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import * as codingMod from '@mico/coding-agent'
import * as evalMod from '@mico/eval'
import { expect, it } from 'vitest'
import { buildPairedArms } from './paired-arms.mjs'

const solutions = {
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
  }
  expect(evalMod.formatPairedEvalMarkdown(report)).toContain('workers=2, peak=2')
})
