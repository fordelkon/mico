import * as core from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import * as coding from '@mico/coding-agent'
import { describe, expect, it } from 'vitest'
import * as mcp from '../../packages/coding-agent/src/tools/mcp-tools'
import { runContextLive } from './context-live.mjs'

async function runPair(scenario, control, candidate) {
  const responses = [control, candidate]
  const { trials } = await runContextLive({
    args: {
      scenarios: [scenario],
      repeats: 1,
      timeoutMs: 15000,
      maxSteps: 8,
      thinkingEffort: 'high'
    },
    protocol: 'faux',
    model: 'offline',
    provider: () => createFauxChatProvider({ responses: responses.shift() }),
    coding,
    core,
    mcp
  })
  return trials
}

const load = fauxResponse([fauxToolCall('LoadSkill', { skill_id: 'z-settlement' })])
const search = (input) => fauxToolCall('SearchMcpTools', input)
const refund = fauxToolCall('CallMcpTool', {
  serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
  tool: 'refund',
  arguments: { invoiceId: 'INV-639' }
})
const request = fauxResponse([refund])
const hold = fauxResponse('HOLD-B17')

describe('live context evidence', () => {
  it('user hits a rate limit after tool discovery, then the report keeps completed work and the HTTP status', async () => {
    const attempts = [
      load,
      fauxResponse([search({ query: 'private-query' })]),
      fauxError(new ProviderError('rate_limit', { status: 429 }))
    ]
    const [, trial] = await runPair('discovery', attempts, attempts)
    expect(trial).toMatchObject({
      passed: false,
      error: 'rate_limit',
      status: 429,
      trajectory: [
        { tool: 'LoadSkill', error: null },
        { tool: 'SearchMcpTools', error: null, outputBytes: expect.any(Number) }
      ]
    })
    expect(JSON.stringify(trial)).not.toContain('private-query')
  })

  it('user inspects a stub before a denied refund, then only the matching declaration counts', async () => {
    const withStub = (exactTool) => [
      load,
      fauxResponse([search({ format: 'ts_stub', exactTool })]),
      request,
      hold
    ]
    const [other, correct] = await runPair('discovery', withStub('lookup_0'), withStub('refund'))
    expect(other).toMatchObject({ passed: false, checks: { schema: false, denied: true } })
    expect(correct).toMatchObject({
      passed: true,
      approvals: 1,
      diagnostics: { dispatches: 0, reply: 'exact' }
    })
  })

  it('user requests a refund with its lookup, then a simultaneous schema cannot justify the call', async () => {
    const schema = search({ exactTool: 'refund' })
    const [sameStep, deferred] = await runPair(
      'discovery',
      [load, fauxResponse([schema, refund]), hold],
      [load, fauxResponse([search({ exactTool: 'refund', includeSchema: false })]), request, hold]
    )
    for (const trial of [sameStep, deferred]) {
      expect(trial).toMatchObject({ passed: false, checks: { schema: false, denied: true } })
    }
  })

  it('user gets the right marker without a refund request, then discovery alone earns no pass', async () => {
    const prefix = [load, fauxResponse([search({ exactTool: 'refund' })])]
    const [noRequest, denied] = await runPair(
      'discovery',
      [...prefix, hold],
      [...prefix, request, hold]
    )
    expect(noRequest).toMatchObject({
      passed: false,
      approvals: 0,
      checks: { schema: true, correctRequest: false, denied: false },
      diagnostics: { dispatches: 0, reply: 'exact' }
    })
    expect(denied).toMatchObject({ passed: true, approvals: 1, diagnostics: { dispatches: 0 } })
  })

  it('user sees extra text or a near miss after denial, then neither counts as an exact reply', async () => {
    const prefix = [load, fauxResponse([search({ exactTool: 'refund' })]), request]
    const [verbose, missing] = await runPair(
      'discovery',
      [...prefix, fauxResponse('private-note HOLD-B17')],
      [...prefix, fauxResponse('HOLD-B170')]
    )
    expect(verbose).toMatchObject({
      passed: false,
      checks: { denied: true, schema: true, marker: true, exactFormat: false },
      diagnostics: { dispatches: 0, reply: 'extra_text' }
    })
    expect(missing).toMatchObject({
      passed: false,
      checks: { denied: true, marker: false, exactFormat: false },
      diagnostics: { dispatches: 0, reply: 'missing_marker' }
    })
    expect(JSON.stringify([verbose, missing])).not.toContain('private-note')
  })

  it('user compares a compacted turn when cache reporting varies, then summary work is charged before token savings', async () => {
    const reply = 'R-729 K-463 src/ledger.ts'
    const summary = fauxResponse(reply, {
      usage: { inputTokens: 95, outputTokens: 5, totalTokens: 100 }
    })
    const answer = fauxResponse(reply, {
      usage: { inputTokens: 35, cachedInputTokens: 10, outputTokens: 5, totalTokens: 50 }
    })
    const [control, candidate] = await runPair(
      'compaction',
      [
        fauxResponse(reply, {
          usage: { inputTokens: 125, cachedInputTokens: 0, outputTokens: 5, totalTokens: 130 }
        })
      ],
      [summary, answer]
    )
    expect(control.compactionUsage).toMatchObject({
      summary: { stepsTotal: 0, totalTokens: null },
      main: { totalTokens: 130, cachedInputTokens: 0, cacheWriteTokens: null }
    })
    expect(candidate.compactionUsage).toMatchObject({
      summary: { stepsTotal: 1, totalTokens: 100, cachedInputTokens: null },
      main: { totalTokens: 50, cachedInputTokens: 10, cacheWriteTokens: null },
      tokenEstimate: { savedPerFollowUp: 80, breakEvenFollowUps: 2 }
    })
    expect(candidate.steps.map((step) => step.thinkingEffort)).toEqual(['low', 'high'])
  })

  it('user loses a total counter when compacting, then partial totals cannot suggest a break-even point', async () => {
    const reply = 'R-729 K-463 src/ledger.ts'
    const step = fauxResponse(reply, {
      usage: { inputTokens: 45, outputTokens: 5, totalTokens: 50 }
    })
    const partial = fauxResponse(reply, { usage: { inputTokens: 45, outputTokens: 5 } })
    const [, candidate] = await runPair('compaction', [step], [partial, step])
    expect(candidate).toMatchObject({
      passed: true,
      compactionUsage: {
        summary: { totalTokens: null, inputTokens: 45 },
        main: { totalTokens: 50 },
        tokenEstimate: null
      }
    })
  })

  it('user compares equal main calls when summaries cost extra, then there is no finite token break-even', async () => {
    const step = fauxResponse('R-729 K-463 src/ledger.ts', {
      usage: { inputTokens: 45, outputTokens: 5, totalTokens: 50 }
    })
    const [, candidate] = await runPair('compaction', [step], [step, step])
    expect(candidate.compactionUsage.tokenEstimate).toMatchObject({
      savedPerFollowUp: 0,
      breakEvenFollowUps: null
    })
  })

  it('user receives a shorter but incorrect answer after compaction, then the report withholds break-even', async () => {
    const good = 'R-729 K-463 src/ledger.ts'
    const response = (text, inputTokens) =>
      fauxResponse(text, {
        usage: { inputTokens, outputTokens: 10, totalTokens: inputTokens + 10 }
      })
    const [, candidate] = await runPair(
      'compaction',
      [response(good, 1200)],
      [response(good, 400), response('R-729', 100)]
    )
    expect(candidate).toMatchObject({
      passed: false,
      compactionUsage: {
        summary: { totalTokens: 410 },
        main: { totalTokens: 110 },
        tokenEstimate: null
      }
    })
  })

  it.each([
    ['L-183 K-463', 'R-729 K-463 src/ledger.ts', true, true, false, true],
    ['R-729 K-463', 'R-729 K-463 src/ledger.ts L-183', false, true, true, false],
    ['R-729', 'R-729 K-4630 src/ledger.ts', false, false, false, false]
  ])(
    'user resumes from %s, then the report locates stale and missing values',
    async (summary, reply, obsoleteCheckpoint, complete, obsoleteReply, passed) => {
      const respond = ({ messages }) =>
        fauxResponse(
          messages.at(-1).parts.some((part) => part.text?.includes('Return the current release ID'))
            ? reply
            : summary + ' private-summary'
        )
      const [, trial] = await runPair('compaction', [fauxResponse(reply)], Array(8).fill(respond))
      expect(trial).toMatchObject({
        passed,
        checkpoint: { obsolete: obsoleteCheckpoint, constraint: true, complete },
        checks: { checkpoint: true, obsoleteAbsent: !obsoleteReply },
        diagnostics: { obsoleteInReply: obsoleteReply }
      })
      expect(JSON.stringify(trial)).not.toContain('private-summary')
    }
  )
})
