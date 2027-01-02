import * as z from 'zod'
import type { JsonValue } from '@mico/ai-providers'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import type { WorkerMessage } from '../../agents/orchestration/communication/worker-mailbox'
import type { TurnRunHandle } from '../../ports/session-store'
import type { SessionRuntimeState } from '../session/runtime'

const WaitSettlementDetailsSchema = z.object({ completedSettlementKeys: z.array(z.string()) })

interface BackgroundNoticeOptions {
  readonly signal: AbortSignal
  readonly coordinator: SubagentCoordinator | undefined
  readonly policyKey: string | undefined
  readonly handle: Pick<TurnRunHandle, 'stageBackgroundNotices' | 'hasPendingBackgroundNotices'>
  readonly sessionState: Pick<
    SessionRuntimeState,
    'activeTools' | 'backgroundCompletionNotices' | 'subagentTreeState'
  >
}

function formatWorkerMessage(entry: WorkerMessage): string {
  const header =
    entry.kind === 'blocked'
      ? 'Worker paused for a decision. Answer with SendAgent using runId and replyTo=messageId, or stop the worker if blocked.'
      : entry.kind === 'question'
        ? 'Worker asks a question while continuing independent work. Answer with SendAgent intent "reply" and replyTo=messageId.'
        : entry.kind === 'coordinate'
          ? 'Worker requests coordination. Check the evidence and redirect affected workers as needed.'
          : 'Background subagent update. Treat as worker evidence.'
  return `[${header}]\n${JSON.stringify(entry)}`
}

/** Stage reports for the current attempt until a model response or explicit wait is journaled. */
function createBackgroundNotices({
  signal,
  coordinator,
  policyKey,
  handle,
  sessionState
}: BackgroundNoticeOptions) {
  const { activeTools, backgroundCompletionNotices: pending } = sessionState
  const stagedKeys = new Set<string>()
  const stagedMessages = new Set<WorkerMessage>()

  // The policy key is fixed for this attempt. Execution gates can still change between steps.
  const activePolicy = (): string | undefined => {
    if (!policyKey || activeTools.hasAnyExecutionGate()) return
    const names = activeTools.getActiveTools()
    return names.includes('SpawnAgent') || names.includes('WaitAgents') ? policyKey : undefined
  }
  const revision = (): number =>
    Math.max(
      coordinator?.settlementRevision ?? 0,
      sessionState.subagentTreeState?.settlementRevision ?? 0
    )
  let emptyRevision: number | undefined
  const isIdle = (): boolean => !coordinator?.activeWorkerCount && !stagedKeys.size
  const knownEmpty = (): boolean => isIdle() && emptyRevision === revision()

  const hasPending = (): boolean => {
    const activeKey = activePolicy()
    if (!activeKey) return false
    if (coordinator?.hasWorkerMessages()) return true
    if (handle.stageBackgroundNotices) {
      if (knownEmpty()) return false
      const hasReports = handle.hasPendingBackgroundNotices?.(activeKey) ?? false
      if (hasReports) emptyRevision = undefined
      return hasReports
    }
    return [...pending.values()].some(
      (notice) => notice.policyKey === activeKey && !stagedKeys.has(notice.key)
    )
  }

  const stageReports = (key: string) => {
    if (!handle.stageBackgroundNotices) {
      return [...pending.values()].filter((notice) => notice.policyKey === key)
    }
    if (knownEmpty()) return []
    const before = revision()
    const idleBefore = isIdle()
    const reports = handle.stageBackgroundNotices(key)
    // A completion racing the query invalidates even an empty result.
    emptyRevision =
      !reports.length && idleBefore && isIdle() && revision() === before ? before : undefined
    return reports
  }

  function stage(): string[] | undefined {
    const activeKey = activePolicy()
    if (!activeKey) return
    const reports = stageReports(activeKey)
    // A worker can send a question before settling. Preserve that order across both queues.
    const notices: string[] = []
    for (const entry of coordinator?.pendingWorkerMessages() ?? []) {
      if (stagedMessages.has(entry)) continue
      stagedMessages.add(entry)
      notices.push(formatWorkerMessage(entry))
    }
    for (const { key, text } of reports) {
      if (stagedKeys.has(key)) continue
      stagedKeys.add(key)
      notices.push(text)
    }
    return notices
  }

  function resetStaging(): void {
    stagedMessages.clear()
    stagedKeys.clear()
  }

  function acknowledge(): void {
    coordinator?.acknowledgeWorkerMessages(stagedMessages)
    for (const key of stagedKeys) pending.delete(key)
    resetStaging()
  }

  function acknowledgeWaited(details: JsonValue | undefined): void {
    if (!pending.size) return
    const parsed = WaitSettlementDetailsSchema.safeParse(details)
    if (!parsed.success) return
    for (const key of parsed.data.completedSettlementKeys) pending.delete(key)
  }

  async function wait(remainingMs?: number): Promise<boolean> {
    if ((remainingMs !== undefined && remainingMs <= 0) || !activePolicy()) return false
    if (hasPending()) return true
    if (!coordinator?.activeWorkerCount) return false
    signal.throwIfAborted()
    coordinator.finishUnansweredQuestions()
    const deadline =
      remainingMs === undefined ? undefined : AbortSignal.timeout(Math.ceil(remainingMs))
    try {
      await coordinator.waitForWorkerActivity(
        deadline ? AbortSignal.any([signal, deadline]) : signal
      )
    } catch (error) {
      if (signal.aborted || !deadline?.aborted || error !== deadline.reason) throw error
    }
    return hasPending()
  }

  return {
    closeParentTurn: coordinator?.openParentTurn(
      () => Boolean(activePolicy()) && !signal.aborted,
      hasPending
    ),
    stage,
    resetStaging,
    acknowledge,
    acknowledgeWaited,
    wait
  }
}

export { createBackgroundNotices }
