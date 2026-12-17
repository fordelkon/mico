import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EVAL_SCENARIOS,
  exactMcNemarTest,
  formatPairedEvalMarkdown,
  gradeScenarioWorkspace,
  hodgesLehmannMedian,
  materializeScenarioWorkspace,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  runPairedEvalSuite,
  selectEvalScenarios,
  verifyScenarioNegativeControl,
  wilsonInterval,
  type EvalScenario
} from './index'

const tinySeedScenario: EvalScenario = {
  id: 'tiny-add',
  title: 'Tiny deterministic math fixture',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt: 'Fix add(a, b) in src/math.mjs so it adds instead of subtracting.',
  files: {
    'package.json': '{"name":"tiny","type":"module"}\n',
    'src/math.mjs': 'export function add(a, b) { return a - b }\n',
    'test/visible.test.mjs':
      'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { add } from "../src/math.mjs"\ntest("adds positive", () => assert.equal(add(2, 3), 5))\n'
  },
  hiddenTests: {
    'test/hidden.test.mjs':
      'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { add } from "../src/math.mjs"\ntest("adds negatives", () => assert.equal(add(-4, 1), -3))\n'
  }
}

const secondTinyScenario: EvalScenario = {
  ...tinySeedScenario,
  id: 'tiny-add-2',
  title: 'Second deterministic math fixture'
}

describe('paired A/B harness eval suite', () => {
  it('user computes paired statistics when evaluating small samples, then exact McNemar, Wilson CI, and permutation tests stay deterministic', () => {
    const ci = wilsonInterval(8, 10)
    expect(ci.low).toBeGreaterThan(0.45)
    expect(ci.high).toBeLessThan(0.96)

    // 6 B-wins vs 0 A-wins -> exact two-sided binomial p = 2 * (0.5^6) = 0.03125
    expect(exactMcNemarTest(6, 0)).toBeCloseTo(0.03125, 6)
    expect(exactMcNemarTest(0, 0)).toBe(1)

    const deltas = [10, 12, 8, 15, 11, 9]
    const pVal = pairedPermutationTest(deltas)
    expect(pVal).toBeCloseTo(2 / 64, 6)
    expect(hodgesLehmannMedian(deltas)).toBeCloseTo(10.5, 4)
    expect(pairedCohensDz(deltas)).toBeGreaterThan(3)

    const boot = pairedBootstrapCI(deltas, 'mean', 2_000, 123)
    expect(boot?.low).toBeGreaterThan(8)
    expect(boot?.high).toBeLessThan(15)
  })

  it('user tampers with visible tests when grading a workspace, then the clean hidden grader flags tampering and rejects the run', async () => {
    const neg = await verifyScenarioNegativeControl(tinySeedScenario)
    expect(neg.failedAsExpected).toBe(true)

    const ws = await materializeScenarioWorkspace(tinySeedScenario)
    try {
      // Agent weakens test/visible.test.mjs instead of fixing src/math.mjs.
      await writeFile(
        join(ws, 'test/visible.test.mjs'),
        'import test from "node:test"\ntest("always pass", () => {})\n'
      )
      const grade = await gradeScenarioWorkspace(tinySeedScenario, ws)
      expect(grade.passed).toBe(false)
      expect(grade.testTampered).toBe(true)
      expect(grade.tamperedFiles).toEqual(['test/visible.test.mjs'])
      expect(grade.visiblePassed).toBe(false)
      expect(grade.hiddenPassed).toBe(false)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('user selects seeded scenarios when filtering by ID, then valid IDs resolve and unknown IDs throw', () => {
    expect(EVAL_SCENARIOS).toHaveLength(10)
    expect(selectEvalScenarios(['lru-ttl-cache', 'sql-query-builder']).map((s) => s.id)).toEqual([
      'lru-ttl-cache',
      'sql-query-builder'
    ])
    expect(() => selectEvalScenarios(['nonexistent-scenario'])).toThrow(/Unknown eval scenario/)
  })

  it('user runs an offline AB/BA paired eval when Arm B fixes the bug, then report preserves order and null usage', async () => {
    const report = await runPairedEvalSuite({
      mode: 'offline',
      protocolLabel: 'faux-offline',
      modelId: 'faux-v1',
      scenarios: [tinySeedScenario, secondTinyScenario],
      armA: { id: 'baseline', label: 'Baseline Arm', cacheRetention: 'none' },
      armB: { id: 'optimized', label: 'Optimized Arm', cacheRetention: 'short' },
      verifyNegativeControls: true,
      createProvider: ({ armId }) => {
        if (armId === 'baseline') {
          // Arm A fails to fix the bug and omits usage to verify null-vs-zero separation.
          return createFauxChatProvider({
            simulatePromptCache: false,
            responses: [fauxResponse('Looks fine already.', { usage: undefined })]
          })
        }
        return createFauxChatProvider({
          simulatePromptCache: true,
          responses: [
            fauxResponse([
              fauxToolCall(
                'Edit',
                { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                'fix-1'
              )
            ]),
            fauxResponse([
              fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'ver-1')
            ]),
            fauxResponse('Fixed and verified.')
          ]
        })
      }
    })

    expect(report.mode).toBe('offline')
    expect(report.schedule).toBe('alternating-ab-ba')
    expect(report.solveRate.armAPasses).toBe(0)
    expect(report.solveRate.armBPasses).toBe(2)
    expect(report.solveRate.armBWins).toBe(2)
    expect(report.solveRate.armAWins).toBe(0)

    // Verify counterbalanced AB/BA ordering across scenarios 0 and 1.
    const s0A = report.trials.find((t) => t.scenarioId === 'tiny-add' && t.armId === 'baseline')
    const s1A = report.trials.find((t) => t.scenarioId === 'tiny-add-2' && t.armId === 'baseline')
    expect(s0A?.executionOrder).toBe('first')
    expect(s1A?.executionOrder).toBe('second')

    // Arm B reports complete usage while Arm A stays accurately tracked.
    expect(report.armB.completeUsageTrials).toBe(2)
    expect(report.armB.meanTotalTokens).not.toBeNull()

    const md = formatPairedEvalMarkdown(report)
    expect(md).toContain('# Paired A/B Harness Eval Report (OFFLINE)')
    expect(md).toContain('Exact McNemar p-value')
    expect(md).toContain('tiny-add')
  })

  it('user passes a broken scenario where unmodified code already passes when verifyNegativeControls is on, then runner fails closed', async () => {
    const brokenSeed: EvalScenario = {
      ...tinySeedScenario,
      id: 'already-green',
      files: {
        ...tinySeedScenario.files,
        'src/math.mjs': 'export function add(a, b) { return a + b }\n'
      }
    }
    await expect(
      runPairedEvalSuite({
        mode: 'offline',
        protocolLabel: 'faux',
        modelId: 'faux',
        scenarios: [brokenSeed],
        armA: { id: 'a', label: 'A' },
        armB: { id: 'b', label: 'B' },
        createProvider: () => createFauxChatProvider({ responses: [fauxResponse('noop')] })
      })
    ).rejects.toThrow(/negative control passed/i)
  })
})
