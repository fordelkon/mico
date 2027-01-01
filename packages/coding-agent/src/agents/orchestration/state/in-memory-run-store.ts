import type {
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeStateUpdate
} from '../../../ports/subagent-run-store'
import {
  attenuateApprovalMode,
  attenuateSandboxMode,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import { isActiveSubagentState } from '../types'

/**
 * In-memory implementation of `SubagentRunStorePort` for headless `AgentSession`
 * execution and deterministic testing. Deep-clones stored records and histories
 * so callers never mutate persisted snapshots accidentally.
 */
class InMemorySubagentRunStore implements SubagentRunStorePort {
  readonly #runs = new Map<string, SubagentRunRecord>()
  readonly #eventsByRun = new Map<string, SubagentEventRecord[]>()
  readonly #eventIds = new Set<string>()
  readonly #steeringByRun = new Map<string, SubagentSteeringEntry[]>()
  readonly #steeringIds = new Set<string>()
  readonly #historyByRun = new Map<string, SubagentWorkerHistorySnapshot>()

  createRun(run: SubagentRunRecord, initialHistory?: SubagentWorkerHistorySnapshot): void {
    this.#runs.set(run.runId, structuredClone(run))
    if (!this.#eventsByRun.has(run.runId)) {
      this.#eventsByRun.set(run.runId, [])
    }
    if (initialHistory !== undefined) {
      this.#historyByRun.set(run.runId, structuredClone(initialHistory))
    }
  }

  updateRunProgress(runId: string, update: SubagentRunProgressUpdate): SubagentRunRecord | null {
    const existing = this.#runs.get(runId)
    if (!existing) return null

    const next: SubagentRunRecord = {
      ...structuredClone(existing),
      approvalMode: attenuateApprovalMode(existing.approvalMode, update.approvalMode),
      sandboxMode: attenuateSandboxMode(existing.sandboxMode, update.sandboxMode),
      updatedAt: update.updatedAt
    }
    if (update.assignmentId !== undefined) next.assignmentId = update.assignmentId
    if (update.state !== undefined) next.state = update.state
    if (update.state === 'queued') {
      this.#steeringByRun.delete(runId)
      delete next.summary
      delete next.error
      delete next.artifactHandle
      delete next.structuredOutput
      delete next.startedAt
      delete next.finishedAt
    }
    if (update.effectiveContextMode !== undefined) {
      next.effectiveContextMode = update.effectiveContextMode
    }
    if (update.forkFallbackReason !== undefined) {
      next.forkFallbackReason = update.forkFallbackReason
    }
    if (update.budget !== undefined) next.budget = structuredClone(update.budget)
    if (update.usage !== undefined) next.usage = structuredClone(update.usage)
    if (update.worktree !== undefined) next.worktree = structuredClone(update.worktree)
    if (update.pendingApprovalId === null) {
      delete next.pendingApprovalId
    } else if (update.pendingApprovalId !== undefined) {
      next.pendingApprovalId = update.pendingApprovalId
    }
    if (update.summary !== undefined) next.summary = update.summary
    if (update.startedAt !== undefined) next.startedAt = update.startedAt

    this.#runs.set(runId, next)
    if (update.history !== undefined) {
      this.#historyByRun.set(runId, structuredClone(update.history))
    }
    return structuredClone(next)
  }

  settleRun(runId: string, settlement: SubagentRunSettlement): SubagentRunRecord | null {
    const existing = this.#runs.get(runId)
    if (!existing) return null

    const next: SubagentRunRecord = {
      ...structuredClone(existing),
      state: settlement.state,
      budget: structuredClone(settlement.budget),
      usage: structuredClone(settlement.usage),
      finishedAt: settlement.finishedAt,
      updatedAt: settlement.updatedAt
    }
    delete next.pendingApprovalId
    if (settlement.effectiveContextMode !== undefined) {
      next.effectiveContextMode = settlement.effectiveContextMode
    }
    if (settlement.forkFallbackReason !== undefined) {
      next.forkFallbackReason = settlement.forkFallbackReason
    }
    if (settlement.worktree !== undefined) next.worktree = structuredClone(settlement.worktree)
    if (settlement.summary !== undefined) next.summary = settlement.summary
    if (settlement.artifactHandle !== undefined) {
      next.artifactHandle = settlement.artifactHandle
    } else {
      delete next.artifactHandle
    }
    if (settlement.structuredOutput !== undefined) {
      next.structuredOutput = structuredClone(settlement.structuredOutput)
    } else {
      delete next.structuredOutput
    }
    if (settlement.error !== undefined) {
      next.error = settlement.error
    } else {
      delete next.error
    }

    this.#runs.set(runId, next)
    this.#historyByRun.set(runId, structuredClone(settlement.history))
    this.#steeringByRun.delete(runId)
    return structuredClone(next)
  }

  updateWorktreeState(
    runId: string,
    update: SubagentWorktreeStateUpdate
  ): SubagentRunRecord | null {
    const existing = this.#runs.get(runId)
    if (!existing) return null

    const next: SubagentRunRecord = {
      ...structuredClone(existing),
      worktree: structuredClone(update.worktree),
      updatedAt: update.updatedAt
    }
    if (update.state !== undefined) next.state = update.state
    if (update.summary !== undefined) next.summary = update.summary
    if (update.error === null) delete next.error
    else if (update.error !== undefined) next.error = update.error
    if (update.finishedAt !== undefined) next.finishedAt = update.finishedAt

    this.#runs.set(runId, next)
    return structuredClone(next)
  }

  appendEvent(event: SubagentEventRecord): void {
    if (this.#eventIds.has(event.id)) return
    const list = this.#eventsByRun.get(event.runId)
    const cloned = structuredClone(event)
    this.#eventIds.add(event.id)
    if (list) {
      list.push(cloned)
    } else {
      this.#eventsByRun.set(event.runId, [cloned])
    }
  }

  enqueueSteering(entry: SubagentSteeringEntry): void {
    if (this.#steeringIds.has(entry.id)) return
    const run = this.#runs.get(entry.runId)
    if (!run) throw new Error(`Unknown subagent run "${entry.runId}".`)
    if (!isActiveSubagentState(run.state)) {
      throw new Error(`Subagent run "${entry.runId}" is no longer active.`)
    }
    const queue = this.#steeringByRun.get(entry.runId)
    const cloned = structuredClone(entry)
    this.#steeringIds.add(entry.id)
    if (queue) {
      queue.push(cloned)
    } else {
      this.#steeringByRun.set(entry.runId, [cloned])
    }
  }

  consumePendingSteering(runId: string, ids?: readonly string[]): readonly SubagentSteeringEntry[] {
    const queue = this.#steeringByRun.get(runId)
    if (!queue?.length || ids?.length === 0) return []
    if (ids === undefined) {
      this.#steeringByRun.delete(runId)
      return queue
    }
    const selected = new Set(ids)
    const applied: SubagentSteeringEntry[] = []
    const pending: SubagentSteeringEntry[] = []
    for (const entry of queue) {
      if (selected.has(entry.id)) applied.push(entry)
      else pending.push(entry)
    }
    if (pending.length) this.#steeringByRun.set(runId, pending)
    else this.#steeringByRun.delete(runId)
    return applied
  }

  getRun(runId: string): SubagentRunRecord | null {
    const existing = this.#runs.get(runId)
    return existing ? structuredClone(existing) : null
  }

  listRuns(filter: ListSubagentRunsFilter = {}): readonly SubagentRunRecord[] {
    const stateSet = filter.states ? new Set(filter.states) : undefined
    const matched: SubagentRunRecord[] = []
    for (const run of this.#runs.values()) {
      if (filter.sessionId !== undefined && run.sessionId !== filter.sessionId) continue
      if (filter.parentRunId !== undefined && run.parentRunId !== filter.parentRunId) continue
      if (stateSet !== undefined && !stateSet.has(run.state)) continue
      matched.push(structuredClone(run))
    }
    matched.sort((left, right) => left.createdAt - right.createdAt)
    return matched
  }

  listEvents(
    runId: string,
    options: ListSubagentEventsOptions = {}
  ): readonly SubagentEventRecord[] {
    const list = this.#eventsByRun.get(runId)
    if (!list || list.length === 0) return []
    const filtered =
      options.afterTimestamp !== undefined
        ? list.filter((event) => event.timestamp > options.afterTimestamp!)
        : list
    const bounded =
      options.limit !== undefined && options.limit >= 0
        ? filtered.slice(0, Math.floor(options.limit))
        : filtered
    return bounded.map((event) => structuredClone(event))
  }

  loadWorkerHistory(runId: string): SubagentWorkerHistorySnapshot | null {
    const snapshot = this.#historyByRun.get(runId)
    return snapshot ? structuredClone(snapshot) : null
  }

  recoverInterrupted(sessionId?: string, now = Date.now()): readonly SubagentRunRecord[] {
    const recovered: SubagentRunRecord[] = []
    for (const [runId, run] of this.#runs.entries()) {
      if (sessionId !== undefined && run.sessionId !== sessionId) continue
      if (!isActiveSubagentState(run.state)) continue
      const next: SubagentRunRecord = {
        ...structuredClone(run),
        state: 'aborted',
        error: 'Interrupted during previous session lifecycle and recovered on startup.',
        finishedAt: now,
        updatedAt: now
      }
      delete next.pendingApprovalId
      this.#steeringByRun.delete(runId)
      this.#runs.set(runId, next)
      recovered.push(structuredClone(next))
    }
    return recovered
  }
}

export { InMemorySubagentRunStore }
