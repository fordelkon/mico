import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionDatabase } from '@main/data/sessions/database'
import { verifyVerdictReceipt } from '@mico/agent-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_GOAL_BUDGET,
  GoalRunner,
  type GoalExecutionDriver,
  type GoalTurnRequest,
  type GoalTurnResult,
  type GoalVerificationOutput,
  type GoalVerificationRequest
} from './goal-runner'

const databases: SessionDatabase[] = []
const temporaryDirs: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createDatabase(directory = ':memory:'): Promise<SessionDatabase> {
  const database = new SessionDatabase({ getUserDataPath: () => directory })
  await database.initialize()
  databases.push(database)
  return database
}

function insertSession(database: SessionDatabase, sessionId: string): void {
  database.connection
    .prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
    )
    .run(sessionId, `Session ${sessionId}`)
}

describe('GoalRunner', () => {
  it('user stops a goal when verification is interrupted, then the completed work is counted once', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess')
    const runner = new GoalRunner({ database })
    const goal = runner.createGoal({
      sessionId: 'sess',
      title: 'Verify',
      prompt: 'Inspect files',
      requiredChecks: ['check']
    })
    const controller = new AbortController()
    const result = await runner.runGoalUntilStop(
      goal.id,
      {
        hasUnknownToolOutcomes: () => false,
        executeTurn: async () => ({
          outcome: 'completed',
          stepsUsed: 2,
          durationMs: 100,
          costUsd: 0.1
        }),
        verifyChecks: async () => {
          controller.abort()
          throw new Error('Check stopped')
        }
      },
      controller.signal
    )
    expect(result.goal).toMatchObject({
      status: 'cancelled',
      spentTurns: 1,
      spentSteps: 2,
      spentCostUsd: 0.1
    })
    expect(result.attempts).toMatchObject([{ status: 'cancelled', stepsUsed: 2 }])
  })

  it.each([true, false])(
    'user checks a completed candidate when the verifier goes offline, then only verification retries (recovery %s)',
    async (recovers) => {
      const database = await createDatabase()
      insertSession(database, 'sess-1')
      const runner = new GoalRunner({ database })
      const goal = runner.createGoal({
        sessionId: 'sess-1',
        title: 'Check',
        prompt: 'Check work',
        requiredChecks: ['unit']
      })
      const executeTurn = vi.fn<GoalExecutionDriver['executeTurn']>(async () => ({
        outcome: 'completed',
        stepsUsed: 1,
        durationMs: 50,
        claimedTreeSha: 'candidate'
      }))
      const verifyChecks = vi.fn<GoalExecutionDriver['verifyChecks']>(async () => {
        throw new Error('Verifier offline')
      })
      if (recovers) {
        verifyChecks.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({
          verdict: 'PASS',
          claimedTreeSha: 'candidate',
          testedTreeSha: 'candidate',
          observedChecks: [{ name: 'unit', status: 'pass' }],
          tamperedFiles: []
        })
      }
      const result = await runner.runGoalUntilStop(
        goal.id,
        {
          hasUnknownToolOutcomes: () => false,
          executeTurn,
          verifyChecks
        },
        new AbortController().signal
      )
      expect(executeTurn).toHaveBeenCalledTimes(1)
      expect(verifyChecks).toHaveBeenCalledTimes(recovers ? 2 : 3)
      expect(result.goal.spentTurns).toBe(1)
      expect(result.goal.status).toBe(recovers ? 'completed' : 'paused')
      expect(result.goal.lastError?.includes('Verifier offline') ?? false).toBe(!recovers)
    }
  )

  it('user runs a goal when attempt 1 fails and attempt 2 passes, then feedback drives retry and a valid verdict receipt completes it', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    let clock = 10_000
    const runner = new GoalRunner({ database, now: () => (clock += 1_000) })

    const goal = runner.createGoal({
      id: 'goal-1',
      sessionId: 'sess-1',
      title: 'Fix parser edge case',
      prompt: 'Fix empty token handling and make unit + lint checks pass.',
      requiredChecks: ['unit_tests', 'lint'],
      lockedTestGlobs: ['tests/locked/**']
    })

    expect(goal.budget).toEqual(DEFAULT_GOAL_BUDGET)
    expect(goal.status).toBe('active')

    const seenFeedback: Array<string | undefined> = []
    const driver: GoalExecutionDriver = {
      hasUnknownToolOutcomes: () => false,
      executeTurn: vi.fn<(req: GoalTurnRequest) => Promise<GoalTurnResult>>(async (req) => {
        seenFeedback.push(req.feedback)
        return {
          outcome: 'completed',
          stepsUsed: req.attemptNumber === 1 ? 6 : 4,
          durationMs: 2_500,
          costUsd: 0.15,
          claimedTreeSha: req.attemptNumber === 1 ? 'tree-v1' : 'tree-v2'
        }
      }),
      verifyChecks: vi.fn<(req: GoalVerificationRequest) => Promise<GoalVerificationOutput>>(
        async (req) => {
          if (req.attemptNumber === 1) {
            return {
              verdict: 'FAIL',
              claimedTreeSha: 'tree-v1',
              testedTreeSha: 'tree-v1',
              observedChecks: [
                { name: 'unit_tests', status: 'fail', exitCode: 1, detail: 'Expected [] got null' },
                { name: 'lint', status: 'pass', exitCode: 0 }
              ],
              tamperedFiles: [],
              durationMs: 500,
              summary: 'unit_tests failed: Expected [] got null.'
            }
          }
          return {
            verdict: 'PASS',
            claimedTreeSha: 'tree-v2',
            testedTreeSha: 'tree-v2',
            observedChecks: [
              { name: 'unit_tests', status: 'pass', exitCode: 0 },
              { name: 'lint', status: 'pass', exitCode: 0 }
            ],
            tamperedFiles: [],
            durationMs: 400,
            summary: 'All required checks passed.'
          }
        }
      )
    }

    const summary = await runner.runGoalUntilStop('goal-1', driver, new AbortController().signal)

    expect(summary.goal.status).toBe('completed')
    expect(summary.goal.spentTurns).toBe(2)
    expect(summary.goal.spentSteps).toBe(10)
    expect(summary.goal.spentDurationMs).toBe(5_900)
    expect(summary.goal.spentCostUsd).toBeCloseTo(0.3, 6)
    expect(summary.goal.consecutiveFailures).toBe(0)
    expect(summary.goal.receipt).not.toBeNull()
    expect(verifyVerdictReceipt(summary.goal.receipt!, ['unit_tests', 'lint']).valid).toBe(true)

    expect(seenFeedback[0]).toBeUndefined()
    expect(seenFeedback[1]).toContain('unit_tests failed')

    const attempts = runner.listAttempts('goal-1')
    expect(attempts.map((a) => `${a.attemptNumber}:${a.status}`)).toEqual([
      '1:verification_failed',
      '2:verified'
    ])
  })

  it('user runs a goal when verifier reports tampered files or stale tree SHA, then receipt check rejects completion and pauses', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const runner = new GoalRunner({ database, now: () => 1_000 })

    runner.createGoal({
      id: 'goal-tamper',
      sessionId: 'sess-1',
      title: 'Locked test integrity',
      prompt: 'Fix implementation without touching locked tests.',
      requiredChecks: ['unit_tests'],
      lockedTestGlobs: ['tests/locked/*.test.ts'],
      budget: { maxConsecutiveFailedAttempts: 2 }
    })

    const driver: GoalExecutionDriver = {
      hasUnknownToolOutcomes: () => false,
      executeTurn: async () => ({
        outcome: 'completed',
        stepsUsed: 3,
        durationMs: 1_000,
        costUsd: 0.05,
        claimedTreeSha: 'tree-claimed'
      }),
      verifyChecks: async (req) => ({
        verdict: 'PASS',
        claimedTreeSha: 'tree-claimed',
        testedTreeSha: req.attemptNumber === 1 ? 'tree-stale-mismatch' : 'tree-claimed',
        observedChecks: [{ name: 'unit_tests', status: 'pass', exitCode: 0 }],
        tamperedFiles: req.attemptNumber === 2 ? ['tests/locked/spec.test.ts'] : []
      })
    }

    const summary = await runner.runGoalUntilStop(
      'goal-tamper',
      driver,
      new AbortController().signal
    )

    expect(summary.goal.status).toBe('paused')
    expect(summary.goal.receipt).toBeNull()
    expect(summary.goal.consecutiveFailures).toBe(2)
    expect(summary.goal.lastError).toContain('stagnation limit')
    expect(summary.attempts.map((a) => a.status)).toEqual([
      'verification_failed',
      'verification_failed'
    ])
  })

  it('user runs a goal when unknown tool outcomes exist, then unknown-outcome barrier halts in waiting_reconciliation without spending turns', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const runner = new GoalRunner({ database, now: () => 5_000 })

    runner.createGoal({
      id: 'goal-unknown',
      sessionId: 'sess-1',
      title: 'Safe recovery',
      prompt: 'Apply change safely.',
      requiredChecks: ['unit_tests']
    })

    let hasUnknown = true
    const executeTurn = vi.fn<(req: GoalTurnRequest) => Promise<GoalTurnResult>>(async () => ({
      outcome: 'completed',
      stepsUsed: 2,
      durationMs: 500,
      claimedTreeSha: 'tree-1'
    }))

    const driver: GoalExecutionDriver = {
      hasUnknownToolOutcomes: () => hasUnknown,
      executeTurn,
      verifyChecks: async () => ({
        verdict: 'PASS',
        claimedTreeSha: 'tree-1',
        testedTreeSha: 'tree-1',
        observedChecks: [{ name: 'unit_tests', status: 'pass' }],
        tamperedFiles: []
      })
    }

    const blocked = await runner.runGoalStep('goal-unknown', driver, new AbortController().signal)
    expect(blocked.stopped).toBe(true)
    expect(blocked.stopReason).toBe('waiting_reconciliation')
    expect(blocked.goal).toMatchObject({
      status: 'waiting_reconciliation',
      spentTurns: 0,
      spentSteps: 0,
      spentDurationMs: 0,
      spentCostUsd: 0,
      consecutiveFailures: 0
    })
    expect(runner.listAttempts('goal-unknown')).toEqual([])
    expect(executeTurn).not.toHaveBeenCalled()

    // Once operator reconciles and resumes, execution proceeds and completes.
    hasUnknown = false
    runner.resumeGoal('goal-unknown')
    const completed = await runner.runGoalStep('goal-unknown', driver, new AbortController().signal)
    expect(completed.goal).toMatchObject({ status: 'completed', spentTurns: 1, spentSteps: 2 })
    expect(executeTurn).toHaveBeenCalledTimes(1)
  })

  it('user hibernates a goal for approval when waiting overnight, then HITL wait excludes wall-clock and cost cap pauses accurately', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    let now = 1_000
    const runner = new GoalRunner({ database, now: () => now })

    runner.createGoal({
      id: 'goal-hitl',
      sessionId: 'sess-1',
      title: 'Deploy migration with approval',
      prompt: 'Run migration after approval.',
      requiredChecks: ['migrate_check'],
      budget: {
        maxWallClockMs: 5_000,
        maxBudgetUsd: 1.0,
        maxTotalTurns: 5
      }
    })

    const driver: GoalExecutionDriver = {
      hasUnknownToolOutcomes: () => false,
      executeTurn: async (req) => {
        if (req.attemptNumber === 1) {
          return {
            outcome: 'hibernated',
            stepsUsed: 2,
            durationMs: 60_000,
            approvalWaitMs: 58_000,
            costUsd: 0.4,
            reason: 'Awaiting user approval for shell migration.'
          }
        }
        return {
          outcome: 'completed',
          stepsUsed: 3,
          durationMs: 1_500,
          costUsd: 0.7,
          claimedTreeSha: 'tree-2'
        }
      },
      verifyChecks: async () => ({
        verdict: 'FAIL',
        claimedTreeSha: 'tree-2',
        testedTreeSha: 'tree-2',
        observedChecks: [{ name: 'migrate_check', status: 'fail' }],
        tamperedFiles: [],
        durationMs: 500
      })
    }

    const hibernated = await runner.runGoalStep('goal-hitl', driver, new AbortController().signal)
    expect(hibernated.goal.status).toBe('hibernated')
    expect(hibernated.stopReason).toBe('hibernated')
    // Active duration is 60_000 - 58_000 = 2_000ms (HITL approval wait excluded).
    expect(hibernated.goal.spentDurationMs).toBe(2_000)
    expect(hibernated.goal.consecutiveFailures).toBe(0)

    // Simulate 12 hours passing while hibernated before human clicks approve & resume.
    now += 12 * 60 * 60_000
    runner.resumeGoal('goal-hitl')

    const secondStep = await runner.runGoalStep('goal-hitl', driver, new AbortController().signal)
    // Wall-clock spent is only 2_000 + 1_500 + 500 = 4_000ms (< 5_000ms limit!),
    // while cumulative USD cost hit $1.10 >= $1.00 budget -> pauses specifically for cost budget!
    expect(secondStep.goal.spentDurationMs).toBe(4_000)
    expect(secondStep.goal.status).toBe('paused')
    expect(secondStep.stopReason).toBe('budget_exceeded')
    expect(secondStep.budgetReason).toContain('cost budget')
  })

  it('user restarts when goals are verifying or running, then recoverActiveGoals closes stale attempts and categorizes goals', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-goal-recovery-'))
    temporaryDirs.push(dir)

    const firstDb = await createDatabase(dir)
    insertSession(firstDb, 'sess-1')
    const firstRunner = new GoalRunner({ database: firstDb, now: () => 10_000 })

    firstRunner.createGoal({
      id: 'goal-verifying',
      sessionId: 'sess-1',
      title: 'Interrupted during verification',
      prompt: 'Verify build',
      requiredChecks: ['build']
    })
    firstRunner.createGoal({
      id: 'goal-waiting',
      sessionId: 'sess-1',
      title: 'Hibernated goal',
      prompt: 'Wait for human',
      requiredChecks: ['deploy']
    })

    // Simulate crash mid-verification with an orphaned running attempt row.
    firstDb.connection
      .prepare("UPDATE goals SET status = 'verifying' WHERE id = 'goal-verifying'")
      .run()
    firstDb.connection
      .prepare(
        `INSERT INTO goal_attempts (id, goal_id, attempt_number, status, started_at)
         VALUES ('att-orphan', 'goal-verifying', 1, 'running', 10000)`
      )
      .run()
    firstDb.connection
      .prepare("UPDATE goals SET status = 'hibernated' WHERE id = 'goal-waiting'")
      .run()

    firstDb.close()

    const reopenedDb = await createDatabase(dir)
    const reopenedRunner = new GoalRunner({ database: reopenedDb, now: () => 20_000 })
    const recovered = reopenedRunner.recoverActiveGoals(20_000)

    expect(recovered.interruptedAttempts).toBe(1)
    expect(recovered.resumable.map((g) => g.id)).toEqual(['goal-verifying'])
    expect(recovered.waitingApproval.map((g) => g.id)).toEqual(['goal-waiting'])
    expect(recovered.waitingReconciliation).toEqual([])

    const orphanAttempts = reopenedRunner.listAttempts('goal-verifying')
    expect(orphanAttempts[0]?.status).toBe('failed')
    expect(orphanAttempts[0]?.verificationSummary).toContain('process restart')

    // Lifecycle controls: pause, resume, cancel.
    const paused = reopenedRunner.pauseGoal('goal-verifying', 'User paused')
    expect(paused.status).toBe('paused')
    const resumed = reopenedRunner.resumeGoal('goal-verifying')
    expect(resumed.status).toBe('active')
    const cancelled = reopenedRunner.cancelGoal('goal-verifying', 'No longer needed')
    expect(cancelled.status).toBe('cancelled')
    expect(() => reopenedRunner.pauseGoal('goal-verifying')).toThrow(/terminal status/i)
  })
})
