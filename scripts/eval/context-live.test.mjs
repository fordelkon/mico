import * as core from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers'
import * as coding from '@mico/coding-agent'
import { describe, expect, it } from 'vitest'
import * as mcp from '../../packages/coding-agent/src/tools/mcp-tools'
import { runContextLive } from './context-live.mjs'

async function runPair(scenario, control, candidate) {
  const responses = [control, candidate]
  const { trials } = await runContextLive({
    args: { scenarios: [scenario], repeats: 1, timeoutMs: 15000, maxSteps: 8 },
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
