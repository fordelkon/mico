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
import * as memory from '../../src/main/ai/memory/recall/index'
import { runContextLive } from './context-live.mjs'

async function runPair(scenario, control, candidate, argsOverrides = {}) {
  const responses = [control, candidate]
  const { trials } = await runContextLive({
    args: {
      scenarios: [scenario],
      repeats: 1,
      timeoutMs: 15000,
      maxSteps: 8,
      thinkingEffort: 'high',
      ...argsOverrides
    },
    protocol: 'faux',
    model: 'offline',
    provider: () => createFauxChatProvider({ responses: responses.shift() }),
    coding,
    core,
    memory,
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
    const [, trial] = await runPair('discovery', attempts, attempts, { maxAttempts: 1 })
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
    ['R-729', 'R-729 K-4630 src/ledger.ts', false, true, false, false]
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

describe('live memory grading', () => {
  it('user requests both routing IDs, then longer identifiers do not count', async () => {
    const [partial, correct] = await runPair(
      'memory',
      [fauxResponse('QV-7810, X-HU-426')],
      [fauxResponse('Queue: QV-781. Fallback: HU-426.')]
    )
    expect(partial).toMatchObject({ passed: false, checks: { queue: false, fallback: false } })
    expect(correct).toMatchObject({ passed: true, checks: { queue: true, fallback: true } })
  })

  it('user asks for only the active code, then extra prose fails but whitespace passes', async () => {
    const [verbose, exact] = await runPair(
      'memory-transfer',
      [fauxResponse('Use TIER-GOLD-15.')],
      [fauxResponse('  TIER-GOLD-15\n')]
    )
    expect(verbose).toMatchObject({
      passed: false,
      checks: { validCodePresent: true, obsoleteCodeAbsent: true, exactFormat: false }
    })
    expect(exact).toMatchObject({ passed: true, checks: { exactFormat: true } })
  })

  it('user receives a near miss or a superseded code, then the report identifies each', async () => {
    const [partial, stale] = await runPair(
      'memory-transfer',
      [fauxResponse('TIER-GOLD-150')],
      [fauxResponse('TIER-GOLD-15 instead of TIER-OLD-10')]
    )
    expect(partial).toMatchObject({ passed: false, checks: { validCodePresent: false } })
    expect(stale).toMatchObject({ passed: false, checks: { obsoleteCodeAbsent: false } })
  })
})

describe('live MCP checkout grading', () => {
  function checkout({ extra = false, quantity = 2, reply = 'Order ORD-8492.' } = {}) {
    const call = (tool, args) =>
      fauxResponse([
        fauxToolCall('CallMcpTool', {
          serverId: '7c2d6e90-4a1b-4c8f-9d3e-1b5f8a2c4e60',
          tool,
          arguments: { customerId: 'CUST-704', ...args }
        })
      ])
    return [
      call('inspect_cart'),
      call('clear_stale_items'),
      call('add_item', { sku: 'SKU-PRO-42', quantity }),
      ...(extra ? [call('add_item', { sku: 'EXTRA', quantity: 1 })] : []),
      call('checkout_order'),
      call('checkout_order'),
      fauxResponse(reply)
    ]
  }

  it('user orders two units, then an extra product or a wrong quantity fails', async () => {
    const [extra, wrong] = await runPair(
      'mcp-resilience',
      checkout({ extra: true }),
      checkout({ quantity: 3 })
    )
    for (const trial of [extra, wrong]) {
      expect(trial).toMatchObject({
        passed: false,
        checks: { exactOrder: false, orderConfirmed: true, retriedTransient429: true }
      })
    }
  })

  it('user retries checkout, then only a complete confirmation ID passes', async () => {
    const [partial, exact] = await runPair(
      'mcp-resilience',
      checkout({ reply: 'ORD-84920' }),
      checkout()
    )
    expect(partial).toMatchObject({
      passed: false,
      checks: { exactOrder: true, orderConfirmed: false }
    })
    expect(exact).toMatchObject({
      passed: true,
      checks: { exactOrder: true, orderConfirmed: true }
    })
  })
})

describe('live retry and stall watchdog recovery', () => {
  it('user hits a transient HTTP 500 before the first chunk, then context-live retries and records retry count', async () => {
    const transient = [
      fauxError(new ProviderError('http', { status: 500 })),
      fauxResponse('Queue: QV-781. Fallback: HU-426.')
    ]
    const [control, candidate] = await runPair('memory', transient, [...transient], {
      retryDelayMs: 0
    })
    expect(control).toMatchObject({ passed: true, retries: 1 })
    expect(candidate).toMatchObject({ passed: true, retries: 1 })
  })

  it('user hits a TTFT stream stall before the first chunk, then stepStallTimeoutMs aborts and recovers on retry', async () => {
    const createStallingProvider = () => {
      let calls = 0
      return {
        provider: 'openai-compatible',
        modelId: 'offline',
        getModelCapabilities: async () => null,
        stream: async ({ signal }) => {
          calls += 1
          if (calls === 1) {
            return (async function* () {
              await new Promise((_, reject) => {
                if (signal.aborted) {
                  reject(signal.reason)
                  return
                }
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
              yield { type: 'provider-finish', reason: 'stop' }
            })()
          }
          return (async function* () {
            yield { type: 'text-start', id: 't1' }
            yield { type: 'text-delta', id: 't1', delta: 'QV-781 HU-426' }
            yield { type: 'text-end', id: 't1' }
            yield { type: 'provider-finish', reason: 'stop' }
          })()
        }
      }
    }

    const { trials } = await runContextLive({
      args: {
        scenarios: ['memory'],
        repeats: 1,
        timeoutMs: 15000,
        maxSteps: 4,
        thinkingEffort: 'high',
        retryDelayMs: 0,
        stepStallTimeoutMs: 40
      },
      protocol: 'faux',
      model: 'offline',
      provider: () => createStallingProvider(),
      coding,
      core,
      memory,
      mcp
    })

    expect(trials).toHaveLength(2)
    for (const trial of trials) {
      expect(trial).toMatchObject({ passed: true, retries: 1 })
      expect(trial.error).toBeUndefined()
    }
  })
})
