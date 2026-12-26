import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '@mico/agent-core'
import { createChatProvider, THINKING_SELECTIONS } from '@mico/ai-providers'
import * as coding from '@mico/coding-agent'
import { describe, expect, it } from 'vitest'
import * as memory from '../../src/main/ai/memory/recall/index'
import { runContextLive } from './context-live.mjs'
import { planContextMatrix, runContextMatrix, summarizeContextCell } from './context-matrix.mjs'
import { createObservedProvider } from './request-evidence.mjs'

const settings = {
  models: ['vendor/model', 'model-2'],
  efforts: ['low', 'high'],
  scenarios: ['memory', 'discovery'],
  protocol: 'openai',
  repeats: 2,
  maxSteps: 8,
  timeoutMs: 15000
}

describe('context matrix', () => {
  it('user omits a directory when adding --dry-run, then no credentials are requested', () => {
    const result = spawnSync(
      process.execPath,
      [
        'scripts/eval/run.mjs',
        '--suite',
        'context-matrix',
        '--protocol',
        'openai',
        '--models',
        'model',
        '--efforts',
        'low',
        '--scenarios',
        'memory',
        '--out-dir',
        '--dry-run'
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, MICO_E2E_API_KEY: '', DOTENV_CONFIG_PATH: 'missing-env-file' }
      }
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing value: --out-dir')
    expect(result.stderr).not.toContain('MICO_E2E_API_KEY')
  })

  it('user previews two models when comparing efforts, then both arms and repeats count', () => {
    const plan = planContextMatrix(settings, THINKING_SELECTIONS)
    expect(plan.plannedTrials).toBe(32)
    expect(plan.cells.map(({ model, thinking }) => [model, thinking])).toEqual([
      ['vendor/model', 'low'],
      ['vendor/model', 'high'],
      ['model-2', 'high'],
      ['model-2', 'low']
    ])
  })

  it.each([
    { efforts: ['low', 'hgh'] },
    { protocol: 'anthropic', efforts: ['minimal', 'low'] },
    { protocol: 'anthropic', efforts: ['high', 'xhigh'] },
    { models: ['m', 'm'] },
    { models: ['m', ''] },
    { scenarios: ['memory', 'missing'] },
    { scenarios: ['discovery', 'discovery'] },
    { repeats: 0 },
    { timeoutMs: 2 ** 31 }
  ])('user previews a matrix when options are invalid %j, then no plan is issued', (invalid) => {
    expect(() => planContextMatrix({ ...settings, ...invalid }, THINKING_SELECTIONS)).toThrow(
      /Choose|Supply/
    )
  })

  function respond(attempts, modelId, content) {
    const config = {
      provider: 'openai-compatible',
      modelId,
      baseUrl: 'https://gateway.invalid',
      apiKey: 'private-key'
    }
    return createObservedProvider(
      createChatProvider,
      config,
      attempts,
      () =>
        new Response(
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content }, finish_reason: 'stop' }]
            }) +
            '\n\ndata: [DONE]\n\n'
        )
    )
  }

  it('user compacts at low when the main turn requests high, then both requests count', async () => {
    const report = await runContextLive({
      args: { ...settings, scenarios: ['compaction'], repeats: 1, thinkingEffort: 'high' },
      protocol: 'openai-compatible',
      model: 'example',
      provider: (attempts) => respond(attempts, 'example', 'R-729 K-463 src/ledger.ts'),
      core,
      coding
    })
    expect(summarizeContextCell(report)).toMatchObject({
      comparablePairs: 1,
      controlPassed: 1,
      candidatePassed: 1,
      requests: 3
    })
  })

  it('user repeats a task when results vary, then the report separates any and all passes', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'mico-matrix-'))
    try {
      const args = {
        ...settings,
        outDir,
        scenarios: ['memory'],
        models: ['vendor/model'],
        efforts: ['low']
      }
      const plan = planContextMatrix(args, THINKING_SELECTIONS)
      const answers = ['UNKNOWN', 'QV-781 HU-426', 'UNKNOWN', 'UNKNOWN']
      const success = await runContextMatrix(
        plan,
        {
          args,
          coding,
          core,
          protocol: 'openai-compatible',
          memory,
          provider: (attempts, model) => respond(attempts, model, answers.shift())
        },
        {},
        (text) => text
      )
      expect(success).toBe(false)
      const [folder] = await readdir(outDir)
      const read = (file) => readFile(join(outDir, folder, file), 'utf8')
      const [cell] = JSON.parse(await read('summary.json')).cells
      expect(cell).toMatchObject({
        comparablePairs: 2,
        candidatePassed: 1,
        consistency: {
          k: 2,
          candidate: { passedOnce: 1, passedAll: 0 },
          control: { passedOnce: 0, passedAll: 0 }
        }
      })
      const log = await read('trials.jsonl')
      expect(log).not.toContain('private-key')
      expect(
        log
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line).arm)
      ).toEqual(['control', 'candidate', 'candidate', 'control'])
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('user compares pairs when requests fail or retry, then only matched pairs score', () => {
    const accepted = { status: 200, model: 'example', effort: 'high' }
    function trial(repeat, arm, attempts, error) {
      return {
        scenario: 'memory',
        repeat,
        arm,
        attempts,
        error,
        steps: [{ kind: 'model_step:1', thinkingEffort: 'high' }],
        passed: arm === 'candidate' && !error,
        durationMs: 100,
        usage: { usageStatus: 'missing', totalTokens: null }
      }
    }
    const trials = [
      trial(1, 'control', [accepted]),
      trial(1, 'candidate', [{ ...accepted, status: 400 }, accepted]),
      trial(2, 'candidate', [accepted]),
      trial(2, 'control', [{ ...accepted, effort: null }]),
      trial(3, 'control', [accepted]),
      trial(3, 'candidate', [{ ...accepted, status: 429 }], 'rate_limit')
    ]
    const report = { trials, model: 'example', thinking: 'high', scenarios: ['memory'], repeats: 3 }
    expect(summarizeContextCell(report)).toMatchObject({
      comparablePairs: 1,
      errorPairs: 1,
      unverifiedPairs: 1,
      candidatePassed: 1,
      controlPassed: 0,
      requests: 7,
      totalTokens: null,
      durationMs: 600
    })
    expect(summarizeContextCell({ ...report, trials: trials.slice(2) })).toMatchObject({
      comparablePairs: 0,
      missingPairs: 1,
      candidatePassed: null
    })
  })
})
