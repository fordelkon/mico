import {
  type CodingAgent,
  discardRetainedWorktree,
  mergeRetainedWorktree,
  redactSecrets,
  type SubagentSendResult,
  type WorktreeDiffResult
} from '@mico/coding-agent'
import {
  IpcError,
  isActiveSubagentState,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentStreamEvent,
  sliceUtf16Safe
} from '@mico/protocol'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type {
  AgentsAbortRequest,
  AgentsDiscardWorktreeRequest,
  AgentsDiscardWorktreeResponse,
  AgentsGetRunDetailRequest,
  AgentsGetRunDetailResponse,
  AgentsListRunsRequest,
  AgentsListRunsResponse,
  AgentsMergeWorktreeRequest,
  AgentsMergeWorktreeResponse,
  AgentsResumeRequest,
  AgentsSteerRequest,
  AgentsSteerResponse,
  AgentsStopResponse,
  AgentsWorktreeDiffRequest,
  AgentsWorktreeDiffResponse,
  AgentsWrapUpRequest
} from '@shared/ipc/schemas/agents'
import type { SqliteSessionStore } from '../store/sqlite-session-store'
import { subagentTranscript } from '../subagents/transcript'
import type { WorktreeManager } from '../subagents/worktree-manager'
import { buildDeniedReadPaths, buildWorkerSandboxPolicy } from './agent-policy'

const MAX_SUBAGENT_DETAIL_CACHE = 64

type CachedSubagentRunDetail = {
  readonly sessionId: string
  readonly versionKey: string
  readonly events: SubagentEventRecord[]
  readonly transcript: AgentsGetRunDetailResponse['transcript']
  readonly hasHistory: boolean
}

interface SubagentControllerDeps {
  readonly runtime: Pick<
    SqliteSessionStore,
    'getSessionMeta' | 'getTaskGraphStore' | 'subagentRuns'
  >
  readonly agent: CodingAgent
  readonly worktrees: WorktreeManager
  readonly getAgentSettings: () => AgentSettings
  readonly agentSettingsFn?: () => AgentSettings
  readonly userDataDir?: string
  readonly isReadonlySession: (sessionId: string) => boolean
  readonly createId: () => string
  readonly now: () => number
}

/**
 * Owns desktop subagent IPC control operations, detail view caching, worktree
 * inspection/merge/discard fallbacks, and task-graph synchronization.
 */
class SubagentController {
  private readonly subagentEventListeners = new Set<
    (sessionId: string, event: SubagentStreamEvent) => void
  >()
  private readonly subagentDetailCache = new Map<string, CachedSubagentRunDetail>()
  private unsubscribeAgentSubagentEvents?: () => void

  constructor(private readonly deps: SubagentControllerDeps) {
    this.unsubscribeAgentSubagentEvents = deps.agent.subscribeSubagentEvents((sessionId, event) => {
      this.emitSubagentEvent(sessionId, event)
    })
  }

  subscribeSubagentEvents(
    listener: (sessionId: string, event: SubagentStreamEvent) => void
  ): () => void {
    this.subagentEventListeners.add(listener)
    return () => {
      this.subagentEventListeners.delete(listener)
    }
  }

  async listSubagentRuns(input: AgentsListRunsRequest): Promise<AgentsListRunsResponse> {
    const runs = await this.deps.agent.listSubagentRuns(input.sessionId, {
      parentRunId: input.parentRunId,
      states: input.states
    })
    return [...runs]
  }

  async getSubagentRunDetail(
    input: AgentsGetRunDetailRequest
  ): Promise<AgentsGetRunDetailResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    const version = this.deps.runtime.subagentRuns.getDetailVersion(run.runId)
    const versionKey = version
      ? `${version.updatedTx}:${version.lastEventSeq}:${version.historyBlobDigest ?? ''}:${input.eventLimit ?? ''}:${input.afterTimestamp ?? ''}`
      : undefined
    const cached = versionKey ? this.subagentDetailCache.get(run.runId) : undefined
    if (cached && versionKey && cached.versionKey === versionKey) {
      return {
        run,
        events: cached.events,
        transcript: cached.transcript,
        hasHistory: cached.hasHistory,
        resumeUnavailableReason: cached.hasHistory
          ? this.agentMessageUnavailableReason(run)
          : undefined
      }
    }

    const rawEvents = this.deps.runtime.subagentRuns.listEvents(run.runId, {
      limit: input.eventLimit,
      afterTimestamp: input.afterTimestamp
    })
    const history = this.deps.runtime.subagentRuns.loadWorkerHistory(run.runId)
    const redactedEvents = rawEvents.map((event) =>
      event.kind === 'message_sent' && event.message
        ? { ...event, message: sliceUtf16Safe(redactSecrets(event.message).text, 4_096) }
        : event
    )
    const transcript = history
      ? subagentTranscript(
          history.messages,
          rawEvents.flatMap((event) =>
            event.kind === 'message_sent' && event.message ? [event.message] : []
          )
        )
      : []
    const hasHistory = history !== null

    if (versionKey) {
      this.subagentDetailCache.delete(run.runId)
      if (this.subagentDetailCache.size >= MAX_SUBAGENT_DETAIL_CACHE) {
        const oldestKey = this.subagentDetailCache.keys().next().value
        if (oldestKey !== undefined) this.subagentDetailCache.delete(oldestKey)
      }
      this.subagentDetailCache.set(run.runId, {
        sessionId: input.sessionId,
        versionKey,
        events: redactedEvents,
        transcript,
        hasHistory
      })
    }

    return {
      run,
      events: redactedEvents,
      transcript,
      hasHistory,
      resumeUnavailableReason: hasHistory ? this.agentMessageUnavailableReason(run) : undefined
    }
  }

  async steerSubagent(input: AgentsSteerRequest): Promise<AgentsSteerResponse> {
    const run = this.requireAgentMessageTarget(input, 'steer')
    const outcome = await this.deps.agent.controlSubagent({
      action: 'steer',
      sessionId: input.sessionId,
      runId: input.runId,
      assignmentId: run.assignmentId,
      replyTo: input.replyTo,
      message: input.message,
      wait: input.wait,
      timeoutMs: input.timeoutMs
    })
    if (outcome.action !== 'steer') {
      throw new IpcError('INTERNAL', 'Unexpected subagent steer response.')
    }
    return this.toSteerResponse(outcome.result)
  }

  async wrapUpSubagent(input: AgentsWrapUpRequest): Promise<AgentsStopResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.deps.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.deps.agent.controlSubagent({
        action: 'wrap_up',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      if (outcome.action !== 'wrap_up') {
        throw new IpcError('INTERNAL', 'Unexpected subagent wrap-up response.')
      }
      return outcome.result
    }
    const response: AgentsStopResponse = {
      runId: run.runId,
      mode: 'wrap_up',
      state: run.state
    }
    if (run.summary !== undefined) response.summary = run.summary
    return response
  }

  async abortSubagent(input: AgentsAbortRequest): Promise<AgentsStopResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.deps.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.deps.agent.controlSubagent({
        action: 'abort',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason,
        discardWorktree: input.discardWorktree
      })
      if (outcome.action !== 'abort') {
        throw new IpcError('INTERNAL', 'Unexpected subagent abort response.')
      }
      return outcome.result
    }
    if (input.discardWorktree === true) {
      const discarded = await this.discardSubagentWorktree({
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      const response: AgentsStopResponse = {
        runId: run.runId,
        mode: 'abort',
        state: discarded.run.state,
        worktreeDiscarded: discarded.discarded
      }
      if (discarded.run.summary !== undefined) response.summary = discarded.run.summary
      return response
    }
    const response: AgentsStopResponse = {
      runId: run.runId,
      mode: 'abort',
      state: run.state
    }
    if (run.summary !== undefined) response.summary = run.summary
    return response
  }

  async resumeSubagent(input: AgentsResumeRequest): Promise<AgentsSteerResponse> {
    const run = this.requireAgentMessageTarget(input, 'resume')
    const outcome = await this.deps.agent.controlSubagent({
      action: 'resume',
      sessionId: input.sessionId,
      runId: input.runId,
      assignmentId: run.assignmentId,
      message: input.message,
      wait: input.wait,
      timeoutMs: input.timeoutMs
    })
    if (outcome.action !== 'resume') {
      throw new IpcError('INTERNAL', 'Unexpected subagent resume response.')
    }
    return this.toSteerResponse(outcome.result)
  }

  async inspectSubagentWorktreeDiff(
    input: AgentsWorktreeDiffRequest
  ): Promise<AgentsWorktreeDiffResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    let diff: WorktreeDiffResult
    if (this.deps.agent.getSubagentCoordinator(input.sessionId)) {
      const raw = await this.deps.agent.inspectSubagentWorktreeDiff(input.sessionId, run.runId, {
        filePath: input.filePath,
        maxDiffBytes: input.maxDiffBytes
      })
      diff = { ...raw, diffText: redactSecrets(raw.diffText).text }
    } else {
      const sessionMeta = this.deps.runtime.getSessionMeta(input.sessionId)
      if (!sessionMeta?.cwd) {
        throw new IpcError(
          'NOT_FOUND',
          `No workspace directory found for session "${input.sessionId}".`
        )
      }
      diff = await this.deps.worktrees.diff(
        sessionMeta.cwd,
        run.runId,
        input.filePath,
        input.maxDiffBytes
      )
    }
    return {
      runId: run.runId,
      files: diff.files.map((file) => ({
        path: file.path,
        status: file.status,
        insertions: file.insertions,
        deletions: file.deletions,
        binary: file.binary
      })),
      diffStat: {
        filesChanged: diff.diffStat.filesChanged,
        insertions: diff.diffStat.insertions,
        deletions: diff.diffStat.deletions,
        paths: [...diff.diffStat.paths]
      },
      diffText: diff.diffText
    }
  }

  async mergeSubagentWorktree(
    input: AgentsMergeWorktreeRequest
  ): Promise<AgentsMergeWorktreeResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.deps.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.deps.agent.controlSubagent({
        action: 'merge_worktree',
        sessionId: input.sessionId,
        runId: input.runId,
        verifyCommand: input.verifyCommand
      })
      if (outcome.action !== 'merge_worktree') {
        throw new IpcError('INTERNAL', 'Unexpected subagent merge response.')
      }
      const { result } = outcome
      const response: AgentsMergeWorktreeResponse = {
        runId: result.runId,
        committed: result.committed,
        rolledBack: result.rolledBack,
        stage: result.stage,
        appliedFiles: [...result.appliedFiles],
        run: result.run
      }
      if (result.reason !== undefined) response.reason = redactSecrets(result.reason).text
      if (result.conflicts !== undefined) response.conflicts = [...result.conflicts]
      return response
    }

    const sessionMeta = this.deps.runtime.getSessionMeta(input.sessionId)
    if (!sessionMeta?.cwd) {
      throw new IpcError(
        'NOT_FOUND',
        `No workspace directory found for session "${input.sessionId}".`
      )
    }
    const settings = this.deps.getAgentSettings()
    const { patchTransaction } = buildWorkerSandboxPolicy(
      settings,
      buildDeniedReadPaths(this.deps.userDataDir, settings.sandbox.deniedReadPaths),
      this.deps.agentSettingsFn,
      sessionMeta.projectId
    )
    const result = await mergeRetainedWorktree({
      run,
      request: input,
      store: this.deps.runtime.subagentRuns,
      pool: this.deps.worktrees.forWorkspace(sessionMeta.cwd).worktreePool,
      now: this.deps.now,
      patchTransaction,
      redact: (reason) => redactSecrets(reason).text
    })
    await this.syncTaskNodeFromWorktreeDecision(input.sessionId, result.run)
    this.recordAndEmitWorktreeEvent(result.run, {
      state: result.run.state,
      message:
        result.reason ??
        `Manually merged ${result.appliedFiles.length} file(s) into main workspace.`,
      timestamp: result.run.updatedAt
    })
    return {
      ...result,
      appliedFiles: [...result.appliedFiles],
      conflicts: result.conflicts ? [...result.conflicts] : undefined
    }
  }

  async discardSubagentWorktree(
    input: AgentsDiscardWorktreeRequest
  ): Promise<AgentsDiscardWorktreeResponse> {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.deps.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.deps.agent.controlSubagent({
        action: 'discard_worktree',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      if (outcome.action !== 'discard_worktree') {
        throw new IpcError('INTERNAL', 'Unexpected subagent discard response.')
      }
      return outcome.result
    }

    const sessionMeta = this.deps.runtime.getSessionMeta(input.sessionId)
    if (!sessionMeta?.cwd)
      throw new IpcError('NOT_FOUND', 'No workspace is available for this worktree.')
    const result = await discardRetainedWorktree(
      {
        run,
        store: this.deps.runtime.subagentRuns,
        pool: this.deps.worktrees.forWorkspace(sessionMeta.cwd).worktreePool,
        now: this.deps.now
      },
      input.reason
    )
    await this.syncTaskNodeFromWorktreeDecision(input.sessionId, result.run)
    this.recordAndEmitWorktreeEvent(result.run, {
      state: result.run.state,
      message: result.run.summary ?? 'Worktree discarded.',
      timestamp: result.run.updatedAt
    })
    return result
  }

  clearSession(sessionId: string): void {
    for (const [cacheKey, detail] of this.subagentDetailCache.entries()) {
      if (detail.sessionId === sessionId) {
        this.subagentDetailCache.delete(cacheKey)
      }
    }
  }

  dispose(): void {
    this.unsubscribeAgentSubagentEvents?.()
    this.unsubscribeAgentSubagentEvents = undefined
    this.subagentEventListeners.clear()
    this.subagentDetailCache.clear()
  }

  private emitSubagentEvent(sessionId: string, event: SubagentStreamEvent): void {
    for (const listener of Array.from(this.subagentEventListeners)) {
      try {
        listener(sessionId, event)
      } catch {
        // Listener failures must not disrupt subagent execution or sibling subscribers.
      }
    }
  }

  private requireOwnedSubagentRun(sessionId: string, runId: string): SubagentRunRecord {
    const run = this.deps.runtime.subagentRuns.getRun(runId)
    if (!run || run.sessionId !== sessionId) {
      throw new IpcError('NOT_FOUND', `Unknown subagent run "${runId}" for session "${sessionId}".`)
    }
    return run
  }

  private requireAgentMessageTarget(
    input: AgentsSteerRequest | AgentsResumeRequest,
    action: 'steer' | 'resume'
  ): SubagentRunRecord {
    const run = this.requireOwnedSubagentRun(input.sessionId, input.runId)
    const reason = this.agentMessageUnavailableReason(run)
    if (reason) throw new IpcError('UNAVAILABLE', reason)
    if (input.assignmentId !== undefined && input.assignmentId !== run.assignmentId) {
      throw new IpcError('CONFLICT', 'This assignment has changed. Check the latest agent report.')
    }
    if (isActiveSubagentState(run.state) !== (action === 'steer') || run.state === 'wrapping_up') {
      throw new IpcError('CONFLICT', 'The agent state changed. Check its status and try again.')
    }
    return run
  }

  private agentMessageUnavailableReason(run: SubagentRunRecord): string | undefined {
    const { sessionId, worktree } = run
    if (this.deps.isReadonlySession(sessionId)) {
      return 'Agent messages are unavailable during a scheduled read-only task.'
    }
    if (
      !isActiveSubagentState(run.state) &&
      run.isolationMode === 'worktree' &&
      (worktree?.state === 'ready_for_merge' || worktree?.state === 'conflict')
    ) {
      const cwd = this.deps.runtime.getSessionMeta(sessionId)?.cwd
      const lease = cwd && this.deps.worktrees.forWorkspace(cwd).worktreePool.get(run.runId)
      if (!lease || lease.worktreePath !== worktree.worktreePath) {
        return 'The original worktree for this draft is unavailable. Start a new agent to check the current files.'
      }
    }
    const settings = this.deps.getAgentSettings()
    if (!settings.research.enabled || settings.toolAccess !== 'default') {
      return 'Enable delegation and set available tools to Default to message this agent.'
    }
    if (!this.deps.agent.getSubagentCoordinator(sessionId)) {
      return 'Send a message in the main chat to reconnect agents.'
    }
    return undefined
  }

  private toSteerResponse(result: SubagentSendResult): AgentsSteerResponse {
    const run = this.deps.runtime.subagentRuns.getRun(result.runId)
    const response: AgentsSteerResponse = {
      runId: result.runId,
      role: result.role,
      delivery: result.delivery,
      state: result.state
    }
    if (result.summary !== undefined) response.summary = result.summary
    if (result.error !== undefined) response.error = result.error
    if (run) response.run = run
    return response
  }

  private async syncTaskNodeFromWorktreeDecision(
    sessionId: string,
    run: SubagentRunRecord
  ): Promise<void> {
    if (!run.taskNodeId) return
    const store = this.deps.runtime.getTaskGraphStore(sessionId)
    try {
      for (let attempt = 0; attempt <= 3; attempt += 1) {
        const snapshot = await store.read()
        const node = snapshot.nodes.find((entry) => entry.nodeId === run.taskNodeId)
        if (!node) return
        const upsert =
          run.state === 'merged'
            ? {
                nodeId: node.nodeId,
                title: node.title,
                status: 'verified' as const,
                assignedRunId: run.runId,
                evidenceReceiptId: `subagent:${run.runId}`
              }
            : run.state === 'needs_decision' ||
                (run.state === 'waiting_merge' && run.worktree?.state === 'conflict')
              ? {
                  nodeId: node.nodeId,
                  title: node.title,
                  status: 'blocked' as const,
                  assignedRunId: run.runId,
                  notes:
                    run.state === 'needs_decision'
                      ? 'The agent needs a decision before work can continue.'
                      : 'Worktree merge conflict requires resolution.'
                }
              : run.state === 'discarded'
                ? {
                    nodeId: node.nodeId,
                    title: node.title,
                    status: 'failed' as const,
                    assignedRunId: run.runId,
                    notes: 'Worktree changes were discarded.'
                  }
                : null
        if (!upsert) return
        const applied = await store.update({
          expectedGraphRevision: snapshot.graphRevision,
          upsertNodes: [upsert]
        })
        if (applied.ok || applied.code !== 'revision_conflict') return
      }
    } catch {
      // Best-effort sync so task graph errors never lose worktree decisions.
    }
  }

  private recordAndEmitWorktreeEvent(
    run: SubagentRunRecord,
    details: { state: SubagentRunRecord['state']; message: string; timestamp: number }
  ): void {
    const event: SubagentEventRecord = {
      id: `evt_${this.deps.createId().slice(0, 12)}`,
      runId: run.runId,
      sessionId: run.sessionId,
      role: run.role,
      kind: 'worktree_updated',
      state: details.state,
      message: details.message,
      timestamp: details.timestamp
    }
    try {
      this.deps.runtime.subagentRuns.appendEvent(event)
    } catch {
      // The worktree decision and its audit record have already committed.
      console.warn('Could not save the worktree activity event. The decision is already recorded.')
    }
    this.emitSubagentEvent(run.sessionId, { type: 'run_snapshot', run })
    this.emitSubagentEvent(run.sessionId, { type: 'event', event })
  }
}

export type { SubagentControllerDeps }
export { SubagentController }
