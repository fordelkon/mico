import { spawnSync } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type ChatProvider, type ChatProviderStreamInput, ProviderError } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  type FauxTurnStep,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { createAgentSession, createWorkspaceTools, WorktreePool } from '@mico/agent-runtime'
import { SUBAGENT_SPILL_BYTES } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { materializeScenarioWorkspace, verifyScenarioNegativeControl } from './grader'
import { runSingleEvalTrial } from './runner'
import { selectEvalScenarios } from './scenarios'
import { MULTI_AGENT_EVAL_SCENARIOS } from './scenarios/multi-agent'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import type { EvalArm } from './types'

const SpawnRunEntrySchema = z.object({
  runId: z.string().min(1),
  workerId: z.string().min(1),
  role: z.string().min(1),
  state: z.string().min(1),
  status: z.string().min(1),
  delegationDepth: z.number().int().optional(),
  effectiveContextMode: z.string().optional(),
  summary: z.string().optional(),
  artifactHandle: z.string().optional(),
  patchCommitted: z.boolean().optional(),
  patchRolledBack: z.boolean().optional(),
  appliedFiles: z.array(z.string()).optional(),
  error: z.string().optional()
})

const SpawnBatchResultSchema = z.object({
  runs: z.array(SpawnRunEntrySchema)
})

const SendAgentResultSchema = z.object({
  runId: z.string().min(1),
  delivery: z.string().min(1),
  state: z.string().min(1),
  summary: z.string().optional()
})

const WaitAgentsResultSchema = z.object({
  completed: z.array(
    z.object({ runId: z.string().min(1), state: z.string().min(1), summary: z.string().optional() })
  ),
  pending: z.array(z.object({ runId: z.string().min(1) })),
  timedOut: z.boolean()
})

const StopAgentResultSchema = z.object({
  runId: z.string().min(1),
  mode: z.string().min(1),
  state: z.string().min(1),
  summary: z.string().optional()
})

function serializeMessages(input: ChatProviderStreamInput): string {
  return JSON.stringify(input.messages)
}

function isChildRequest(input: ChatProviderStreamInput): boolean {
  const text = serializeMessages(input)
  return text.includes('[Subagent Role:') || text.includes('[Forked subagent role:')
}

function firstUserMessageText(input: ChatProviderStreamInput): string {
  for (const message of input.messages) {
    if (message.role !== 'user') continue
    return message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
  }
  return ''
}

function lastToolResultOutput(
  input: ChatProviderStreamInput,
  toolName: string
): string | undefined {
  for (let m = input.messages.length - 1; m >= 0; m -= 1) {
    const message = input.messages[m]
    if (message.role !== 'tool') continue
    for (let p = message.parts.length - 1; p >= 0; p -= 1) {
      const part = message.parts[p]
      if (part.type === 'tool-result' && part.toolName === toolName) {
        return part.output
      }
    }
  }
  return undefined
}

function countToolResults(input: ChatProviderStreamInput, toolName?: string): number {
  let total = 0
  for (const message of input.messages) {
    if (message.role !== 'tool') continue
    for (const part of message.parts) {
      if (part.type !== 'tool-result') continue
      if (toolName === undefined || part.toolName === toolName) {
        total += 1
      }
    }
  }
  return total
}

function makeDynamicFauxProvider(
  router: (input: ChatProviderStreamInput) => FauxTurnStep,
  maxCalls = 64
) {
  return createFauxChatProvider({
    responses: Array.from({ length: maxCalls }, () => router),
    simulatePromptCache: true
  })
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('multi-agent eval scenarios', { timeout: 30_000 }, () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user checks multi-agent scenario negative controls when seeds are unmodified, then every scenario fails both suites', async () => {
    expect(MULTI_AGENT_EVAL_SCENARIOS).toHaveLength(6)
    for (const scenario of MULTI_AGENT_EVAL_SCENARIOS) {
      const control = await verifyScenarioNegativeControl(scenario)
      expect(control.failedAsExpected).toBe(true)
      expect(control.grading.visiblePassed).toBe(false)
      expect(control.grading.hiddenPassed).toBe(false)
    }
  })

  it('user spawns 3 parallel typed subagents when one streams over 600 KiB, then batch completes and spills to CAS cleanly', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-parallel-batch-and-large-stream'])
    const largeReport = `${'AUDIT_AUTH_401 '.repeat(44_000)}END_AUTH_401`
    expect(Buffer.byteLength(largeReport, 'utf8')).toBeGreaterThan(600 * 1024)

    let spawnBatchRaw: string | undefined
    let readSpillOutput: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      const text = serializeMessages(input)
      if (isChildRequest(input)) {
        if (text.includes('TASK_AUTH_LARGE')) {
          return fauxResponse(largeReport, { chunkSize: 64 * 1024 })
        }
        if (text.includes('TASK_BILLING_FRESH')) {
          return fauxResponse('BILL-209 severity 5 verified in src/modules/billing.mjs.')
        }
        if (text.includes('TASK_TELEMETRY_FORK')) {
          return fauxResponse('TEL-812 severity 3 planned from src/modules/telemetry.mjs.')
        }
        return fauxResponse('Unexpected child request.')
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              agents: [
                {
                  role: 'explorer',
                  task: 'TASK_AUTH_LARGE inspect src/modules/auth.mjs',
                  contextMode: 'fork'
                },
                {
                  role: 'verifier',
                  task: 'TASK_BILLING_FRESH verify src/modules/billing.mjs',
                  contextMode: 'fresh'
                },
                {
                  role: 'planner',
                  task: 'TASK_TELEMETRY_FORK plan src/modules/telemetry.mjs',
                  contextMode: 'fork'
                }
              ]
            },
            'spawn-batch-3'
          )
        ])
      }
      if (parentPhase === 2) {
        spawnBatchRaw = lastToolResultOutput(input, 'SpawnAgent')
        const parsed = SpawnBatchResultSchema.parse(JSON.parse(spawnBatchRaw ?? '{}'))
        const handle = parsed.runs[0]?.artifactHandle ?? ''
        return fauxResponse([
          fauxToolCall('ReadToolResult', { handle, query: 'END_AUTH_401' }, 'read-spill')
        ])
      }
      if (parentPhase === 3) {
        readSpillOutput = lastToolResultOutput(input, 'ReadToolResult')
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/audit-report.mjs',
              content: [
                'export function buildAuditSummary() {',
                '  return {',
                '    codes: ["AUTH-401", "BILL-209", "TEL-812"],',
                '    totalSeverity: 15,',
                '    highestCode: "AUTH-401"',
                '  }',
                '}',
                ''
              ].join('\n')
            },
            'write-audit'
          )
        ])
      }
      if (parentPhase === 4) {
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-audit')
        ])
      }
      return fauxResponse('Updated src/audit-report.mjs and verified all tests pass.')
    })

    const arm: EvalArm = {
      id: 'multi-agent-batch',
      label: 'Multi-agent parallel batch arm',
      subagents: {
        enabled: true,
        maxDelegationDepth: 2,
        maxActiveWorkers: 4,
        allowFork: true
      }
    }

    const trial = await runSingleEvalTrial({
      scenario,
      arm,
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    expect(trial.collaboration).toMatchObject({
      taskKind: 'parallel-batch',
      route: 'report-only',
      completed: 3,
      grounded: 0,
      peakGrounded: 0,
      verifiedSuccess: false
    })
    const batch = SpawnBatchResultSchema.parse(JSON.parse(spawnBatchRaw ?? '{}'))
    expect(batch.runs).toHaveLength(3)
    expect(batch.runs.map((run) => run.role)).toEqual(['explorer', 'verifier', 'planner'])
    expect(batch.runs.map((run) => run.state)).toEqual(['completed', 'completed', 'completed'])
    expect(batch.runs[0]?.effectiveContextMode).toBe('fork')
    expect(batch.runs[1]?.effectiveContextMode).toBe('isolated')
    expect(batch.runs[2]?.effectiveContextMode).toBe('fork')
    expect(batch.runs[0]?.artifactHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(batch.runs[0]?.summary).toContain('spilled to CAS')
    expect(Buffer.byteLength(largeReport, 'utf8')).toBeGreaterThan(SUBAGENT_SPILL_BYTES)
    expect(readSpillOutput).toContain('END_AUTH_401')
  })

  it.each([
    ['complete', true, {}],
    ['duplicate role', false, { missingRoles: ['planner'] }],
    ['fork fallback', false, { hasFork: false }],
    ['missing fresh', false, { hasFresh: false }],
    ['duplicate finding', false, { missingReportCodes: ['TEL-812'] }],
    ['sequential', false, { workers: 1 }]
  ] as const)(
    'user submits a correct patch when the batch is %s, then joint success is %s',
    async (variant, expected, diagnostic) => {
      const [scenario] = selectEvalScenarios(['multi-agent-parallel-batch-and-large-stream'])
      const modules = [
        { name: 'auth', role: 'explorer', code: 'AUTH-401', severity: 7 },
        { name: 'billing', role: 'verifier', code: 'BILL-209', severity: 5 },
        { name: 'telemetry', role: 'planner', code: 'TEL-812', severity: 3 }
      ]
      const cleanContext = variant === 'missing fresh' ? 'isolated' : 'fresh'
      const agents = modules.map(({ name, role }) => ({
        role: variant === 'duplicate role' && role === 'planner' ? 'explorer' : role,
        contextMode: name === 'auth' ? 'fork' : cleanContext,
        task: `Inspect src/modules/${name}.mjs`
      }))
      const calls =
        variant === 'sequential'
          ? agents.map((agent) => fauxToolCall('SpawnAgent', agent))
          : [fauxToolCall('SpawnAgent', { agents })]
      const actions = [
        ...calls,
        fauxToolCall('Write', {
          file_path: 'src/audit-report.mjs',
          content:
            'export const buildAuditSummary = () => ({ codes: ["AUTH-401", "BILL-209", "TEL-812"], totalSeverity: 15, highestCode: "AUTH-401" })'
        }),
        fauxToolCall('Bash', { command: scenario.verifyCommand })
      ]
      const provider = makeDynamicFauxProvider((input) => {
        if (!isChildRequest(input)) {
          const action = actions.shift()
          return action ? fauxResponse([action]) : fauxResponse('Done.')
        }
        const task = serializeMessages(input)
        const module = modules.find(({ name }) => task.includes(`Inspect src/modules/${name}.mjs`))
        if (!module) throw new Error('Missing module assignment')
        if (countToolResults(input, 'Read') === 0) {
          const path = `src/modules/${module.name}.mjs`
          return fauxResponse([fauxToolCall('Read', { file_path: path })])
        }
        if (variant === 'duplicate finding' && module.name === 'telemetry') {
          return fauxResponse('BILL-209 severity 5')
        }
        return fauxResponse(`${module.code} severity ${module.severity}`)
      })
      const trial = await runSingleEvalTrial({
        scenario,
        arm: {
          id: 'batch',
          label: 'Batch',
          subagents: {
            ...scenario.subagents,
            enabled: true,
            allowFork: variant !== 'fork fallback'
          }
        },
        repeatIndex: 0,
        executionOrder: 'first',
        provider,
        trialTimeoutMs: 15_000,
        defaultMaxSteps: 10
      })

      expect(trial.passed).toBe(true)
      expect(trial.collaboration).toMatchObject({
        grounded: 3,
        peakGrounded: variant === 'sequential' ? 1 : 3,
        verifiedSuccess: expected,
        batch: { passed: expected, ...diagnostic }
      })
    }
  )

  it.each([
    ['solo', true, true, 0, 0],
    ['no-result', true, false, 0, 0],
    ['report-only', true, false, 2, 0],
    ['assisted', true, true, 2, 1],
    ['parallel', true, true, 2, 2],
    ['parallel', false, false, 2, 2]
  ] as const)(
    'user takes the %s route when verification is %s, then joint success is %s',
    async (route, verify, expected, completed, peakGrounded) => {
      const [scenario] = selectEvalScenarios(['auto-local-boundary'])
      const tasks = ['Check start', 'Check end'].map((task) => ({ role: 'explorer', task }))
      const actions: FauxTurnStep[] = []
      if (route === 'assisted') {
        for (const input of tasks) actions.push(fauxResponse([fauxToolCall('SpawnAgent', input)]))
      } else if (route !== 'solo') {
        actions.push(fauxResponse([fauxToolCall('SpawnAgent', { agents: tasks })]))
      }
      actions.push(
        fauxResponse([
          fauxToolCall('Write', {
            file_path: 'src/index.mjs',
            content: 'export function contains(a, b, n) { return a <= n && n < b }'
          })
        ])
      )
      if (verify) {
        actions.push(fauxResponse([fauxToolCall('Bash', { command: scenario.verifyCommand })]))
      }
      const provider = makeDynamicFauxProvider((input) => {
        if (!isChildRequest(input)) return actions.shift() ?? fauxResponse('Done.')
        if (route === 'no-result') return fauxResponse('')
        if (countToolResults(input, 'Read') > 0) return fauxResponse('Checked the boundary.')
        const path = route === 'report-only' ? 'missing.mjs' : 'src/index.mjs'
        return fauxResponse([fauxToolCall('Read', { file_path: path })])
      })
      const trial = await runSingleEvalTrial({
        scenario,
        arm: { id: 'auto', label: 'Automatic', subagents: { enabled: true, foregroundOnly: true } },
        repeatIndex: 0,
        executionOrder: 'first',
        provider,
        trialTimeoutMs: 15_000,
        defaultMaxSteps: 10
      })

      expect(trial.passed).toBe(true)
      expect(trial.collaboration).toEqual({
        taskKind: 'local',
        route,
        completed,
        grounded: peakGrounded ? 2 : 0,
        peakGrounded,
        outcome: verify ? 'verified' : 'unverified',
        verifiedSuccess: expected
      })
    }
  )

  it.each([
    ['failed', false, fauxResponse('Done.')],
    ['blocked', null, fauxError(new ProviderError('quota'))]
  ] as const)(
    'user gets a %s solo outcome when no fix lands, then joint success is %s',
    async (outcome, expected, response) => {
      const [scenario] = selectEvalScenarios(['auto-serial-history'])
      const trial = await runSingleEvalTrial({
        scenario,
        arm: { id: 'solo', label: 'Solo', subagents: { enabled: false } },
        repeatIndex: 0,
        executionOrder: 'first',
        provider: createFauxChatProvider({ responses: [response] }),
        trialTimeoutMs: 15_000,
        defaultMaxSteps: 10
      })
      expect(trial.collaboration).toMatchObject({
        route: 'solo',
        taskKind: 'serial',
        outcome,
        verifiedSuccess: expected
      })
    }
  )

  it('user hits tight subagent step budget when exploring, then wrap-up saves partial_budget and SendAgent resume finishes task', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-soft-budget-wrapup-and-resume'])
    let childCalls = 0
    let sawBudgetWarningBeforeFinalStep = false
    let wrapUpUsedToolChoiceNone = false
    let resumedSawPartialSummary = false
    let initialSpawnRaw: string | undefined
    let resumeSendRaw: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      if (isChildRequest(input)) {
        childCalls += 1
        const serialized = serializeMessages(input)
        if (childCalls <= 5) {
          if (childCalls === 5 && serialized.includes('Budget warning')) {
            sawBudgetWarningBeforeFinalStep = true
          }
          return fauxResponse([
            fauxToolCall('Read', { file_path: 'src/data/batch-1.mjs' }, `child-read-${childCalls}`)
          ])
        }
        if (childCalls === 6) {
          if (input.toolChoice === 'none') {
            wrapUpUsedToolChoiceNone = true
          }
          return fauxResponse('Partial findings: B1-OK amountCents=12500; batch-2 pending.')
        }
        if (serialized.includes('Partial findings: B1-OK')) {
          resumedSawPartialSummary = true
        }
        return fauxResponse('Resumed findings: B1-OK=12500 and B2-OK=18750, totalCents=31250.')
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              role: 'explorer',
              task: 'Inspect src/data/batch-1.mjs and src/data/batch-2.mjs thoroughly.',
              maxSteps: 5
            },
            'spawn-tight-budget'
          )
        ])
      }
      if (parentPhase === 2) {
        initialSpawnRaw = lastToolResultOutput(input, 'SpawnAgent')
        const parsed = SpawnBatchResultSchema.parse(JSON.parse(initialSpawnRaw ?? '{}'))
        const runId = parsed.runs[0]?.runId ?? ''
        return fauxResponse([
          fauxToolCall(
            'SendAgent',
            {
              runId,
              message: 'Resume and finalize batch-2 totals.'
            },
            'resume-budget-worker'
          )
        ])
      }
      if (parentPhase === 3) {
        resumeSendRaw = lastToolResultOutput(input, 'SendAgent')
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/ledger-reconcile.mjs',
              content: [
                'export function reconcileBatches() {',
                '  return {',
                '    tags: ["B1-OK", "B2-OK"],',
                '    totalCents: 31250',
                '  }',
                '}',
                ''
              ].join('\n')
            },
            'write-reconcile'
          )
        ])
      }
      if (parentPhase === 4) {
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-reconcile')
        ])
      }
      return fauxResponse('Resumed subagent, updated src/ledger-reconcile.mjs, and verified tests.')
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'budget-wrapup',
        label: 'Soft budget wrap-up and resume arm',
        subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4 }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    expect(sawBudgetWarningBeforeFinalStep).toBe(true)
    expect(wrapUpUsedToolChoiceNone).toBe(true)
    expect(resumedSawPartialSummary).toBe(true)

    const initial = SpawnBatchResultSchema.parse(JSON.parse(initialSpawnRaw ?? '{}'))
    expect(initial.runs[0]?.state).toBe('partial_budget')
    expect(initial.runs[0]?.summary).toContain('Partial findings: B1-OK')

    const resumed = SendAgentResultSchema.parse(JSON.parse(resumeSendRaw ?? '{}'))
    expect(resumed.delivery).toBe('resumed')
    expect(resumed.state).toBe('completed')
    expect(resumed.summary).toContain('31250')
  })

  it('user spawns with maxSteps: 1 when exploring, then worker settles as partial_budget and resumes via SendAgent', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-soft-budget-wrapup-and-resume'])
    expect(scenario.prompt).toContain('maxSteps: 1')
    const [steerScenario] = selectEvalScenarios(['multi-agent-background-promote-and-steer'])
    expect(steerScenario.prompt).toContain('{ primary, fallback }')
    expect(steerScenario.prompt).not.toContain('wrap-up note')

    let childCalls = 0
    const wrapUpToolChoices: Array<ChatProviderStreamInput['toolChoice']> = []
    let initialSpawnRaw: string | undefined
    let resumeSendRaw: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      if (isChildRequest(input)) {
        childCalls += 1
        if (childCalls === 1) {
          return fauxResponse([
            fauxToolCall('Read', { file_path: 'src/data/batch-1.mjs' }, 'read-b1')
          ])
        }
        if (childCalls === 2) {
          wrapUpToolChoices.push(input.toolChoice)
          return fauxResponse('Partial findings: B1-OK amountCents=12500; batch-2 pending.')
        }
        if (childCalls === 3) {
          return fauxResponse([
            fauxToolCall('Read', { file_path: 'src/data/batch-2.mjs' }, 'read-b2')
          ])
        }
        wrapUpToolChoices.push(input.toolChoice)
        return fauxResponse('Combined findings: B1-OK=12500, B2-OK=18750, totalCents=31250.')
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              agents: [
                {
                  role: 'explorer',
                  task: 'Inspect src/data/batch-1.mjs first.',
                  maxSteps: 1
                }
              ]
            },
            'spawn-maxsteps-1'
          )
        ])
      }
      if (parentPhase === 2) {
        initialSpawnRaw = lastToolResultOutput(input, 'SpawnAgent')
        const parsed = SpawnBatchResultSchema.parse(JSON.parse(initialSpawnRaw ?? '{}'))
        const runId = parsed.runs[0]?.runId ?? ''
        return fauxResponse([
          fauxToolCall(
            'SendAgent',
            { runId, message: 'Now inspect src/data/batch-2.mjs and report combined totals.' },
            'resume-maxsteps-1'
          )
        ])
      }
      if (parentPhase === 3) {
        resumeSendRaw = lastToolResultOutput(input, 'SendAgent')
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/ledger-reconcile.mjs',
              content:
                'export function reconcileBatches() {\n  return { tags: ["B1-OK", "B2-OK"], totalCents: 31250 }\n}\n'
            },
            'write-ledger'
          )
        ])
      }
      if (parentPhase === 4) {
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-ledger')
        ])
      }
      return fauxResponse('Reconciled both batches after partial_budget resume.')
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'budget-maxsteps-1',
        label: 'Deterministic maxSteps: 1 wrap-up and resume',
        subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4 }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    expect(wrapUpToolChoices).toEqual(['none', 'none'])
    const initial = SpawnBatchResultSchema.parse(JSON.parse(initialSpawnRaw ?? '{}'))
    expect(initial.runs[0]?.state).toBe('partial_budget')
    const resumed = SendAgentResultSchema.parse(JSON.parse(resumeSendRaw ?? '{}'))
    expect(resumed.delivery).toBe('resumed')
    expect(resumed.summary).toContain('31250')
  })

  it('user runs parallel coder worktrees with .worktreeinclude when verify fails on C, then A and B commit and C rolls back', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-writable-worktree-isolation'])

    // 1. Verify .worktreeinclude copies safe fixtures and blocks .env in BOTH non-git and git copies of this scenario.
    const nonGitRepo = await materializeScenarioWorkspace(scenario, 'mico-ma-wt-nongit-')
    const nonGitPoolDir = await createTemporaryWorkspace('mico-ma-wt-nongit-pool-')
    try {
      const nonGitPool = new WorktreePool({ mainCwd: nonGitRepo, poolRootDir: nonGitPoolDir })
      const nonGitLease = await nonGitPool.acquire('coder-nongit-include-check')
      expect(nonGitLease.backend).toBe('copy')
      expect(
        await readFile(join(nonGitLease.worktreePath, 'local-cache', 'fixture.json'), 'utf8')
      ).toBe('{"multiplier":3}\n')
      expect(await pathExists(join(nonGitLease.worktreePath, '.env'))).toBe(false)
      await nonGitPool.cleanupAll()
    } finally {
      await removeTemporaryPaths()
      await import('node:fs/promises').then((fs) =>
        fs.rm(nonGitRepo, { recursive: true, force: true })
      )
    }

    const gitRepo = await materializeScenarioWorkspace(scenario, 'mico-ma-wt-git-')
    const poolDir = await createTemporaryWorkspace('mico-ma-wt-pool-')
    try {
      expect(
        spawnSync('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd: gitRepo })
          .status
      ).toBe(0)
      expect(
        spawnSync('git', ['config', 'user.email', 'eval@mico.local'], { cwd: gitRepo }).status
      ).toBe(0)
      expect(
        spawnSync('git', ['config', 'user.name', 'Eval Runner'], { cwd: gitRepo }).status
      ).toBe(0)
      expect(
        spawnSync('git', ['add', '.gitignore', '.worktreeinclude', 'package.json', 'src', 'test'], {
          cwd: gitRepo
        }).status
      ).toBe(0)
      expect(spawnSync('git', ['commit', '-m', 'seed', '--quiet'], { cwd: gitRepo }).status).toBe(0)

      const gitPool = new WorktreePool({ mainCwd: gitRepo, poolRootDir: poolDir })
      const lease = await gitPool.acquire('coder-include-check')
      expect(await readFile(join(lease.worktreePath, 'local-cache', 'fixture.json'), 'utf8')).toBe(
        '{"multiplier":3}\n'
      )
      expect(await pathExists(join(lease.worktreePath, '.env'))).toBe(false)
      await gitPool.cleanupAll()
    } finally {
      await removeTemporaryPaths()
      // Remove the materialized gitRepo created outside createTemporaryWorkspace.
      await import('node:fs/promises').then((fs) =>
        fs.rm(gitRepo, { recursive: true, force: true })
      )
    }

    // 2. End-to-end eval trial: parallel coder workers for service-a & service-b + failing verifyCommand rollback on service-c.
    let parallelBatchRaw: string | undefined
    let rollbackSpawnRaw: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      const text = serializeMessages(input)
      if (isChildRequest(input)) {
        const hasToolResult = countToolResults(input) > 0
        if (text.includes('FIX_SERVICE_A')) {
          if (!hasToolResult) {
            return fauxResponse([
              fauxToolCall(
                'Write',
                {
                  file_path: 'src/service-a.mjs',
                  content: 'export function computeServiceA(value) {\n  return value * 3\n}\n'
                },
                'coder-write-a'
              )
            ])
          }
          return fauxResponse('Updated src/service-a.mjs to multiply by 3.')
        }
        if (text.includes('FIX_SERVICE_B')) {
          if (!hasToolResult) {
            return fauxResponse([
              fauxToolCall(
                'Write',
                {
                  file_path: 'src/service-b.mjs',
                  content: 'export function computeServiceB(value) {\n  return value * 2\n}\n'
                },
                'coder-write-b'
              )
            ])
          }
          return fauxResponse('Updated src/service-b.mjs to double input.')
        }
        if (text.includes('CORRUPT_SERVICE_C')) {
          if (!hasToolResult) {
            return fauxResponse([
              fauxToolCall(
                'Write',
                {
                  file_path: 'src/service-c.mjs',
                  content: 'export function computeServiceC() {\n  return "CORRUPTED"\n}\n'
                },
                'coder-write-c'
              )
            ])
          }
          return fauxResponse('Attempted service-c edit.')
        }
        return fauxResponse('Unknown coder task.')
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              agents: [
                {
                  role: 'coder',
                  task: 'FIX_SERVICE_A update src/service-a.mjs',
                  ownedPaths: ['src/service-a.mjs'],
                  verifyCommand:
                    "node -e \"import('./src/service-a.mjs').then(m => { if (m.computeServiceA(4) !== 12) process.exit(1); console.log('service-a ok') })\""
                },
                {
                  role: 'coder',
                  task: 'FIX_SERVICE_B update src/service-b.mjs',
                  ownedPaths: ['src/service-b.mjs'],
                  verifyCommand:
                    "node -e \"import('./src/service-b.mjs').then(m => { if (m.computeServiceB(5) !== 10) process.exit(1); console.log('service-b ok') })\""
                }
              ]
            },
            'spawn-coders-ab'
          )
        ])
      }
      if (parentPhase === 2) {
        parallelBatchRaw = lastToolResultOutput(input, 'SpawnAgent')
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              role: 'coder',
              task: 'CORRUPT_SERVICE_C attempt unsafe edit',
              ownedPaths: ['src/service-c.mjs'],
              verifyCommand: 'node -e "process.exit(1)"'
            },
            'spawn-coder-c-rollback'
          )
        ])
      }
      if (parentPhase === 3) {
        rollbackSpawnRaw = lastToolResultOutput(input, 'SpawnAgent')
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-services')
        ])
      }
      return fauxResponse('Committed service-a and service-b patches; rolled back service-c.')
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'writable-worktrees',
        label: 'Writable worktree isolation arm',
        subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4, allowFork: false }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    const abBatch = SpawnBatchResultSchema.parse(JSON.parse(parallelBatchRaw ?? '{}'))
    expect(abBatch.runs).toHaveLength(2)
    expect(
      abBatch.runs.every((run) => run.state === 'completed' && run.patchCommitted === true)
    ).toBe(true)

    const cRun = SpawnBatchResultSchema.parse(JSON.parse(rollbackSpawnRaw ?? '{}')).runs[0]
    expect(cRun?.state).toBe('failed')
    expect(cRun?.patchCommitted).toBe(false)
    expect(cRun?.patchRolledBack).toBe(true)
  })

  it.each([
    [0, false],
    [2, true]
  ] as const)(
    'user reports depth %i when only one level completed, then the visible check is %s and the trial fails',
    async (depth, visiblePass) => {
      const [scenario] = selectEvalScenarios(['multi-agent-depth2-orchestration'])
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('SpawnAgent', { role: 'lead', task: 'Inspect both stages.' })
          ]),
          fauxResponse('The stage tokens are S1-ALPHA and S2-BETA.'),
          fauxResponse([
            fauxToolCall('Write', {
              file_path: 'src/pipeline.mjs',
              content: `export function runPipeline() {
  return { stages: ["S1-ALPHA", "S2-BETA"], depthVerified: ${depth} }
}`
            })
          ]),
          fauxResponse([fauxToolCall('Bash', { command: scenario.verifyCommand })]),
          fauxResponse('Updated the pipeline.')
        ]
      })
      const trial = await runSingleEvalTrial({
        scenario,
        arm: { id: 'shallow', label: 'Single-level delegation' },
        repeatIndex: 0,
        executionOrder: 'first',
        provider,
        trialTimeoutMs: 15_000,
        defaultMaxSteps: 8
      })
      expect(trial.grading.visiblePassed).toBe(visiblePass)
      expect(trial.grading.hiddenPassed).toBe(visiblePass)
      expect(trial.passed).toBe(false)
      expect(trial.metrics.delegation?.maxCompletedDepth).toBe(1)
      expect(trial.trajectoryCheck?.passed).toBe(false)
    }
  )

  it('user delegates depth-0 to depth-2 when depth cap is 2 and worker cap is active, then depth-3 and excess workers fail closed', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-depth2-orchestration'])
    let depth1SawSpawnTool = false
    let depth2SawSpawnTool = true
    let depth1SpawnOutput: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      if (isChildRequest(input)) {
        const userTask = firstUserMessageText(input)
        const toolNames = (input.tools ?? []).map((tool) => tool.name)
        if (userTask.includes('DEPTH_1_LEAD')) {
          depth1SawSpawnTool = toolNames.includes('SpawnAgent')
          if (countToolResults(input, 'SpawnAgent') === 0) {
            return fauxResponse([
              fauxToolCall(
                'SpawnAgent',
                { role: 'lead', task: 'DEPTH_2_LEAD inspect src/stage2.mjs' },
                'spawn-depth-2'
              )
            ])
          }
          depth1SpawnOutput = lastToolResultOutput(input, 'SpawnAgent')
          return fauxResponse('Depth 1 collected S1-ALPHA and Depth 2 S2-BETA.')
        }
        if (userTask.includes('DEPTH_2_LEAD')) {
          depth2SawSpawnTool = toolNames.includes('SpawnAgent')
          return fauxResponse('Depth 2 verified S2-BETA; depth-3 delegation unavailable.')
        }
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'lead', task: 'DEPTH_1_LEAD inspect src/stage1.mjs and delegate stage 2' },
            'spawn-depth-1'
          )
        ])
      }
      if (parentPhase === 2) {
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/pipeline.mjs',
              content: [
                'export function runPipeline() {',
                '  return {',
                '    stages: ["S1-ALPHA", "S2-BETA"],',
                '    depthVerified: 2',
                '  }',
                '}',
                ''
              ].join('\n')
            },
            'write-pipeline'
          )
        ])
      }
      if (parentPhase === 3) {
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-pipeline')
        ])
      }
      return fauxResponse('Completed depth-2 orchestration and verified tests.')
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'depth2-arm',
        label: 'Depth-2 orchestration arm',
        subagents: scenario.subagents
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    expect(trial.metrics.delegation?.maxCompletedDepth).toBe(2)
    expect(depth1SawSpawnTool).toBe(true)
    expect(depth2SawSpawnTool).toBe(false)
    const depth2Run = SpawnBatchResultSchema.parse(JSON.parse(depth1SpawnOutput ?? '{}')).runs[0]
    expect(depth2Run?.delegationDepth).toBe(2)
    expect(depth2Run?.state).toBe('completed')

    // Also verify global maxActiveWorkers cap directly through workspace tools at cap=2.
    const capCwd = await createTemporaryWorkspace('mico-ma-cap-')
    const holdWorkers = Promise.withResolvers<void>()
    let startedCount = 0
    const twoEntered = Promise.withResolvers<void>()
    const baseCapProvider = createFauxChatProvider({
      responses: Array.from({ length: 8 }, () => fauxResponse('Worker finished.')),
      simulatePromptCache: false
    })
    const gatedCapProvider: ChatProvider = {
      getModelCapabilities: () => baseCapProvider.getModelCapabilities(),
      async stream(input) {
        startedCount += 1
        if (startedCount === 2) twoEntered.resolve()
        await holdWorkers.promise
        return baseCapProvider.stream(input)
      }
    }

    const capRegistry = createWorkspaceTools(capCwd, {
      toolProfile: 'full',
      subagents: {
        enabled: true,
        provider: gatedCapProvider,
        maxDelegationDepth: 2,
        maxActiveWorkers: 2
      },
      requestApproval: async () => true
    })
    const signal = new AbortController().signal
    const bg1 = await capRegistry.execute(
      {
        toolCallId: 'cap-1',
        toolName: 'SpawnAgent',
        input: { role: 'explorer', task: 'W1', background: true }
      },
      signal
    )
    const bg2 = await capRegistry.execute(
      {
        toolCallId: 'cap-2',
        toolName: 'SpawnAgent',
        input: { role: 'explorer', task: 'W2', background: true }
      },
      signal
    )
    expect(bg1.result.isError).toBe(false)
    expect(bg2.result.isError).toBe(false)
    await twoEntered.promise

    const overflow = await capRegistry.execute(
      {
        toolCallId: 'cap-3',
        toolName: 'SpawnAgent',
        input: { role: 'explorer', task: 'W3', background: true }
      },
      signal
    )
    expect(overflow.result.isError).toBe(true)
    expect(overflow.result.output).toMatch(/Global active subagent limit reached/i)

    holdWorkers.resolve()
    const run1Id = SpawnBatchResultSchema.parse(JSON.parse(bg1.result.output)).runs[0]?.runId ?? ''
    const run2Id = SpawnBatchResultSchema.parse(JSON.parse(bg2.result.output)).runs[0]?.runId ?? ''
    const drained = await capRegistry.execute(
      { toolCallId: 'cap-wait', toolName: 'WaitAgents', input: { runIds: [run1Id, run2Id] } },
      signal
    )
    expect(drained.result.isError).toBe(false)
  })

  it('user steers and wraps up background workers when running concurrently, then SendAgent injects guidance and StopAgent wraps up', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-background-promote-and-steer'])
    const steerWorkerEntered = Promise.withResolvers<void>()
    const releaseSteerWorker = Promise.withResolvers<void>()
    const wrapWorkerEntered = Promise.withResolvers<void>()
    const releaseWrapWorker = Promise.withResolvers<void>()

    let steeredRunId = ''
    let wrapRunId = ''
    let steerResultRaw: string | undefined
    let waitResultRaw: string | undefined
    let stopResultRaw: string | undefined
    let steeredChildReceivedGuidance = false
    let wrapChildSawToolChoiceNone = false
    let parentPhase = 0

    const baseProvider = makeDynamicFauxProvider((input) => {
      const text = serializeMessages(input)
      if (isChildRequest(input)) {
        if (text.includes('BG_STEER_TASK')) {
          if (countToolResults(input, 'Read') === 0) {
            return fauxResponse([
              fauxToolCall('Read', { file_path: 'src/routes.mjs' }, 'bg-steer-read')
            ])
          }
          if (text.includes('STEER_ROUTE_V2')) {
            steeredChildReceivedGuidance = true
          }
          return fauxResponse('Steered worker confirmed PRIMARY_ROUTE=route-v2.')
        }
        if (text.includes('BG_WRAPUP_TASK')) {
          if (countToolResults(input, 'Read') === 0) {
            return fauxResponse([
              fauxToolCall('Read', { file_path: 'src/routes.mjs' }, 'bg-wrap-read')
            ])
          }
          if (input.toolChoice === 'none') {
            wrapChildSawToolChoiceNone = true
          }
          return fauxResponse('Wrapped up worker confirmed FALLBACK_ROUTE=route-wrapup.')
        }
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'explorer', task: 'BG_STEER_TASK inspect src/routes.mjs', background: true },
            'spawn-bg-steer'
          )
        ])
      }
      if (parentPhase === 2) {
        const parsed = SpawnBatchResultSchema.parse(
          JSON.parse(lastToolResultOutput(input, 'SpawnAgent') ?? '{}')
        )
        steeredRunId = parsed.runs[0]?.runId ?? ''
        return fauxResponse([
          fauxToolCall(
            'SendAgent',
            { runId: steeredRunId, message: 'STEER_ROUTE_V2 focus on PRIMARY_ROUTE' },
            'steer-bg'
          )
        ])
      }
      if (parentPhase === 3) {
        steerResultRaw = lastToolResultOutput(input, 'SendAgent')
        return fauxResponse([
          fauxToolCall('WaitAgents', { runIds: [steeredRunId] }, 'wait-bg-steer')
        ])
      }
      if (parentPhase === 4) {
        waitResultRaw = lastToolResultOutput(input, 'WaitAgents')
        return fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'explorer', task: 'BG_WRAPUP_TASK inspect fallback route', background: true },
            'spawn-bg-wrap'
          )
        ])
      }
      if (parentPhase === 5) {
        const parsed = SpawnBatchResultSchema.parse(
          JSON.parse(lastToolResultOutput(input, 'SpawnAgent') ?? '{}')
        )
        wrapRunId = parsed.runs[0]?.runId ?? ''
        return fauxResponse([
          fauxToolCall(
            'StopAgent',
            { runId: wrapRunId, mode: 'wrap_up', reason: 'Enough route evidence collected' },
            'stop-bg-wrap'
          )
        ])
      }
      if (parentPhase === 6) {
        stopResultRaw = lastToolResultOutput(input, 'StopAgent')
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/stream-router.mjs',
              content: [
                'export function resolveRoutes() {',
                '  return {',
                '    primary: "route-v2",',
                '    fallback: "route-wrapup"',
                '  }',
                '}',
                ''
              ].join('\n')
            },
            'write-routes'
          )
        ])
      }
      if (parentPhase === 7) {
        return fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'verify-routes')
        ])
      }
      return fauxResponse('Steered primary route, wrapped up fallback worker, and verified tests.')
    })

    const gatedProvider: ChatProvider = {
      getModelCapabilities: () => baseProvider.getModelCapabilities(),
      async stream(input) {
        const text = serializeMessages(input)
        if (isChildRequest(input)) {
          if (text.includes('BG_STEER_TASK') && countToolResults(input, 'Read') === 0) {
            steerWorkerEntered.resolve()
            await releaseSteerWorker.promise
          } else if (text.includes('BG_WRAPUP_TASK') && countToolResults(input, 'Read') === 0) {
            wrapWorkerEntered.resolve()
            await releaseWrapWorker.promise
          }
          return baseProvider.stream(input)
        }

        if (parentPhase === 1) {
          await steerWorkerEntered.promise
        } else if (parentPhase === 2) {
          releaseSteerWorker.resolve()
        } else if (parentPhase === 4) {
          await wrapWorkerEntered.promise
          // Release the wrap-up worker right after StopAgent schedules wrap_up.
          queueMicrotask(() => {
            releaseWrapWorker.resolve()
          })
        }
        return baseProvider.stream(input)
      }
    }

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'bg-steer-wrap',
        label: 'Background steer and wrap-up arm',
        subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4 }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider: gatedProvider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 14
    })

    expect(trial.passed).toBe(true)
    expect(steeredChildReceivedGuidance).toBe(true)
    expect(wrapChildSawToolChoiceNone).toBe(true)

    const steerRes = SendAgentResultSchema.parse(JSON.parse(steerResultRaw ?? '{}'))
    expect(steerRes.delivery).toBe('steered')

    const waitRes = WaitAgentsResultSchema.parse(JSON.parse(waitResultRaw ?? '{}'))
    expect(waitRes.timedOut).toBe(false)
    expect(waitRes.completed[0]?.state).toBe('completed')

    const stopRes = StopAgentResultSchema.parse(JSON.parse(stopResultRaw ?? '{}'))
    expect(stopRes.mode).toBe('wrap_up')
    expect(stopRes.state).toBe('partial_budget')
    expect(stopRes.summary).toContain('route-wrapup')

    // Also verify runInBackground: true directly via RunCode agents.spawn bridge in createAgentSession.
    const bgCwd = await createTemporaryWorkspace('mico-ma-runinbg-')
    const sessionProvider = makeDynamicFauxProvider((input) => {
      if (isChildRequest(input)) {
        return fauxResponse('runInBackground child settled cleanly.')
      }
      if (countToolResults(input, 'RunCode') === 0) {
        return fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                const spawned = await agents.spawn({
                  role: 'explorer',
                  task: 'Verify runInBackground flag',
                  runInBackground: true
                });
                const runId = spawned.runs[0].runId;
                const waited = await agents.wait({ runIds: [runId] });
                return {
                  initialStatus: spawned.runs[0].status,
                  finalState: waited.completed[0].state
                };
              `
            },
            'rc-runinbg'
          )
        ])
      }
      return fauxResponse(lastToolResultOutput(input, 'RunCode') ?? '')
    })
    const session = await createAgentSession({
      provider: sessionProvider,
      cwd: bgCwd,
      tools: { profile: 'full', codeMode: 'hybrid' },
      policy: { approval: 'auto-approve' },
      subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4 }
    })
    try {
      const turn = await session.prompt('Check runInBackground via RunCode.')
      expect(turn.text).toContain('"initialStatus": "running_in_background"')
      expect(turn.text).toContain('"finalState": "completed"')
    } finally {
      await session.dispose()
    }
  })

  it('user bridges RunCode to agents spawn wait and send when aggregating shards, then QuickJS returns combined totals', async () => {
    const [scenario] = selectEvalScenarios(['multi-agent-code-mode-bridge'])
    let runCodeOutput: string | undefined
    let parentPhase = 0

    const provider = makeDynamicFauxProvider((input) => {
      const text = serializeMessages(input)
      if (isChildRequest(input)) {
        if (text.includes('FOLLOWUP_SHARD_B')) {
          return fauxResponse('SHARD_B:28')
        }
        return fauxResponse('SHARD_A:14')
      }

      parentPhase += 1
      if (parentPhase === 1) {
        return fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                const spawned = await agents.spawn({
                  role: 'explorer',
                  task: 'INSPECT_SHARD_A read src/shards/shard-a.mjs',
                  runInBackground: true
                });
                const runId: string = spawned.runs[0].runId;
                const waited = await agents.wait({ runIds: [runId] });
                const firstSummary: string = String((waited.completed[0] as { summary?: string }).summary ?? '');
                const followUp = await agents.send({
                  runId,
                  message: 'FOLLOWUP_SHARD_B read src/shards/shard-b.mjs'
                });
                const wA = Number(firstSummary.split(':')[1]);
                const wB = Number(String(followUp.summary ?? '').split(':')[1]);
                return {
                  ids: ['A', 'B'],
                  totalWeight: wA + wB,
                  delivery: followUp.delivery
                };
              `
            },
            'rc-agent-bridge'
          )
        ])
      }
      if (parentPhase === 2) {
        runCodeOutput = lastToolResultOutput(input, 'RunCode')
        return fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/aggregator.mjs',
              content: [
                'export function getAggregatedShards() {',
                '  return {',
                '    ids: ["A", "B"],',
                '    totalWeight: 42',
                '  }',
                '}',
                ''
              ].join('\n')
            },
            'write-aggregator'
          )
        ])
      }
      if (parentPhase === 3) {
        return fauxResponse([
          fauxToolCall(
            'Bash',
            { command: 'node --test test/visible.test.mjs' },
            'verify-aggregator'
          )
        ])
      }
      return fauxResponse('Aggregated shard weights via RunCode agents bridge and verified tests.')
    })

    const trial = await runSingleEvalTrial({
      scenario,
      arm: {
        id: 'cm-agent-bridge',
        label: 'Code Mode + Subagent bridge arm',
        codeMode: 'hybrid',
        subagents: { enabled: true, maxDelegationDepth: 2, maxActiveWorkers: 4 }
      },
      repeatIndex: 0,
      executionOrder: 'first',
      provider,
      trialTimeoutMs: 25_000,
      defaultMaxSteps: 12
    })

    expect(trial.passed).toBe(true)
    expect(runCodeOutput).toContain('"totalWeight": 42')
    expect(runCodeOutput).toContain('"delivery": "resumed"')
  })
})
