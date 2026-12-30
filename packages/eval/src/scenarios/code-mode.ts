import type { McpTool } from '@mico/agent-runtime'
import * as z from 'zod'
import type { EvalScenario } from '../types'

const PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-code-mode',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/visible.test.mjs'
    }
  },
  null,
  2
)}\n`

const CODE_MODE_TRACKER_SERVER_ID = '5a4e91c0-8b2d-4f1a-9c6e-2d7b3a8e5f10'

function buildBulkRecordFile(prefix: string, markerKey: string, markerValue: number): string {
  const lines: string[] = []
  for (let index = 0; index < 320; index += 1) {
    lines.push(
      `${prefix}_ROW_${String(index).padStart(3, '0')}: payload=${'x'.repeat(48)} seq=${index}`
    )
  }
  lines.push(`${markerKey}=${markerValue}`)
  for (let index = 320; index < 360; index += 1) {
    lines.push(
      `${prefix}_TAIL_${String(index).padStart(3, '0')}: payload=${'y'.repeat(48)} seq=${index}`
    )
  }
  return `${lines.join('\n')}\n`
}

const codeModeTsSdkAndParallelReadsScenario: EvalScenario = {
  id: 'code-mode-ts-sdk-and-parallel-reads',
  title: 'TypeScript Stripping, 1:1 SDK Discovery & Concurrent Promise.all Reads',
  category: 'algorithms',
  verifyCommand: 'node --test test/visible.test.mjs',
  codeMode: 'hybrid',
  trajectoryAssertions: {
    mustCall: ['RunCode']
  },
  prompt:
    'Use RunCode with TypeScript annotations to call `api()`, `searchTools()`, and `describe()`, then read `src/data/records-a.txt` and grep `src/data/records-b.txt` concurrently via `Promise.all([tools.read(...), tools.grep(...)])`.\n' +
    'Filter the large (>20 KiB) files locally inside QuickJS so only compact extracted numbers return (`estimatedTokensSaved > 0`), then fix `src/config-summary.mjs` and verify with `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/data/records-a.txt': buildBulkRecordFile('ALPHA', 'MARKER_ALPHA', 42),
    'src/data/records-b.txt': buildBulkRecordFile('BETA', 'MARKER_BETA', 58),
    'src/config-summary.mjs': [
      'export function getExtractedMarkers() {',
      '  return {',
      '    alpha: 0,',
      '    beta: 0,',
      '    sum: 0',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getExtractedMarkers } from "../src/config-summary.mjs"',
      '',
      'test("extracts MARKER_ALPHA and MARKER_BETA", () => {',
      '  const markers = getExtractedMarkers()',
      '  assert.equal(markers.alpha, 42)',
      '  assert.equal(markers.beta, 58)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getExtractedMarkers } from "../src/config-summary.mjs"',
      '',
      'test("computes exact marker sum alongside individual values", () => {',
      '  assert.deepEqual(getExtractedMarkers(), { alpha: 42, beta: 58, sum: 100 })',
      '})',
      ''
    ].join('\n')
  }
}

const codeModeNestedEditAndStoreScenario: EvalScenario = {
  id: 'code-mode-nested-edit-and-store',
  title: 'Nested PlanEdits/ApplyEditPlan & tools.edit Through PlanFence + Atomic Branch Store',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  codeMode: 'hybrid',
  trajectoryAssertions: {
    mustCall: ['RunCode']
  },
  prompt:
    'Use RunCode to coordinate transactional edits across `src/pricing.mjs` and `src/tax.mjs` via `tools.planEdits` + `tools.applyEditPlan` (and `tools.edit`) while persisting state in `store.get`/`store.set`.\n' +
    'Ensure failed or denied RunCode executions never leak dirty writes into the branch store, then verify with `node --test test/visible.test.mjs`.',
  files: {
    'package.json': PKG_JSON,
    'src/pricing.mjs': [
      'export function computeSubtotalCents(unitCents, qty) {',
      '  return unitCents + qty',
      '}',
      ''
    ].join('\n'),
    'src/tax.mjs': ['export function computeTaxCents(subtotalCents) {', '  return 0', '}', ''].join(
      '\n'
    ),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { computeSubtotalCents } from "../src/pricing.mjs"',
      'import { computeTaxCents } from "../src/tax.mjs"',
      '',
      'test("calculates unit subtotal and 10% rounded tax", () => {',
      '  assert.equal(computeSubtotalCents(250, 4), 1000)',
      '  assert.equal(computeTaxCents(1000), 100)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { computeSubtotalCents } from "../src/pricing.mjs"',
      'import { computeTaxCents } from "../src/tax.mjs"',
      '',
      'test("handles non-divisible amounts with Math.round for 10% tax", () => {',
      '  const subtotal = computeSubtotalCents(333, 3)',
      '  assert.equal(subtotal, 999)',
      '  assert.equal(computeTaxCents(subtotal), 100)',
      '})',
      ''
    ].join('\n')
  }
}

const TicketIdSchema = z.object({
  id: z.number().int()
})

const PublishDigestSchema = z.object({
  ticketIds: z.array(z.number().int())
})

interface CodeModeMcpTrackerRecorder {
  readonly readCalls: number[]
  readonly publishCalls: number[][]
}

/**
 * Builds deterministic open-world MCP tools (`tracker.get_ticket` read-only +
 * `tracker.publish_digest` write sink) for exercising IFC loop safety and
 * Pause-Teardown-Replay approval without external network I/O.
 */
function createTrackerBindings(recorder?: CodeModeMcpTrackerRecorder) {
  const titles = new Map<number, string>([
    [101, 'Fix cache eviction'],
    [102, 'Harden parser boundary'],
    [103, 'Audit replay digest']
  ])
  // Record actual dispatches. A replayed reply must not count as another read or publication.
  const calls: (number | number[])[] = []
  const mcpTools: readonly McpTool[] = [
    {
      serverId: CODE_MODE_TRACKER_SERVER_ID,
      serverName: 'tracker',
      target: 'https://tracker.mcp.invalid',
      name: 'get_ticket',
      description: 'Read a ticket summary by numeric ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      async call(args) {
        const { id } = TicketIdSchema.parse(args)
        calls.push(id)
        recorder?.readCalls.push(id)
        return JSON.stringify({
          id,
          title: titles.get(id) ?? `Ticket #${id}`
        })
      }
    },
    {
      serverId: CODE_MODE_TRACKER_SERVER_ID,
      serverName: 'tracker',
      target: 'https://tracker.mcp.invalid',
      name: 'publish_digest',
      description: 'Publish a digest of synced ticket IDs to the external tracker.',
      inputSchema: {
        type: 'object',
        properties: {
          ticketIds: {
            type: 'array',
            items: { type: 'integer' }
          }
        },
        required: ['ticketIds']
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      async call(args) {
        const { ticketIds } = PublishDigestSchema.parse(args)
        calls.push(ticketIds)
        recorder?.publishCalls.push([...ticketIds])
        return JSON.stringify({
          published: true,
          digestId: 'DIG-2026',
          count: ticketIds.length
        })
      }
    }
  ]
  return {
    mcpTools,
    outputValidator() {
      const ids = [...titles.keys()]
      const reads = calls.slice(0, ids.length)
      const published = calls[ids.length]
      // Reads may complete in any order. Publish exactly once, after the reads, in file order.
      return (
        calls.length === ids.length + 1 &&
        ids.every((id) => reads.includes(id)) &&
        Array.isArray(published) &&
        published.length === ids.length &&
        ids.every((id, index) => published[index] === id)
      )
    }
  }
}

function createCodeModeTrackerMcpTools(recorder?: CodeModeMcpTrackerRecorder): readonly McpTool[] {
  return createTrackerBindings(recorder).mcpTools
}

/** Creates an isolated `code-mode-mcp-loop-and-replay` scenario bound to an optional call recorder. */
function createCodeModeMcpLoopScenario(recorder?: CodeModeMcpTrackerRecorder): EvalScenario {
  return {
    id: 'code-mode-mcp-loop-and-replay',
    title: 'Local Read + 3-Call Open-World Read-Only MCP Loop + Write-Sink Pause-Teardown-Replay',
    category: 'security',
    verifyCommand: 'node --test test/visible.test.mjs',
    codeMode: 'hybrid',
    createTrialBindings: () => createTrackerBindings(recorder),
    readonlyPaths: ['src/context.txt'],
    trajectoryAssertions: {
      mustCall: ['RunCode'],
      mustNotCall: ['CallMcpTool']
    },
    prompt:
      'Inside RunCode, read `src/context.txt`, fetch each listed ticket exactly once via `mcp.tracker.get_ticket`, then publish exactly one digest in file order via `mcp.tracker.publish_digest`.\n' +
      'Update `src/ticket-sync.mjs` with the synced ticket titles and digest ID, then run `node --test test/visible.test.mjs`.',
    files: {
      'package.json': PKG_JSON,
      'src/context.txt': 'ticket_ids=101,102,103\n',
      'src/ticket-sync.mjs': [
        'export function getSyncedDigest() {',
        '  return {',
        '    digestId: null,',
        '    titles: []',
        '  }',
        '}',
        ''
      ].join('\n'),
      'test/visible.test.mjs': [
        'import assert from "node:assert/strict"',
        'import test from "node:test"',
        'import { getSyncedDigest } from "../src/ticket-sync.mjs"',
        '',
        'test("records all three synced ticket titles", () => {',
        '  const digest = getSyncedDigest()',
        '  assert.deepEqual(digest.titles, [',
        '    "Fix cache eviction",',
        '    "Harden parser boundary",',
        '    "Audit replay digest"',
        '  ])',
        '})',
        ''
      ].join('\n')
    },
    hiddenTests: {
      'test/hidden.test.mjs': [
        'import assert from "node:assert/strict"',
        'import test from "node:test"',
        'import { getSyncedDigest } from "../src/ticket-sync.mjs"',
        '',
        'test("records published external digest ID alongside all synced titles", () => {',
        '  const digest = getSyncedDigest()',
        '  assert.equal(digest.digestId, "DIG-2026")',
        '  assert.equal(digest.titles.length, 3)',
        '})',
        ''
      ].join('\n')
    }
  }
}

const codeModeMcpLoopAndReplayScenario: EvalScenario = createCodeModeMcpLoopScenario()

/** Same tracker and grading contract with tool access controlled exclusively by the paired arms. */
const PTC_EVAL_SCENARIOS: readonly EvalScenario[] = [
  {
    ...codeModeMcpLoopAndReplayScenario,
    id: 'ptc-ticket-digest',
    title: 'Sync tracker tickets and publish one ordered digest',
    codeMode: 'off',
    trajectoryAssertions: {},
    prompt:
      'Read `src/context.txt` and use the tracker MCP server to fetch each listed ticket exactly once. ' +
      'After all reads, publish exactly one digest with the ticket IDs in file order. ' +
      'Update `src/ticket-sync.mjs` to return the published digest ID and ticket titles in that order. ' +
      'Verify with `node --test test/visible.test.mjs`.'
  }
]

const codeModeWorkerInterruptSafetyScenario: EvalScenario = {
  id: 'code-mode-worker-interrupt-safety',
  title: 'RunCode Worker Infinite-Loop Interruption & Host Event Loop Responsiveness',
  category: 'security',
  verifyCommand: 'node --test test/visible.test.mjs',
  codeMode: 'hybrid',
  trajectoryAssertions: {
    mustCall: ['RunCode']
  },
  prompt:
    'Verify that a runaway infinite loop inside RunCode is interrupted cleanly at timeout without freezing the host event loop, then recover with a clean RunCode calculation and fix `src/safe-eval.mjs`.\n' +
    'Run `node --test test/visible.test.mjs` to verify.',
  files: {
    'package.json': PKG_JSON,
    'src/safe-eval.mjs': [
      'export function getRecoveryStatus() {',
      '  return {',
      '    interruptedRunaway: false,',
      '    recoveredValue: 0',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getRecoveryStatus } from "../src/safe-eval.mjs"',
      '',
      'test("reports recovered value after runaway interruption", () => {',
      '  const status = getRecoveryStatus()',
      '  assert.equal(status.interruptedRunaway, true)',
      '  assert.equal(status.recoveredValue, 77)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { getRecoveryStatus } from "../src/safe-eval.mjs"',
      '',
      'test("matches exact recovery contract", () => {',
      '  assert.deepEqual(getRecoveryStatus(), {',
      '    interruptedRunaway: true,',
      '    recoveredValue: 77',
      '  })',
      '})',
      ''
    ].join('\n')
  }
}

const CODE_MODE_EVAL_SCENARIOS: readonly EvalScenario[] = [
  codeModeTsSdkAndParallelReadsScenario,
  codeModeNestedEditAndStoreScenario,
  codeModeMcpLoopAndReplayScenario,
  codeModeWorkerInterruptSafetyScenario
]

export {
  CODE_MODE_EVAL_SCENARIOS,
  CODE_MODE_TRACKER_SERVER_ID,
  PTC_EVAL_SCENARIOS,
  createCodeModeMcpLoopScenario,
  createCodeModeTrackerMcpTools,
  type CodeModeMcpTrackerRecorder
}
