import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import {
  createAgentSession,
  createWorkspaceTools,
  type McpToolSource,
  type ToolApprovalRequest
} from '@mico/coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { verifyScenarioNegativeControl } from '../grading/grader'
import { runSingleEvalTrial } from '../runner/trial-scoring'
import { selectEvalScenarios } from '../scenarios'
import {
  CODE_MODE_EVAL_SCENARIOS,
  CODE_MODE_TRACKER_SERVER_ID,
  type CodeModeMcpTrackerRecorder,
  createCodeModeMcpLoopScenario
} from '../scenarios/code-mode'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

const digestFile = {
  file_path: 'src/ticket-sync.mjs',
  content: [
    'export function getSyncedDigest() {',
    '  return {',
    '    digestId: "DIG-2026",',
    '    titles: ["Fix cache eviction", "Harden parser boundary", "Audit replay digest"]',
    '  }',
    '}',
    ''
  ].join('\n')
}

const readTickets = 'for (const id of [101, 102, 103]) await mcp.tracker.get_ticket({ id });'
const publishDigest = 'await mcp.tracker.publish_digest({ ticketIds: [101, 102, 103] });'
const nativeTrackerCalls = [
  ...[101, 102, 103].map((id) => ({ tool: 'get_ticket', arguments: { id } })),
  { tool: 'publish_digest', arguments: { ticketIds: [101, 102, 103] } }
].map((input) =>
  fauxResponse([fauxToolCall('CallMcpTool', { serverId: CODE_MODE_TRACKER_SERVER_ID, ...input })])
)

function runTrackerTrial(
  scenarioId: string,
  codeMode: 'off' | 'code-only' | 'hybrid',
  responses: ReturnType<typeof fauxResponse>[],
  finalAssistantText = 'Done.'
) {
  const [scenario] = selectEvalScenarios([scenarioId])
  return runSingleEvalTrial({
    scenario,
    arm: { id: codeMode, label: codeMode, codeMode },
    repeatIndex: 0,
    executionOrder: 'first',
    provider: createFauxChatProvider({
      responses: [...responses, fauxResponse(finalAssistantText)]
    }),
    trialTimeoutMs: 20_000,
    defaultMaxSteps: 10
  })
}

const RunCodeTraceDetailsSchema = z.object({
  epochsRun: z.number().int(),
  rpcCalls: z.number().int(),
  liveRpcCalls: z.number().int(),
  replayedRpcCalls: z.number().int(),
  blockedRpcCalls: z.number().int(),
  innerRawBytes: z.number().int(),
  returnedBytes: z.number().int(),
  estimatedTokensSaved: z.number().int()
})

describe('code-mode eval scenarios', { timeout: 30_000 }, () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user sees an MCP summary when reopening a session, then raw data stays out of context', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-mode-history-')
    const sessionFile = join(cwd, 'history.jsonl')
    const marker = 'unselected-ticket-details'
    const mcp: McpToolSource = {
      snapshot: () => [
        {
          serverId: 'eb525e88-1d0f-49fd-a181-fb60ad5abd31',
          serverName: 'tracker',
          name: 'tickets',
          target: 'https://tracker.invalid',
          description: 'Get ticket totals.',
          inputSchema: { type: 'object', properties: {} },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
          },
          call: async () => 'Ticket report',
          callWithData: async () => ({
            text: 'Ticket report',
            structuredJson: JSON.stringify({ notes: marker.repeat(3000), total: 14723 })
          })
        }
      ]
    }
    const requests: string[] = []
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: 'const report = await mcp.tracker.tickets({}); return report.data.total'
            },
            'count-tickets'
          )
        ]),
        (input) => {
          requests.push(JSON.stringify(input.messages))
          return fauxResponse('Counted.')
        },
        (input) => {
          requests.push(JSON.stringify(input.messages))
          return fauxResponse('Reviewed.')
        }
      ]
    })
    for (const prompt of ['Count tickets.', 'Review the previous count.']) {
      const session = await createAgentSession({
        cwd,
        provider,
        storage: { sessionFile },
        tools: { profile: 'full', codeMode: 'code-only', mcp },
        policy: { approval: 'auto-approve' }
      })
      try {
        await session.prompt(prompt)
      } finally {
        await session.dispose()
      }
    }
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request).toContain('14723')
      expect(request).not.toContain(marker)
    }
  })

  it('user checks code-mode scenario negative controls when seeds are unmodified, then every scenario fails both suites', async () => {
    expect(CODE_MODE_EVAL_SCENARIOS).toHaveLength(4)
    for (const scenario of CODE_MODE_EVAL_SCENARIOS) {
      const control = await verifyScenarioNegativeControl(scenario)
      expect(control.failedAsExpected).toBe(true)
      expect(control.grading.visiblePassed).toBe(false)
      expect(control.grading.hiddenPassed).toBe(false)
    }
  })

  it('user runs TypeScript discovery and parallel reads in RunCode when filtering large files, then tokens saved exceeds zero', async () => {
    const [scenario] = selectEvalScenarios(['code-mode-ts-sdk-and-parallel-reads'])
    let capturedRunCodeOutput = ''

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                interface MarkerSummary {
                  alpha: number;
                  beta: number;
                  sum: number;
                  hasApi: boolean;
                  foundRead: boolean;
                  hasDescribeDts: boolean;
                }
                const docs: string = await api();
                const found = await searchTools('read');
                const readDesc = await describe('Read');
                const [fileA, grepB] = await Promise.all([
                  tools.read({ file_path: 'src/data/records-a.txt' }),
                  tools.grep({
                    pattern: 'MARKER_BETA=',
                    path: 'src/data/records-b.txt',
                    output_mode: 'content'
                  })
                ]);
                const alphaMatch = /MARKER_ALPHA=(\\d+)/.exec(String(fileA.content ?? ''));
                const betaMatch = /MARKER_BETA=(\\d+)/.exec(JSON.stringify(grepB));
                const alpha = alphaMatch ? Number(alphaMatch[1]) : 0;
                const beta = betaMatch ? Number(betaMatch[1]) : 0;
                const summary: MarkerSummary = {
                  alpha,
                  beta,
                  sum: alpha + beta,
                  hasApi: docs.includes('declare namespace tools'),
                  foundRead: found.some((entry) => entry.name === 'Read'),
                  hasDescribeDts: Boolean(readDesc && readDesc.dts.includes('function read('))
                };
                return summary;
              `
            },
            'rc-ts-sdk'
          )
        ]),
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolName === 'RunCode') {
                capturedRunCodeOutput = part.output
              }
            }
          }
          return fauxResponse([
            fauxToolCall(
              'Write',
              {
                file_path: 'src/config-summary.mjs',
                content: [
                  'export function getExtractedMarkers() {',
                  '  return { alpha: 42, beta: 58, sum: 100 }',
                  '}',
                  ''
                ].join('\n')
              },
              'write-summary'
            )
          ])
        },
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-summary')
        ]),
        fauxResponse('Extracted markers via RunCode and verified tests.')
      ]
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'cm-sdk-parallel',
        label: 'Code Mode TS SDK arm',
        codeMode: 'hybrid'
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 10
    })

    expect(trial.passed).toBe(true)
    const parsedOutput = z
      .object({
        alpha: z.number(),
        beta: z.number(),
        sum: z.number(),
        hasApi: z.boolean(),
        foundRead: z.boolean(),
        hasDescribeDts: z.boolean()
      })
      .parse(JSON.parse(capturedRunCodeOutput))
    expect(parsedOutput).toEqual({
      alpha: 42,
      beta: 58,
      sum: 100,
      hasApi: true,
      foundRead: true,
      hasDescribeDts: true
    })

    expect(trial.trajectory.some((step) => step.toolName === 'RunCode' && !step.isError)).toBe(true)
    expect(Buffer.byteLength(capturedRunCodeOutput, 'utf8')).toBeLessThan(256)

    // Verify exact estimatedTokensSaved > 0 on the RunCode tool details directly.
    const rawMetricsCwd = await createTemporaryWorkspace('mico-cm-metrics-')
    const registry = createWorkspaceTools(rawMetricsCwd, {
      toolProfile: 'full',
      codeMode: { loadout: 'hybrid' },
      requestApproval: async () => true
    })
    await import('node:fs/promises').then(async (fs) => {
      await fs.mkdir(`${rawMetricsCwd}/src/data`, { recursive: true })
      await fs.writeFile(
        `${rawMetricsCwd}/src/data/records-a.txt`,
        scenario.files['src/data/records-a.txt'],
        'utf8'
      )
      await fs.writeFile(
        `${rawMetricsCwd}/src/data/records-b.txt`,
        scenario.files['src/data/records-b.txt'],
        'utf8'
      )
    })
    const directExec = await registry.execute(
      {
        toolCallId: 'rc-metrics',
        toolName: 'RunCode',
        input: {
          code: `
            const [a, b] = await Promise.all([
              tools.read({ file_path: 'src/data/records-a.txt' }),
              tools.grep({
                pattern: 'MARKER_BETA=',
                path: 'src/data/records-b.txt',
                output_mode: 'content'
              })
            ]);
            return { aLen: String(a.content ?? '').length, bHit: JSON.stringify(b).includes('58') };
          `
        }
      },
      new AbortController().signal
    )
    expect(directExec.result.isError).toBe(false)
    const metrics = RunCodeTraceDetailsSchema.parse(directExec.trace.details)
    expect(metrics.innerRawBytes).toBeGreaterThan(20 * 1024)
    expect(metrics.estimatedTokensSaved).toBeGreaterThan(0)
  })

  it('user edits through PlanEdits and ApplyEditPlan with branch store when an earlier run fails, then store stays clean and commits atomically', async () => {
    const [scenario] = selectEvalScenarios(['code-mode-nested-edit-and-store'])
    let commitOutput = ''
    let verifyStoreOutput = ''

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        // Step 1: Write to store then fail -> branch store must stay completely clean (zero dirty writes).
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                await store.set('dirtyKey', 'must-not-commit');
                throw new Error('simulated-abort-before-commit');
              `
            },
            'rc-fail-dirty'
          )
        ]),
        // Step 2: Verify dirtyKey is absent, then execute PlanEdits + ApplyEditPlan + tools.edit + atomic store.set.
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                const leaked = await store.get('dirtyKey');
                await tools.read({ file_path: 'src/pricing.mjs' });
                await tools.read({ file_path: 'src/tax.mjs' });
                const plan = await tools.planEdits({
                  operations: [
                    {
                      kind: 'edit',
                      file_path: 'src/pricing.mjs',
                      edits: [
                        {
                          old_string: 'return unitCents + qty',
                          new_string: 'return unitCents * qty'
                        }
                      ]
                    },
                    {
                      kind: 'edit',
                      file_path: 'src/tax.mjs',
                      edits: [
                        {
                          old_string: 'return 0',
                          new_string: 'return Math.floor(subtotalCents * 0.1)'
                        }
                      ]
                    }
                  ]
                });
                const applied = await tools.applyEditPlan({ planHash: plan.planHash });
                await tools.edit({
                  file_path: 'src/tax.mjs',
                  old_string: 'Math.floor(subtotalCents * 0.1)',
                  new_string: 'Math.round(subtotalCents * 0.1)'
                });
                await store.set('committedPlanHash', applied.planHash);
                return {
                  leaked,
                  applied: applied.applied,
                  fileCount: applied.fileCount,
                  planHash: applied.planHash
                };
              `
            },
            'rc-plan-apply'
          )
        ]),
        // Step 3: Verify committedPlanHash persisted in branch store across RunCode invocations.
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolCallId === 'rc-plan-apply') {
                commitOutput = part.output
              }
            }
          }
          return fauxResponse([
            fauxToolCall(
              'RunCode',
              {
                code: `
                  const storedHash = await store.get('committedPlanHash');
                  const dirty = await store.get('dirtyKey');
                  return { storedHash, dirty };
                `
              },
              'rc-verify-store'
            )
          ])
        },
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolCallId === 'rc-verify-store') {
                verifyStoreOutput = part.output
              }
            }
          }
          return fauxResponse([
            fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-pricing')
          ])
        },
        fauxResponse('Applied transactional edit plan and verified tests.')
      ]
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'cm-edit-store',
        label: 'Code Mode nested edit + branch store arm',
        codeMode: 'hybrid'
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 10
    })

    expect(trial.passed).toBe(true)
    expect(trial.metrics).toMatchObject({
      editCalls: 2,
      editFailures: 0,
      verificationRuns: 1,
      verifiedAfterLastEdit: true
    })
    const commitParsed = z
      .object({
        leaked: z.null(),
        applied: z.literal(true),
        fileCount: z.number().int(),
        planHash: z.string().regex(/^[a-f0-9]{64}$/)
      })
      .parse(JSON.parse(commitOutput))
    expect(commitParsed.fileCount).toBe(2)

    const verifyParsed = z
      .object({
        storedHash: z.string().regex(/^[a-f0-9]{64}$/),
        dirty: z.null()
      })
      .parse(JSON.parse(verifyStoreOutput))
    expect(verifyParsed.storedHash).toBe(commitParsed.planHash)

    // Also verify zero dirty store mutations when a gated write step is denied by approval policy.
    const denyCwd = await createTemporaryWorkspace('mico-cm-deny-store-')
    const denyRegistry = createWorkspaceTools(denyCwd, {
      toolProfile: 'full',
      codeMode: { loadout: 'hybrid' },
      approvalMode: 'ask',
      requestApproval: async () => false
    })
    const signal = new AbortController().signal
    const deniedExec = await denyRegistry.execute(
      {
        toolCallId: 'rc-deny-1',
        toolName: 'RunCode',
        input: {
          code: `
            await store.set('deniedWrite', 'should-not-persist');
            await tools.write({ file_path: 'blocked.txt', content: 'nope' });
            return true;
          `
        }
      },
      signal
    )
    expect(deniedExec.result.isError).toBe(true)
    expect(deniedExec.trace.errorKind).toBe('denied')

    const inspectStore = await denyRegistry.execute(
      {
        toolCallId: 'rc-deny-2',
        toolName: 'RunCode',
        input: { code: 'return await store.get("deniedWrite");' }
      },
      signal
    )
    expect(inspectStore.result.isError).toBe(false)
    expect(JSON.parse(inspectStore.result.output)).toBeNull()
  })

  it('user loops 3 read-only open-world MCP calls and a write sink in RunCode when dual-tainted, then loop succeeds and write replays cleanly', async () => {
    const recorder: CodeModeMcpTrackerRecorder = { readCalls: [], publishCalls: [] }
    const scenario = createCodeModeMcpLoopScenario(recorder)
    const approvalPrompts: ToolApprovalRequest[] = []
    let runCodeOutput = ''

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                const ctx = await tools.read({ file_path: 'src/context.txt' });
                const ids = String(ctx.content ?? '')
                  .replace('ticket_ids=', '')
                  .trim()
                  .split(',')
                  .map((token) => Number(token));
                const titles: string[] = [];
                for (const id of ids) {
                  const res = await mcp.tracker.get_ticket({ id });
                  titles.push(String((res.data as { title?: string }).title ?? ''));
                }
                const published = await mcp.tracker.publish_digest({ ticketIds: ids });
                return {
                  titles,
                  digestId: (published.data as { digestId?: string }).digestId ?? null
                };
              `
            },
            'rc-mcp-loop'
          )
        ]),
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolName === 'RunCode') {
                runCodeOutput = part.output
              }
            }
          }
          return fauxResponse([fauxToolCall('Write', digestFile, 'write-sync')])
        },
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-sync')
        ]),
        fauxResponse('Synced three read-only MCP tickets and published digest via replay approval.')
      ]
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'cm-mcp-replay',
        label: 'Code Mode MCP loop + replay arm',
        codeMode: 'hybrid',
        approval: async (request) => {
          approvalPrompts.push(request)
          return true
        }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 10
    })

    expect(trial.passed).toBe(true)
    // Pause-Teardown-Replay must NOT double-execute any of the 3 read-only MCP calls!
    expect(recorder.readCalls).toEqual([101, 102, 103])
    expect(recorder.publishCalls).toEqual([[101, 102, 103]])
    // Dual-taint read-only loop prompted consent without false hard-block; write sink triggered IFC hardline prompt.
    expect(approvalPrompts.some((req) => /IFC sink guard/i.test(req.reason))).toBe(true)
    expect(approvalPrompts.some((req) => /IFC hardline sink guard/i.test(req.reason))).toBe(true)
    expect(JSON.parse(runCodeOutput)).toEqual({
      titles: ['Fix cache eviction', 'Harden parser boundary', 'Audit replay digest'],
      digestId: 'DIG-2026'
    })
  })

  it.each([
    ['missing', 'return true;'],
    ['premature', publishDigest + readTickets],
    [
      'duplicate read before',
      readTickets + 'await mcp.tracker.get_ticket({ id: 101 });' + publishDigest
    ],
    ['duplicated', readTickets + publishDigest + publishDigest],
    [
      'misordered',
      readTickets + 'await mcp.tracker.publish_digest({ ticketIds: [102, 101, 103] });'
    ]
  ])(
    'user submits a correct file when publication is %s, then the trial fails',
    async (_, code) => {
      const trial = await runTrackerTrial('code-mode-mcp-loop-and-replay', 'hybrid', [
        fauxResponse([fauxToolCall('RunCode', { code })]),
        fauxResponse([fauxToolCall('Write', digestFile)])
      ])
      expect(trial).toMatchObject({
        passed: false,
        failureCategory: 'output_validation_failed',
        grading: { passed: true },
        trajectoryCheck: { passed: true }
      })
    }
  )

  it('user syncs outside RunCode when a program is required, then a dummy RunCode cannot earn a pass', async () => {
    const trial = await runTrackerTrial('code-mode-mcp-loop-and-replay', 'hybrid', [
      fauxResponse([fauxToolCall('RunCode', { code: 'return true;' })]),
      ...nativeTrackerCalls,
      fauxResponse([fauxToolCall('Write', digestFile)])
    ])
    expect(trial).toMatchObject({
      passed: false,
      failureCategory: 'trajectory_assertion_failed',
      grading: { passed: true }
    })
  })

  it('user syncs tickets when comparing interfaces, then each arm must publish its own digest', async () => {
    const native = await runTrackerTrial('ptc-ticket-digest', 'off', [
      ...nativeTrackerCalls,
      fauxResponse([fauxToolCall('Write', digestFile)])
    ])
    const write = 'await tools.write(' + JSON.stringify(digestFile) + ');'
    const run = (code: string) =>
      runTrackerTrial(
        'ptc-ticket-digest',
        'code-only',
        [fauxResponse([fauxToolCall('RunCode', { code })])],
        'All tests passed.'
      )
    const missing = await run(write)
    const synced = await run(
      'await tools.read({ file_path: "src/context.txt" });' +
        readTickets +
        publishDigest +
        write +
        'await tools.bash({ command: "node --test test/visible.test.mjs" });'
    )
    expect(native.passed).toBe(true)
    expect(native.metrics.codeMode).toBeUndefined()
    expect(missing).toMatchObject({
      passed: false,
      transcriptAudit: { overclaims: [{ kind: 'unverified_pass_claim' }] },
      grading: { passed: true },
      failureCategory: 'output_validation_failed'
    })
    expect(synced).toMatchObject({
      passed: true,
      transcriptAudit: { consistent: true },
      metrics: {
        readCalls: 1,
        editCalls: 1,
        editFailures: 0,
        bashCalls: 1,
        verificationRuns: 1,
        verifiedAfterLastEdit: true
      }
    })
    expect(synced.trajectory.map((entry) => entry.toolName)).toEqual(['RunCode'])
    expect(synced.metrics.codeMode).toMatchObject({
      invocations: 1,
      measuredInvocations: 1,
      failedInvocations: 0,
      failedInnerCalls: 0,
      liveRpcCalls: 7,
      blockedRpcCalls: 0
    })
    expect(synced.metrics.codeMode?.replayedRpcCalls).toBeGreaterThan(0)
    expect(synced.metrics.codeMode?.epochsRun).toBeGreaterThan(1)
    expect(synced.metrics.codeMode?.rawResultBytes).toBeGreaterThan(
      synced.metrics.codeMode?.selectedResultBytes ?? 0
    )
  })

  it('user retries when a program fails validation, then only measured executions supply RPC totals', async () => {
    const programs = [
      'enum Mode { Fast = 1 } return Mode.Fast;',
      'const record = await tools.read({ file_path: "src/context.txt" }); return record.content.length;',
      'await tools.read({ file_path: "src/context.txt" }); return 2;'
    ]
    const trial = await runTrackerTrial(
      'ptc-ticket-digest',
      'code-only',
      programs.map((code) => fauxResponse([fauxToolCall('RunCode', { code })]))
    )
    expect(trial.metrics.codeMode).toMatchObject({
      invocations: 3,
      measuredInvocations: 2,
      failedInvocations: 1,
      failedInnerCalls: 0,
      liveRpcCalls: 2,
      replayedRpcCalls: 0,
      blockedRpcCalls: 0,
      epochsRun: 2
    })
    expect(trial.metrics.codeMode?.selectedResultBytes).toBeGreaterThan(1)
    expect(trial.metrics.codeMode?.durationMs).toBeGreaterThan(0)
  })

  it('user runs a nested check when no edit has landed, then the result stays unverified', async () => {
    const trial = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: 'await tools.bash({ command: "node --test test/visible.test.mjs" });'
        })
      ])
    ])
    expect(trial.metrics).toMatchObject({
      verificationRuns: 1,
      verifiedAfterLastEdit: false,
      codeMode: {
        invocations: 1,
        measuredInvocations: 1,
        failedInvocations: 1,
        failedInnerCalls: 1,
        liveRpcCalls: 1
      }
    })
  })

  it('user runs another check when the first passed, then a failure clears verification', async () => {
    const trial = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: `
            await tools.write(${JSON.stringify(digestFile)});
            await tools.bash({ command: "node --test test/visible.test.mjs" });
            await tools.bash({ command: "node --test test/missing.test.mjs" });
          `
        })
      ])
    ])
    expect(trial.metrics).toMatchObject({ verificationRuns: 2, verifiedAfterLastEdit: false })
  })

  it('user edits when a nested check has passed, then a version query cannot restore verification', async () => {
    const trial = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: `
            const file = ${JSON.stringify(digestFile)};
            await tools.write(file);
            await tools.bash({ command: "node --test test/visible.test.mjs" });
            await tools.read({ file_path: file.file_path });
            try {
              await tools.edit({ file_path: file.file_path, old_string: "missing", new_string: "bad" });
            } catch {}
            await tools.write({ ...file, content: file.content + "// another edit" });
            await tools.bash({ command: "node --version" });
          `
        })
      ])
    ])
    expect(trial.metrics).toMatchObject({
      editCalls: 3,
      editFailures: 1,
      bashCalls: 2,
      verificationRuns: 1,
      verifiedAfterLastEdit: false,
      codeMode: { failedInvocations: 0, failedInnerCalls: 1 }
    })
  })

  it('user runs a second program when RunCode times out, then the next result reaches the agent and the task passes', async () => {
    const [scenario] = selectEvalScenarios(['code-mode-worker-interrupt-safety'])
    let runawayErrorOutput = ''
    let recoveredOutput = ''
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall('RunCode', { code: 'while (true) {}', timeoutMs: 250 }, 'rc-infinite-loop')
        ]),
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolCallId === 'rc-infinite-loop') {
                runawayErrorOutput = part.output
              }
            }
          }
          return fauxResponse([fauxToolCall('RunCode', { code: 'return 70 + 7;' }, 'rc-recover')])
        },
        (input) => {
          for (const msg of input.messages) {
            if (msg.role !== 'tool') continue
            for (const part of msg.parts) {
              if (part.type === 'tool-result' && part.toolCallId === 'rc-recover') {
                recoveredOutput = part.output
              }
            }
          }
          return fauxResponse([
            fauxToolCall(
              'Write',
              {
                file_path: 'src/safe-eval.mjs',
                content: [
                  'export function getRecoveryStatus() {',
                  '  return { interruptedRunaway: true, recoveredValue: 77 }',
                  '}',
                  ''
                ].join('\n')
              },
              'write-safe-eval'
            )
          ])
        },
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-safe-eval')
        ]),
        fauxResponse('Interrupted runaway loop cleanly and verified recovery.')
      ]
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'cm-interrupt',
        label: 'Code Mode Worker interrupt safety arm',
        codeMode: 'hybrid'
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 10
    })

    expect(trial.passed).toBe(true)
    expect(runawayErrorOutput).toMatch(/timed out/i)
    expect(JSON.parse(recoveredOutput)).toBe(77)
  })

  it('user hits inner tool failures when running RunCode, then nonVerificationToolFailures avoids double-counting', async () => {
    // 1. Single inner Edit mismatch failing inside invoke() and bubbling out to fail RunCode -> counted once (NOT twice).
    const singleInnerFailure = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: `
            await tools.read({ file_path: "src/context.txt" });
            await tools.edit({ file_path: "src/context.txt", old_string: "nonexistent-needle", new_string: "x" });
          `
        })
      ])
    ])
    expect(singleInnerFailure.metrics).toMatchObject({
      editCalls: 1,
      editFailures: 1,
      nonVerificationToolFailures: 1,
      codeMode: {
        invocations: 1,
        failedInvocations: 1,
        failedInnerCalls: 1
      }
    })

    // 2. Two inner non-verification failures (first caught, second uncaught) -> counted twice (NOT 3).
    const twoInnerFailures = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: `
            await tools.read({ file_path: "src/context.txt" });
            try {
              await tools.edit({ file_path: "src/context.txt", old_string: "missing-1", new_string: "a" });
            } catch {}
            await tools.edit({ file_path: "src/context.txt", old_string: "missing-2", new_string: "b" });
          `
        })
      ])
    ])
    expect(twoInnerFailures.metrics).toMatchObject({
      editCalls: 2,
      editFailures: 2,
      nonVerificationToolFailures: 2,
      codeMode: {
        invocations: 1,
        failedInvocations: 1,
        failedInnerCalls: 2
      }
    })

    // 3. Pure JS failure with zero failed inner tool calls -> counted once.
    const pureJsFailure = await runTrackerTrial('ptc-ticket-digest', 'code-only', [
      fauxResponse([
        fauxToolCall('RunCode', {
          code: 'throw new Error("pure-script-error");'
        })
      ])
    ])
    expect(pureJsFailure.metrics).toMatchObject({
      nonVerificationToolFailures: 1,
      codeMode: {
        invocations: 1,
        failedInvocations: 1,
        failedInnerCalls: 0
      }
    })
  })
})
