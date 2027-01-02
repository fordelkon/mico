import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '@mico/agent-core'
import { createChatProvider } from '@mico/ai-providers'
import * as coding from '@mico/coding-agent'
import * as memory from '@mico/coding-agent/knowledge'
import { THINKING_SELECTIONS } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { runContextLive } from './context-live.mjs'
import {
  planContextMatrix,
  planContextRetries,
  runContextMatrix,
  summarizeContextCell
} from './context-matrix.mjs'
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
      // A scored failure is evidence, not an invitation to reroll the task.
      const preview = await planContextRetries(join(outDir, folder, cell.file), THINKING_SELECTIONS)
      expect(preview).toMatchObject({ plannedTrials: 0, pairs: [] })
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

  it('user compares pairs when requests fail or retry, then only excluded pairs get previews', async () => {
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
    const dir = await mkdtemp(join(tmpdir(), 'mico-retry-'))
    const file = join(dir, 'cell-1.json')
    try {
      const source = {
        ...report,
        repeats: 4,
        mode: 'live',
        protocol: 'openai-compatible',
        maxSteps: 8,
        timeoutMs: 90000,
        apiKey: 'private-key',
        baseUrl: 'https://private.invalid'
      }
      const raw = JSON.stringify(source)
      await writeFile(file, raw)
      const preview = await planContextRetries(file, THINKING_SELECTIONS)
      expect(await readFile(file, 'utf8')).toBe(raw)
      expect(JSON.stringify(preview)).not.toContain('private')
      expect(preview).toMatchObject({
        plannedTrials: 6,
        pairs: [
          { repeat: 2, reason: 'unverified', originalFirst: 'candidate', orderChanged: true },
          { repeat: 3, reason: 'error', retryFirst: 'control', orderChanged: false },
          { repeat: 4, reason: 'missing', orderChanged: true }
        ]
      })
      for (const { argv } of preview.pairs) {
        expect(argv).toEqual([
          '--suite',
          'context-matrix',
          '--protocol',
          'openai',
          '--models',
          'example',
          '--efforts',
          'high',
          '--scenarios',
          'memory',
          '--repeats',
          '1',
          '--max-steps',
          '8',
          '--timeout-ms',
          '90000',
          '--dry-run'
        ])
      }
      for (const model of ['--out-dir', 'two,models', 'model;echo']) {
        await writeFile(file, JSON.stringify({ ...source, model }))
        await expect(planContextRetries(file, THINKING_SELECTIONS)).rejects.toThrow(/valid model/)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('user recovers from a stalled HTTP 200 retry, then aborted attempt is excluded while none->low downgrades stay unverified', async () => {
    const completed = { status: 200, model: 'example', effort: 'high' }
    const stalled = { status: 200, aborted: true, model: 'example', effort: 'high' }
    const step = { kind: 'model_step:1', thinkingEffort: 'high' }
    const makeTrial = (arm, attempts, thinkingEffort = 'high') => ({
      scenario: 'memory',
      repeat: 1,
      arm,
      attempts,
      steps: [{ ...step, thinkingEffort }],
      passed: true,
      durationMs: 100,
      usage: { usageStatus: 'missing', totalTokens: null }
    })

    const recoveredReport = {
      model: 'example',
      thinking: 'high',
      scenarios: ['memory'],
      repeats: 1,
      trials: [makeTrial('control', [stalled, completed]), makeTrial('candidate', [completed])]
    }
    expect(summarizeContextCell(recoveredReport)).toMatchObject({
      comparablePairs: 1,
      unverifiedPairs: 0,
      controlPassed: 1,
      candidatePassed: 1,
      requests: 3
    })

    // Strict honesty: a 'none' request downgraded to 'low' must remain unverified.
    const downgradedReport = {
      model: 'example',
      thinking: 'none',
      scenarios: ['memory'],
      repeats: 1,
      trials: [
        makeTrial(
          'control',
          [
            { status: 400, model: 'example', effort: 'none' },
            { status: 200, model: 'example', effort: 'low' }
          ],
          'none'
        ),
        makeTrial('candidate', [{ status: 200, model: 'example', effort: 'none' }], 'none')
      ]
    }
    expect(summarizeContextCell(downgradedReport)).toMatchObject({
      comparablePairs: 0,
      unverifiedPairs: 1
    })

    // End-to-end TTFT stall recovery with createObservedProvider + runContextLive.
    const report = await runContextLive({
      args: {
        ...settings,
        scenarios: ['memory'],
        repeats: 1,
        thinkingEffort: 'high',
        retryDelayMs: 0,
        stepStallTimeoutMs: 40
      },
      protocol: 'openai-compatible',
      model: 'example',
      provider: (attempts) => {
        let calls = 0
        return createObservedProvider(
          createChatProvider,
          {
            provider: 'openai-compatible',
            modelId: 'example',
            baseUrl: 'https://gateway.invalid',
            apiKey: 'private-key'
          },
          attempts,
          () => {
            calls += 1
            if (calls === 1) {
              return new Response(new ReadableStream({ start() {} }), { status: 200 })
            }
            return new Response(
              'data: ' +
                JSON.stringify({
                  choices: [{ delta: { content: 'QV-781 HU-426' }, finish_reason: 'stop' }]
                }) +
                '\n\ndata: [DONE]\n\n',
              { status: 200 }
            )
          }
        )
      },
      core,
      coding,
      memory
    })
    expect(summarizeContextCell(report)).toMatchObject({
      comparablePairs: 1,
      unverifiedPairs: 0,
      controlPassed: 1,
      candidatePassed: 1
    })
    for (const trial of report.trials) {
      expect(trial.retries).toBe(1)
      expect(trial.attempts[0]).toMatchObject({ status: 200, aborted: true, effort: 'high' })
      expect(trial.attempts[1]).toMatchObject({ status: 200, effort: 'high' })
      expect(trial.attempts[1].aborted).toBeUndefined()
    }
  })
})
