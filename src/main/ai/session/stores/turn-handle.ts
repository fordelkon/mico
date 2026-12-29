import { createHash } from 'node:crypto'
import { canonicalJson } from '@main/data/canonical-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ToolExecution, ToolExecutionTrace } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  TurnRunHandle as AgentTurnHandle,
  PendingTurnContext,
  SessionAuthorizationAuditRecord
} from '@mico/coding-agent'
import type { ApprovalMode, ChatMessage, ExecutionProfileSnapshot } from '@mico/protocol'
import { FOLLOW_UP_PREFIX } from '@shared/ipc/schemas/follow-ups'
import * as z from 'zod'
import type {
  AuthorizationDecisionSource,
  AuthorizationLedger,
  AuthorizationLedgerDecision
} from '../authorization-ledger'
import { prepareStepContextProjection, recordStepContextProjection } from '../context-projections'
import { ApprovalRefusalSafetyError, type DurableApprovalStore } from '../durable-approvals'
import type { SessionFollowUps } from '../follow-ups'
import {
  type ProviderUserMessage,
  parseTurnContext,
  type SessionEventLog
} from '../journal/event-log'
import { getSessionReplay } from '../journal/replay'
import type { SessionSteering } from '../journal/steering'
import type { SessionToolJournal } from '../journal/tool-journal'
import { type AgentStep, sanitizeAgentStep } from '../journal/transcript'
import type { RetainedUserIntentStore } from '../retained-intents'
import type {
  PrevalidatedStartReplay,
  RetryTurnInput,
  RunOutcome,
  SessionRuns,
  StartedRun,
  StartTurnInput
} from '../runs'
import type { SessionRow } from './session-crud-repo'
import type { SubagentRunsRepo } from './subagent-runs-repo'

const WaitSettlementDetailsSchema = z.object({ completedSettlementKeys: z.array(z.string()) })

const NON_EXECUTED_ERROR_KINDS = new Set([
  'denied',
  'blocked',
  'validation',
  'not_found',
  'aborted'
])

const CLASSIFIER_REASON_PREFIX = 'classifier:'

const USER_AUTHORIZATION_DECISIONS = new Set<AuthorizationLedgerDecision>([
  'user_approved',
  'user_denied',
  'user_modified'
])

function extractVerbatimUserMessageText(message: ChatMessage): string | null {
  if (message.role !== 'user') return null
  const textParts: string[] = []
  for (const part of message.parts) {
    if (part.type === 'text' && part.text.trim().length > 0) {
      textParts.push(part.text)
    }
  }
  if (textParts.length === 0) return null
  return textParts.join('\n')
}

type AuthorizationAttribution = {
  readonly actor: string
  readonly decisionSource: AuthorizationDecisionSource
  readonly rationale: string | null
}

function resolveAuthorizationAttribution(input: {
  readonly decision: AuthorizationLedgerDecision
  readonly reason: string
}): AuthorizationAttribution {
  if (input.reason.startsWith(CLASSIFIER_REASON_PREFIX)) {
    const rationale = input.reason.slice(CLASSIFIER_REASON_PREFIX.length).trim() || null
    return {
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale
    }
  }
  if (USER_AUTHORIZATION_DECISIONS.has(input.decision)) {
    return {
      actor: 'user',
      decisionSource: 'user',
      rationale: null
    }
  }
  return {
    actor:
      input.decision === 'auto_approved' || input.decision === 'policy_blocked' ? 'policy' : 'user',
    decisionSource: 'policy',
    rationale: null
  }
}

type WitnessExecution = ToolExecution & { readonly index?: number }

function computeExecutionWitnessDigest(runId: string, execution: WitnessExecution): string {
  const outputSha256 = createHash('sha256').update(execution.result.output, 'utf8').digest('hex')
  return createHash('sha256')
    .update(
      canonicalJson({
        runId,
        stepIndex: execution.index ?? null,
        toolCallId: execution.result.toolCallId,
        toolName: execution.result.toolName,
        isError: execution.result.isError,
        errorKind: execution.trace.errorKind ?? null,
        outputSha256,
        startedAt: execution.trace.startedAt,
        finishedAt: execution.trace.finishedAt
      }),
      'utf8'
    )
    .digest('hex')
}

type BeginTurnInput = {
  sessionId: string
  requestId: string
  userMessage: ChatMessage
  profile: ExecutionProfileSnapshot
  retry: boolean
  retryRunId?: string
}

type SessionAuthorizationDecisionInput = SessionAuthorizationAuditRecord & {
  readonly sessionId: string
  readonly runId?: string | null
  readonly approvalMode?: ApprovalMode | null
  readonly grantId?: string | null
}

interface TurnRunHandle extends AgentTurnHandle {
  runId: string
  steering: NonNullable<AgentTurnHandle['steering']>
  recordTrace(this: void, trace: ToolExecutionTrace): void
}

interface TurnHandleCoordinatorDependencies {
  readonly database: SessionDatabase
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly journal: SessionToolJournal
  readonly subagentRuns: SubagentRunsRepo
  readonly followUps: SessionFollowUps
  readonly steering: SessionSteering
  readonly runs: SessionRuns
  readonly authorizationLedger: AuthorizationLedger
  readonly durableApprovals: DurableApprovalStore
  readonly retainedIntents: RetainedUserIntentStore
  readonly findSession: (sessionId: string) => SessionRow
  readonly assertNoCompaction: (sessionId: string) => void
}

type PreviewReplayWatermark = {
  readonly sessionId: string
  readonly activeBranchId: string
  readonly headTxId: number
  readonly totalChanges: number
  readonly prevalidated: PrevalidatedStartReplay
}

/** Owns turn admission, preview, run-scoped `TurnRunHandle` wiring, witness digest, and auth settlement. */
class TurnHandleCoordinator {
  private lastPreviewWatermark: PreviewReplayWatermark | undefined

  constructor(private readonly deps: TurnHandleCoordinatorDependencies) {}

  private totalChanges(): number {
    return (
      prepareCached<[], { changes: number }>(
        this.deps.database.connection,
        'SELECT total_changes() AS changes'
      ).get()?.changes ?? -1
    )
  }

  recordAuthorizationDecision(input: SessionAuthorizationDecisionInput): void {
    this.deps.findSession(input.sessionId)
    const { actor, decisionSource, rationale } = resolveAuthorizationAttribution({
      decision: input.decision,
      reason: input.reason
    })
    this.deps.authorizationLedger.recordDecision({
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      argsSha256: input.argsSha256,
      decision: input.decision,
      reason: input.reason,
      intent: input.intent ?? null,
      sandboxMode: input.sandboxMode ?? null,
      approvalMode: input.approvalMode ?? null,
      grantId: input.grantId ?? null,
      actor,
      ruleScope: input.ruleScope ?? null,
      modifiedArgsSha256: input.modifiedArgsSha256 ?? null,
      feedback: input.feedback ?? null,
      decisionSource,
      rationale
    })
  }

  recordToolTrace(runId: string, trace: ToolExecutionTrace): void {
    this.deps.database.transaction(() => {
      this.deps.eventLog.recordToolTrace(this.deps.runs.get(runId), trace)
    })
  }

  recordAgentStep(runId: string, step: AgentStep): void {
    const stored = sanitizeAgentStep(step)
    this.deps.database.transaction(() => {
      this.deps.eventLog.recordAgentStep(this.deps.runs.get(runId), stored)
    })
  }

  private recordTurnContext(runId: string, messages: ProviderUserMessage[]): void {
    const context = parseTurnContext(messages)
    this.deps.database.transaction(() => {
      this.deps.eventLog.recordTurnContext(this.deps.runs.get(runId), context)
    })
  }

  markRequestStarted(runId: string): void {
    this.deps.database.transaction(() => {
      this.deps.eventLog.markRequestStarted(this.deps.runs.get(runId))
    })
  }

  getReplayMessages(runId: string): ChatProviderMessage[] {
    return this.getRunReplay(runId).messages
  }

  private getRunReplay(runId: string): ReturnType<typeof getSessionReplay> {
    return getSessionReplay(
      this.deps.database,
      this.deps.eventLog,
      this.deps.journal,
      this.deps.runs.get(runId)
    )
  }

  /** Projects a new request without allocating a run, accepting context, or choosing a new pin. */
  previewTurn(sessionId: string, requestId: string, userMessage: ChatMessage): PendingTurnContext {
    const session = this.deps.findSession(sessionId)
    const existing = this.deps.eventLog.findRunByRequestId(sessionId, requestId)
    if (requestId.startsWith(FOLLOW_UP_PREFIX)) {
      if (existing)
        throw new Error(
          'This queued message was already sent. Reopen the conversation to see its reply.'
        )
      this.deps.followUps.checkHead(sessionId, requestId, userMessage)
    }
    if (existing) {
      return {
        cwd: session.cwd,
        projectId: session.project_id,
        replayMessages: this.getReplayMessages(existing.id),
        contextMessages: this.deps.eventLog.getTurnContext(existing.turn_id),
        existing: true,
        profile: this.deps.eventLog.getExecutionProfile(existing.id)
      }
    }

    const totalChangesBefore = this.totalChanges()
    const latestCheckpointId = this.deps.eventLog.checkpoints.latestId(sessionId)
    const replay = getSessionReplay(this.deps.database, this.deps.eventLog, this.deps.journal, {
      sessionId,
      userMessage
    })
    const totalChangesAfter = this.totalChanges()
    if (totalChangesBefore >= 0 && totalChangesBefore === totalChangesAfter) {
      this.lastPreviewWatermark = {
        sessionId,
        activeBranchId: session.active_branch_id,
        headTxId: session.head_tx_id,
        totalChanges: totalChangesAfter,
        prevalidated: {
          latestCheckpointId,
          priorMessages: replay.messages.slice(0, -1),
          checkpointCoverage: replay.checkpointCoverage
        }
      }
    }
    return {
      cwd: session.cwd,
      projectId: session.project_id,
      replayMessages: replay.messages,
      contextMessages: undefined,
      existing: false,
      profile: undefined
    }
  }

  startTurn(input: StartTurnInput): StartedRun {
    return this.admitTurn({ kind: 'start', input }).started
  }

  retryTurn(input: RetryTurnInput): StartedRun {
    return this.admitTurn({ kind: 'retry', input }).started
  }

  finishRun(runId: string, outcome: RunOutcome): void {
    this.deps.runs.finish(runId, outcome)
  }

  private admitTurn(
    request: { kind: 'start'; input: StartTurnInput } | { kind: 'retry'; input: RetryTurnInput }
  ) {
    return this.deps.database.transaction(() => {
      this.deps.assertNoCompaction(request.input.sessionId)
      if (request.kind === 'retry') {
        this.lastPreviewWatermark = undefined
        return this.deps.runs.retry(request.input)
      }
      const session = this.deps.findSession(request.input.sessionId)
      const isIdempotentReplay =
        this.deps.eventLog.findRunByRequestId(request.input.sessionId, request.input.requestId) !==
        undefined
      const wm = this.lastPreviewWatermark
      this.lastPreviewWatermark = undefined
      const prevalidated =
        !isIdempotentReplay &&
        wm !== undefined &&
        wm.sessionId === session.id &&
        wm.activeBranchId === session.active_branch_id &&
        wm.headTxId === session.head_tx_id &&
        wm.totalChanges === this.totalChanges()
          ? wm.prevalidated
          : undefined
      const accepted = this.deps.runs.start(request.input, prevalidated)
      if (!isIdempotentReplay) {
        const verbatimText = extractVerbatimUserMessageText(request.input.userMessage)
        if (verbatimText !== null) {
          this.deps.retainedIntents.record({
            sessionId: request.input.sessionId,
            runId: accepted.started.runId,
            kind: 'user_message',
            content: verbatimText
          })
        }
      }
      return accepted
    })
  }

  /**
   * Accepts one turn attempt — new, retried, or an idempotent resubmission —
   * marks the model request started, and returns the run scoped to this
   * process. Everything the executor needs from the event log rides on the
   * handle.
   */
  beginTurn(input: BeginTurnInput): TurnRunHandle {
    const { started, replay: acceptedReplay } = this.admitTurn(
      input.retry || input.retryRunId ? { kind: 'retry', input } : { kind: 'start', input }
    )
    this.markRequestStarted(started.runId)
    const { cwd, project_id: projectId } = this.deps.findSession(input.sessionId)
    const runId = started.runId
    const replay = acceptedReplay ?? this.getRunReplay(runId)
    let noticePolicyKey: string | undefined
    const stagedNoticeKeys = new Set<string>()
    return {
      runId,
      hasPendingBackgroundNotices: (policyKey) =>
        this.deps.subagentRuns
          .pendingNotices(runId, policyKey)
          .some(({ key }) => !stagedNoticeKeys.has(key)),
      stageBackgroundNotices: (policyKey) => {
        noticePolicyKey = policyKey
        const notices = this.deps.subagentRuns.pendingNotices(runId, policyKey)
        for (const notice of notices) stagedNoticeKeys.add(notice.key)
        return notices
      },
      // A retry has its own run but refers to the same original user message.
      getSourceEventSeq: () =>
        prepareCached<[string], { session_sequence: number }>(
          this.deps.database.connection,
          `SELECT n.session_sequence FROM runs accepted
           JOIN runs first ON first.turn_id = accepted.turn_id AND first.attempt = 1
           JOIN session_nodes n ON n.run_id = first.id AND n.kind = 'user_message_recorded'
           WHERE accepted.id = ?`
        ).get(runId)?.session_sequence,
      profile: started.profile,
      steering: {
        receive: (request) => this.deps.steering.receive(runId, request),
        apply: (ids) => {
          this.deps.database.transaction(() => {
            const run = this.deps.runs.get(runId)
            const pendingById = new Map(
              this.deps.steering
                .list(run.session_id, { runId: run.id })
                .filter((item) => item.status === 'pending')
                .map((item) => [item.id, item])
            )
            this.deps.steering.apply(run, ids)
            for (const id of ids) {
              const applied = pendingById.get(id)
              if (!applied || applied.text.trim().length === 0) continue
              this.deps.retainedIntents.recordSteering({
                sessionId: run.session_id,
                runId: run.id,
                steeringId: applied.id,
                content: applied.text
              })
            }
          })
        }
      },
      shouldGenerateTitle: started.shouldGenerateTitle,
      cwd,
      projectId,
      replayMessages: replay.messages,
      turnContextEnd: replay.turnContextEnd,
      checkpointTaskProgress:
        cwd && replay.checkpointCoverage
          ? this.deps.eventLog.readLatestTaskProgress(input.sessionId, replay.checkpointCoverage)
          : null,
      recordModelStep: (step) => {
        this.deps.database.transaction(() => {
          this.deps.journal.recordModelStep(this.deps.runs.get(runId), step)
          if (noticePolicyKey && stagedNoticeKeys.size) {
            this.deps.subagentRuns.acknowledgeNotices(runId, noticePolicyKey, stagedNoticeKeys)
          }
        })
        stagedNoticeKeys.clear()
      },
      recordToolExecutionStarted: (execution) =>
        this.deps.database.transaction(() =>
          this.deps.journal.recordStarted(this.deps.runs.get(runId), execution)
        ),
      recordNestedToolExecutionSettled: (execution) =>
        this.deps.database.transaction(() =>
          this.settleAuthorizationRecord(input.sessionId, runId, execution)
        ),
      recordToolExecutionSettled: (execution) =>
        this.deps.database.transaction(() => {
          const run = this.deps.runs.get(runId)
          this.deps.journal.recordSettled(run, execution)
          if (
            noticePolicyKey &&
            execution.result.toolName === 'WaitAgents' &&
            !execution.result.isError
          ) {
            const parsed = WaitSettlementDetailsSchema.safeParse(execution.trace.details)
            if (parsed.success) {
              this.deps.subagentRuns.acknowledgeNotices(
                runId,
                noticePolicyKey,
                parsed.data.completedSettlementKeys
              )
            }
          }
          this.deps.eventLog.recordToolTrace(run, execution.trace, execution.index)
          this.settleAuthorizationRecord(run.session_id, run.id, execution)
        }),
      contextMessages: this.deps.eventLog.getTurnContext(started.turnId),
      recordContext: (messages) => this.recordTurnContext(runId, messages),
      recordContextProjection: (stepIndex, projection) => {
        const prepared = prepareStepContextProjection(stepIndex, projection, {
          runId,
          defaultModelId: started.profile.modelId,
          defaultProviderId: started.profile.providerId
        })
        this.deps.database.transaction(() =>
          recordStepContextProjection(
            this.deps.database,
            this.deps.eventLog.blobs,
            this.deps.runs.get(runId),
            stepIndex,
            projection,
            this.deps.ownerId,
            { prepared }
          )
        )
      },
      recordStep: (step) => this.recordAgentStep(runId, step),
      recordTrace: (trace) => this.recordToolTrace(runId, trace),
      complete: (assistant) => this.finishRun(runId, { status: 'completed', assistant }),
      fail: (failure, assistant) => this.finishRun(runId, { status: 'failed', failure, assistant }),
      cancel: (assistant) =>
        this.finishRun(
          runId,
          assistant ? { status: 'cancelled', assistant } : { status: 'cancelled' }
        )
    }
  }

  private settleAuthorizationRecord(
    sessionId: string,
    runId: string,
    execution: WitnessExecution
  ): void {
    const didExecute =
      !execution.result.isError ||
      execution.trace.errorKind === undefined ||
      !NON_EXECUTED_ERROR_KINDS.has(execution.trace.errorKind)
    const now = this.deps.now()
    const approval = this.deps.durableApprovals.findForSettlement(
      sessionId,
      runId,
      execution.result.toolCallId
    )
    if (approval?.status === 'expired') return
    if (!didExecute) {
      if (approval) {
        this.deps.durableApprovals.cancelApproved(
          approval.approvalId,
          execution.trace.errorKind ?? 'not_executed',
          now
        )
      }
      return
    }
    const witnessDigest = computeExecutionWitnessDigest(runId, execution)
    if (approval) {
      try {
        this.deps.durableApprovals.discharge(approval.approvalId, witnessDigest, now)
      } catch (error) {
        // Expiry rejects both witnesses. Commit the known result and the expired row together.
        if (error instanceof ApprovalRefusalSafetyError && error.status === 'expired') return
        throw error
      }
    }
    this.deps.authorizationLedger.dischargeDecisionForToolCall({
      sessionId,
      runId,
      toolCallId: execution.result.toolCallId,
      witnessDigest,
      dischargedAt: execution.trace.finishedAt
    })
  }
}

export type {
  BeginTurnInput,
  SessionAuthorizationDecisionInput,
  TurnHandleCoordinatorDependencies,
  TurnRunHandle
}
export { computeExecutionWitnessDigest, resolveAuthorizationAttribution, TurnHandleCoordinator }
