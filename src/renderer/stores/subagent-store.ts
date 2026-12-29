import {
  isActiveSubagentState as isRunActive,
  type JsonValue,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type ToolPermissionData,
  toolLabel
} from '@mico/protocol'
import { getDesktopApi, useIpcEvent } from '@renderer/api'
import { createFrameBatcher } from '@renderer/lib'
import type {
  AgentsAbortRequest,
  AgentsDiscardWorktreeRequest,
  AgentsDiscardWorktreeResponse,
  AgentsGetRunDetailRequest,
  AgentsMergeWorktreeRequest,
  AgentsMergeWorktreeResponse,
  AgentsSteerResponse,
  AgentsStopResponse,
  AgentsWorktreeDiffRequest,
  AgentsWorktreeDiffResponse,
  AgentsWrapUpRequest,
  SubagentDeltaStream,
  SubagentIpcEvent,
  SubagentTranscriptPart
} from '@shared/ipc/schemas/agents'
import * as React from 'react'

const MAX_HYDRATED_DETAILS = 24
const MAX_DETAIL_EVENTS = 500
const MAX_DELTA_STREAM_CHARS = 128 * 1024
const MAX_TOOL_DELTA_STREAM_CHARS = 32 * 1024
const MAX_LIVE_TOOL_OUTPUT_ENTRIES = 16
const MAX_RECENT_TOOLS = 6
const MAX_TAIL_PREVIEW_CHARS = 140
const MAX_LIVE_HEADLINE_CHARS = 120
const TAIL_PREVIEW_FAST_SCAN_WINDOW = 2048

const LIVE_TOOL_VERBS: Readonly<Record<string, string>> = Object.freeze({
  Read: 'Reading',
  ReadSkillResource: 'Reading',
  LoadSkill: 'Loading skill',
  Glob: 'Searching',
  Grep: 'Searching',
  SearchMcpTools: 'Searching',
  Edit: 'Editing',
  Write: 'Writing',
  Bash: 'Running',
  RunCode: 'Running code',
  RunCodeProgram: 'Running code',
  CallMcpTool: 'Calling',
  SpawnAgent: 'Spawning',
  WaitAgents: 'Waiting on',
  SendAgent: 'Messaging',
  StopAgent: 'Stopping'
})

const LIFECYCLE_PROGRESS_PHASES = new Set<string>([
  'verifying_merge',
  'retrying',
  'compacting',
  'preparing_worktree',
  'stagger_wait',
  'writing',
  'thinking'
])

type SubagentToolLiveOutput = {
  readonly preview: string
  readonly stdout: string
  readonly stderr: string
  readonly lastStream?: 'stdout' | 'stderr' | 'preview'
}

type SubagentDetailDeltas = {
  readonly text: string
  readonly reasoning: string
  readonly output: string
  readonly stdout: string
  readonly stderr: string
  readonly preview: string
  readonly byToolCallId: Readonly<Record<string, SubagentToolLiveOutput>>
  readonly lastStep: number
  readonly updatedAt: number
}

type SubagentLivePhase =
  | 'queued'
  | 'stagger_wait'
  | 'preparing_worktree'
  | 'thinking'
  | 'tool'
  | 'writing'
  | 'compacting'
  | 'retrying'
  | 'verifying_merge'
  | 'wrapping_up'
  | 'waiting_approval'
  | 'waiting_parent'
  | 'idle'

type SubagentRecentToolItem = {
  readonly toolCallId: string
  readonly toolName: string
  readonly target?: string
  readonly summary?: string
  readonly errorLine?: string
  readonly state: 'running' | 'completed' | 'failed'
  readonly startedAt: number
  readonly durationMs?: number
}

type SubagentLiveActivity = {
  readonly phase: SubagentLivePhase
  readonly headline: string | null
  readonly tailPreview: string | null
  readonly recentTools: readonly SubagentRecentToolItem[]
  readonly activeToolCount: number
  readonly retryAttempt?: number
  readonly retryMaxAttempts?: number
  readonly retryDelayMs?: number
  readonly updatedAt: number
}

type SubagentDetailEntry = {
  readonly sessionId: string
  readonly runId: string
  readonly run: SubagentRunRecord | null
  readonly events: readonly SubagentEventRecord[]
  readonly transcript?: readonly SubagentTranscriptPart[]
  readonly deltas: SubagentDetailDeltas
  readonly liveActivity: SubagentLiveActivity
  readonly hydratedStepsUsed?: number
  readonly settledDeltasFallback?: string
  readonly thinking?: boolean
  readonly hasHistory: boolean
  readonly resumeUnavailableReason?: string
  readonly loading: boolean
  readonly loaded: boolean
  readonly error: string | null
  readonly worktreeDiff: AgentsWorktreeDiffResponse | null
  readonly worktreeDiffLoading: boolean
  readonly worktreeDiffError: string | null
}

type SubagentDetailMeta = Omit<SubagentDetailEntry, 'deltas' | 'liveActivity'> & {
  readonly hasLiveText?: boolean
  readonly hasLiveReasoning?: boolean
}

type DirtyToolLiveOutputBuffer = {
  preview: string
  stdout: string
  stderr: string
  lastStream: 'stdout' | 'stderr' | 'preview'
}

type DirtySubagentDeltaBuffer = {
  sessionId: string
  text: string
  reasoning: string
  output: string
  stdout: string
  stderr: string
  preview: string
  byToolCallId: Map<string, DirtyToolLiveOutputBuffer>
  lastStep: number
  updatedAt: number
}

type BubbledSubagentApproval = {
  readonly approvalId: string
  readonly sessionId: string
  readonly subagentRunId: string
  readonly workerId: string
  readonly role: string
  readonly permission?: ToolPermissionData
}

type SubagentSessionSummary = {
  readonly totalCount: number
  readonly queuedCount: number
  readonly firstQueuedRunId: string | null
  readonly runningCount: number
  readonly wrappingUpCount: number
  readonly waitingApprovalCount: number
  readonly waitingParentCount: number
  readonly firstWaitingParentRunId: string | null
  readonly needsDecisionCount: number
  readonly firstDecisionRunId: string | null
  readonly failedOrPartialCount: number
  readonly waitingMergeCount: number
  readonly mergeConflictCount: number
  readonly firstConflictRunId: string | null
  readonly firstAttentionRunId: string | null
  readonly firstMergeRunId: string | null
  readonly firstReviewRunId: string | null
}

type SubagentTreeNode = {
  readonly run: SubagentRunRecord
  readonly depth: number
  readonly children: readonly SubagentTreeNode[]
  readonly effectivePriority: number
}

const EMPTY_TOOL_LIVE_OUTPUTS: Readonly<Record<string, SubagentToolLiveOutput>> = Object.freeze({})

const EMPTY_DELTAS: SubagentDetailDeltas = Object.freeze({
  text: '',
  reasoning: '',
  output: '',
  stdout: '',
  stderr: '',
  preview: '',
  byToolCallId: EMPTY_TOOL_LIVE_OUTPUTS,
  lastStep: 0,
  updatedAt: 0
})

const EMPTY_RECENT_TOOLS: readonly SubagentRecentToolItem[] = Object.freeze([])

const EMPTY_SUBAGENT_LIVE_ACTIVITY: SubagentLiveActivity = Object.freeze({
  phase: 'idle',
  headline: null,
  tailPreview: null,
  recentTools: EMPTY_RECENT_TOOLS,
  activeToolCount: 0,
  updatedAt: 0
})

const EMPTY_SUBAGENT_SUMMARY: SubagentSessionSummary = Object.freeze({
  totalCount: 0,
  queuedCount: 0,
  firstQueuedRunId: null,
  runningCount: 0,
  wrappingUpCount: 0,
  waitingApprovalCount: 0,
  waitingParentCount: 0,
  firstWaitingParentRunId: null,
  needsDecisionCount: 0,
  firstDecisionRunId: null,
  failedOrPartialCount: 0,
  waitingMergeCount: 0,
  mergeConflictCount: 0,
  firstConflictRunId: null,
  firstAttentionRunId: null,
  firstMergeRunId: null,
  firstReviewRunId: null
})

const EMPTY_TREE: readonly SubagentTreeNode[] = Object.freeze([])
const EMPTY_RUNS: readonly SubagentRunRecord[] = Object.freeze([])
const EMPTY_RUN_MAP: ReadonlyMap<string, SubagentRunRecord> = new Map()
const EMPTY_EVENTS: readonly SubagentEventRecord[] = Object.freeze([])
const EMPTY_BUBBLED_APPROVALS: readonly BubbledSubagentApproval[] = Object.freeze([])
const EMPTY_SESSION_ID_SET: ReadonlySet<string> = new Set<string>()

const runsBySession = new Map<string, ReadonlyMap<string, SubagentRunRecord>>()
const runIdByToolCallId = new Map<string, string>()
const runIdsByToolCallId = new Map<string, readonly string[]>()
const runsByToolCallCache = new Map<string, readonly SubagentRunRecord[]>()
const detailsByRunId = new Map<string, SubagentDetailEntry>()
const detailMetaByRunId = new Map<string, SubagentDetailMeta>()
const headlineActivityByRunId = new Map<string, SubagentLiveActivity>()
const dirtyDeltasByRunId = new Map<string, DirtySubagentDeltaBuffer>()
const detailEventIdsByRunId = new Map<string, Set<string>>()
const livePermissionsBySession = new Map<string, readonly ToolPermissionData[]>()
const bubbledApprovalsBySession = new Map<string, readonly BubbledSubagentApproval[]>()
const selectedRunIdBySession = new Map<string, string | null>()

const summaryCacheBySession = new Map<string, SubagentSessionSummary>()
const treeCacheBySession = new Map<string, readonly SubagentTreeNode[]>()
const treeNodesBySession = new Map<string, ReadonlyMap<string, SubagentTreeNode>>()
const activeRunsCacheBySession = new Map<string, readonly SubagentRunRecord[]>()
const fallbackLiveActivityByRun = new WeakMap<SubagentRunRecord, SubagentLiveActivity>()
let awaitingApprovalSessionIdsCache: ReadonlySet<string> = EMPTY_SESSION_ID_SET

const inFlightListBySession = new Map<string, Promise<readonly SubagentRunRecord[]>>()
const inFlightDetailByRunId = new Map<string, Promise<SubagentDetailEntry | null>>()
const inFlightWorktreeDiffByRunId = new Map<string, Promise<AgentsWorktreeDiffResponse | null>>()

const sessionSummaryListeners = new Map<string, Set<() => void>>()
const sessionTreeListeners = new Map<string, Set<() => void>>()
const sessionActiveRunsListeners = new Map<string, Set<() => void>>()
const toolCallListeners = new Map<string, Set<() => void>>()
const runListeners = new Map<string, Set<() => void>>()
const detailListeners = new Map<string, Set<() => void>>()
const detailMetaListeners = new Map<string, Set<() => void>>()
const detailDeltaListeners = new Map<string, Set<() => void>>()
const detailEventsListeners = new Map<string, Set<() => void>>()
const detailThinkingListeners = new Map<string, Set<() => void>>()
const detailActivityListeners = new Map<string, Set<() => void>>()
const detailTailPreviewListeners = new Map<string, Set<() => void>>()
const selectedRunListeners = new Map<string, Set<() => void>>()
const bubbledApprovalListeners = new Map<string, Set<() => void>>()
const awaitingApprovalSessionListeners = new Set<() => void>()

const pendingDeltaNotifyRunIds = new Set<string>()
const pendingDetailMetaNotifyRunIds = new Set<string>()
const pendingDeltaStreamNotifyRunIds = new Set<string>()
const pendingActivityNotifyRunIds = new Set<string>()
const pendingTailPreviewNotifyRunIds = new Set<string>()

function drainSubagentDeltaNotifications(): void {
  if (dirtyDeltasByRunId.size > 0) {
    for (const runId of Array.from(dirtyDeltasByRunId.keys())) {
      materializeDirtySubagentDelta(runId)
    }
  }
  if (
    pendingDeltaNotifyRunIds.size === 0 &&
    pendingDetailMetaNotifyRunIds.size === 0 &&
    pendingDeltaStreamNotifyRunIds.size === 0 &&
    pendingActivityNotifyRunIds.size === 0 &&
    pendingTailPreviewNotifyRunIds.size === 0
  ) {
    return
  }
  const detailRunIds = Array.from(pendingDeltaNotifyRunIds)
  const metaRunIds = Array.from(pendingDetailMetaNotifyRunIds)
  const deltaStreamRunIds = Array.from(pendingDeltaStreamNotifyRunIds)
  const activityRunIds = Array.from(pendingActivityNotifyRunIds)
  const tailPreviewRunIds = Array.from(pendingTailPreviewNotifyRunIds)
  pendingDeltaNotifyRunIds.clear()
  pendingDetailMetaNotifyRunIds.clear()
  pendingDeltaStreamNotifyRunIds.clear()
  pendingActivityNotifyRunIds.clear()
  pendingTailPreviewNotifyRunIds.clear()
  for (const runId of detailRunIds) {
    emitKeyed(detailListeners, runId)
  }
  for (const runId of metaRunIds) {
    emitKeyed(detailMetaListeners, runId)
  }
  for (const runId of deltaStreamRunIds) {
    emitKeyed(detailDeltaListeners, runId)
  }
  for (const runId of activityRunIds) {
    emitKeyed(detailActivityListeners, runId)
  }
  for (const runId of tailPreviewRunIds) {
    emitKeyed(detailTailPreviewListeners, runId)
  }
}

const deltaNotifyBatcher = createFrameBatcher(drainSubagentDeltaNotifications)

function flushSubagentDeltaNotifications(): void {
  deltaNotifyBatcher.flush()
}

function toolCallKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\0${toolCallId}`
}

function runKey(sessionId: string, runId: string): string {
  return `${sessionId}\0${runId}`
}

function emitKeyed(map: Map<string, Set<() => void>>, key: string): void {
  const listeners = map.get(key)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function subscribeKeyed(
  map: Map<string, Set<() => void>>,
  key: string | null,
  listener: () => void
): () => void {
  if (!key) return () => undefined
  let listeners = map.get(key)
  if (!listeners) {
    listeners = new Set()
    map.set(key, listeners)
  }
  listeners.add(listener)
  let active = true
  return () => {
    if (!active) return
    active = false
    const current = map.get(key)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        map.delete(key)
      }
    }
  }
}

function isRunWaitingMerge(run: SubagentRunRecord): boolean {
  if (run.state === 'waiting_merge') return true
  if (run.state === 'merged' || run.state === 'discarded' || run.state === 'needs_decision')
    return false
  return run.worktree?.state === 'ready_for_merge' || run.worktree?.state === 'conflict'
}

function getRunTriagePriority(run: SubagentRunRecord): number {
  if (run.state === 'waiting_approval') return 0
  if (run.state === 'waiting_parent' || run.state === 'needs_decision') return 1
  if (isRunActive(run.state)) return 2
  if (isRunWaitingMerge(run)) return 3
  if (run.state === 'partial_budget' || run.state === 'failed' || run.state === 'timeout') return 4
  return 5
}

function getRunAttentionTier(run: SubagentRunRecord): number | null {
  if (run.state === 'waiting_approval') return 0
  if (run.state === 'waiting_parent' || run.state === 'needs_decision') return 1
  if (isRunWaitingMerge(run)) return 2
  if (run.state === 'partial_budget' || run.state === 'failed' || run.state === 'timeout') return 3
  return null
}

function computeSessionSummary(
  runs: ReadonlyMap<string, SubagentRunRecord> | undefined
): SubagentSessionSummary {
  if (!runs || runs.size === 0) return EMPTY_SUBAGENT_SUMMARY
  let queuedCount = 0
  let firstQueuedRun: SubagentRunRecord | null = null
  let runningCount = 0
  let wrappingUpCount = 0
  let waitingApprovalCount = 0
  let waitingParentCount = 0
  let firstWaitingParentRun: SubagentRunRecord | null = null
  let needsDecisionCount = 0
  let firstDecisionRun: SubagentRunRecord | null = null
  let failedOrPartialCount = 0
  let waitingMergeCount = 0
  let mergeConflictCount = 0
  let firstConflictRunId: string | null = null
  let firstMergeRunId: string | null = null
  let firstReviewRunId: string | null = null
  let firstAttentionRun: SubagentRunRecord | null = null
  let firstAttentionTier = Number.POSITIVE_INFINITY

  for (const run of runs.values()) {
    if (run.state === 'queued') {
      queuedCount += 1
      if (
        !firstQueuedRun ||
        run.createdAt < firstQueuedRun.createdAt ||
        (run.createdAt === firstQueuedRun.createdAt && run.runId < firstQueuedRun.runId)
      ) {
        firstQueuedRun = run
      }
    } else if (run.state === 'running') {
      runningCount += 1
    } else if (run.state === 'wrapping_up') {
      wrappingUpCount += 1
    } else if (run.state === 'waiting_approval') {
      waitingApprovalCount += 1
    } else if (run.state === 'waiting_parent') {
      waitingParentCount += 1
      if (!firstWaitingParentRun || compareRecency(run, firstWaitingParentRun) < 0) {
        firstWaitingParentRun = run
      }
    } else if (run.state === 'needs_decision') {
      needsDecisionCount += 1
      if (!firstDecisionRun || compareRecency(run, firstDecisionRun) < 0) firstDecisionRun = run
    } else if (
      run.state === 'partial_budget' ||
      run.state === 'failed' ||
      run.state === 'timeout'
    ) {
      failedOrPartialCount += 1
      firstReviewRunId ??= run.runId
    }
    if (isRunWaitingMerge(run)) {
      if (run.worktree?.state === 'conflict') {
        mergeConflictCount += 1
        firstConflictRunId ??= run.runId
      } else {
        waitingMergeCount += 1
        firstMergeRunId ??= run.runId
      }
    }

    const tier = getRunAttentionTier(run)
    if (tier !== null) {
      if (
        tier < firstAttentionTier ||
        (tier === firstAttentionTier &&
          firstAttentionRun &&
          compareRecency(run, firstAttentionRun) < 0)
      ) {
        firstAttentionTier = tier
        firstAttentionRun = run
      }
    }
  }

  return Object.freeze({
    totalCount: runs.size,
    queuedCount,
    firstQueuedRunId: firstQueuedRun?.runId ?? null,
    runningCount,
    wrappingUpCount,
    waitingApprovalCount,
    waitingParentCount,
    firstWaitingParentRunId: firstWaitingParentRun?.runId ?? null,
    needsDecisionCount,
    firstDecisionRunId: firstDecisionRun?.runId ?? null,
    failedOrPartialCount,
    waitingMergeCount,
    mergeConflictCount,
    firstConflictRunId,
    firstMergeRunId,
    firstReviewRunId,
    firstAttentionRunId: firstAttentionRun ? firstAttentionRun.runId : null
  })
}

function areSummariesEqual(left: SubagentSessionSummary, right: SubagentSessionSummary): boolean {
  return (
    left.totalCount === right.totalCount &&
    left.queuedCount === right.queuedCount &&
    left.firstQueuedRunId === right.firstQueuedRunId &&
    left.runningCount === right.runningCount &&
    left.wrappingUpCount === right.wrappingUpCount &&
    left.waitingApprovalCount === right.waitingApprovalCount &&
    left.waitingParentCount === right.waitingParentCount &&
    left.firstWaitingParentRunId === right.firstWaitingParentRunId &&
    left.needsDecisionCount === right.needsDecisionCount &&
    left.firstDecisionRunId === right.firstDecisionRunId &&
    left.failedOrPartialCount === right.failedOrPartialCount &&
    left.waitingMergeCount === right.waitingMergeCount &&
    left.mergeConflictCount === right.mergeConflictCount &&
    left.firstConflictRunId === right.firstConflictRunId &&
    left.firstMergeRunId === right.firstMergeRunId &&
    left.firstReviewRunId === right.firstReviewRunId &&
    left.firstAttentionRunId === right.firstAttentionRunId
  )
}

function compareRecency(left: SubagentRunRecord, right: SubagentRunRecord): number {
  return right.updatedAt - left.updatedAt || left.runId.localeCompare(right.runId)
}

function compareTreeNodes(left: SubagentTreeNode, right: SubagentTreeNode): number {
  if (left.effectivePriority !== right.effectivePriority) {
    return left.effectivePriority - right.effectivePriority
  }
  return compareRecency(left.run, right.run)
}

function areTreeNodeListsEqual(
  left: readonly SubagentTreeNode[] | undefined,
  right: readonly SubagentTreeNode[]
): boolean {
  if (!left || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function buildSessionTree(
  sessionId: string,
  runs: ReadonlyMap<string, SubagentRunRecord> | undefined
): readonly SubagentTreeNode[] {
  if (!runs || runs.size === 0) return EMPTY_TREE

  const prevNodes = treeNodesBySession.get(sessionId)
  const prevTree = treeCacheBySession.get(sessionId)
  const nextNodes = new Map<string, SubagentTreeNode>()
  const childrenByParentId = new Map<string, SubagentRunRecord[]>()
  const rootRuns: SubagentRunRecord[] = []

  for (const run of runs.values()) {
    const parentId = run.parentRunId
    if (parentId && parentId !== run.runId && runs.has(parentId)) {
      let children = childrenByParentId.get(parentId)
      if (!children) {
        children = []
        childrenByParentId.set(parentId, children)
      }
      children.push(run)
    } else {
      rootRuns.push(run)
    }
  }

  const visited = new Set<string>()

  const buildNode = (run: SubagentRunRecord, depth: number): SubagentTreeNode => {
    visited.add(run.runId)
    const ownPriority = getRunTriagePriority(run)
    const rawChildren = childrenByParentId.get(run.runId)
    const children: SubagentTreeNode[] = []
    let effectivePriority = ownPriority

    if (rawChildren && rawChildren.length > 0) {
      for (const child of rawChildren) {
        if (visited.has(child.runId)) continue
        const childNode = buildNode(child, depth + 1)
        children.push(childNode)
        if (childNode.effectivePriority < effectivePriority) {
          effectivePriority = childNode.effectivePriority
        }
      }
      children.sort(compareTreeNodes)
    }

    const prevNode = prevNodes?.get(run.runId)
    if (
      prevNode &&
      prevNode.run === run &&
      prevNode.depth === depth &&
      prevNode.effectivePriority === effectivePriority &&
      areTreeNodeListsEqual(prevNode.children, children)
    ) {
      nextNodes.set(run.runId, prevNode)
      return prevNode
    }

    const node: SubagentTreeNode = Object.freeze({
      run,
      depth,
      children: children.length === 0 ? EMPTY_TREE : Object.freeze(children),
      effectivePriority
    })
    nextNodes.set(run.runId, node)
    return node
  }

  const roots = rootRuns.map((run) => buildNode(run, 0))
  // Include any cyclic orphan runs defensively so nothing is silently lost.
  for (const run of runs.values()) {
    if (!visited.has(run.runId)) {
      roots.push(buildNode(run, 0))
    }
  }
  roots.sort(compareTreeNodes)
  treeNodesBySession.set(sessionId, nextNodes)
  if (prevTree && areTreeNodeListsEqual(prevTree, roots)) {
    return prevTree
  }
  return Object.freeze(roots)
}

function areRunListsEqual(
  left: readonly SubagentRunRecord[] | undefined,
  right: readonly SubagentRunRecord[]
): boolean {
  if (!left || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function rebuildToolCallIndexForSession(
  sessionId: string,
  previousRuns: ReadonlyMap<string, SubagentRunRecord> | undefined,
  nextRuns: ReadonlyMap<string, SubagentRunRecord> | undefined
): ReadonlySet<string> {
  const affectedKeys = new Set<string>()
  const previousKeys = new Set<string>()
  if (previousRuns) {
    for (const run of previousRuns.values()) {
      if (run.parentToolCallId) {
        previousKeys.add(toolCallKey(sessionId, run.parentToolCallId))
      }
    }
  }

  const grouped = new Map<string, SubagentRunRecord[]>()
  if (nextRuns) {
    for (const run of nextRuns.values()) {
      if (!run.parentToolCallId) continue
      const key = toolCallKey(sessionId, run.parentToolCallId)
      let bucket = grouped.get(key)
      if (!bucket) {
        bucket = []
        grouped.set(key, bucket)
      }
      bucket.push(run)
    }
  }

  for (const prevKey of previousKeys) {
    if (!grouped.has(prevKey)) {
      affectedKeys.add(prevKey)
      runIdByToolCallId.delete(prevKey)
      runIdsByToolCallId.delete(prevKey)
      runsByToolCallCache.delete(prevKey)
    }
  }

  for (const [key, list] of grouped.entries()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId))
    const existing = runsByToolCallCache.get(key)
    if (areRunListsEqual(existing, list)) {
      continue
    }
    const frozenRuns = Object.freeze([...list])
    runIdByToolCallId.set(key, frozenRuns[0].runId)
    runIdsByToolCallId.set(key, Object.freeze(frozenRuns.map((item) => item.runId)))
    runsByToolCallCache.set(key, frozenRuns)
    affectedKeys.add(key)
  }

  return affectedKeys
}

function areBubbledApprovalsEqual(
  left: readonly BubbledSubagentApproval[],
  right: readonly BubbledSubagentApproval[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.approvalId !== b.approvalId ||
      a.sessionId !== b.sessionId ||
      a.subagentRunId !== b.subagentRunId ||
      a.workerId !== b.workerId ||
      a.role !== b.role ||
      a.permission !== b.permission
    ) {
      return false
    }
  }
  return true
}

function rebuildBubbledApprovalsForSession(sessionId: string): void {
  const previous = bubbledApprovalsBySession.get(sessionId) ?? EMPTY_BUBBLED_APPROVALS
  const livePermissions = livePermissionsBySession.get(sessionId) ?? []
  const sessionRuns = runsBySession.get(sessionId)
  const merged: BubbledSubagentApproval[] = []
  const seenRunIds = new Set<string>()
  const seenApprovalIds = new Set<string>()

  for (const permission of livePermissions) {
    if (permission.state !== 'pending' || !permission.sourceSubagent) continue
    seenRunIds.add(permission.sourceSubagent.subagentRunId)
    seenApprovalIds.add(permission.approvalId)
    merged.push({
      approvalId: permission.approvalId,
      sessionId,
      subagentRunId: permission.sourceSubagent.subagentRunId,
      workerId: permission.sourceSubagent.workerId,
      role: permission.sourceSubagent.role,
      permission
    })
  }

  if (sessionRuns) {
    for (const run of sessionRuns.values()) {
      if (run.state !== 'waiting_approval') continue
      if (seenRunIds.has(run.runId)) continue
      const approvalId = run.pendingApprovalId ?? `pending:${run.runId}`
      if (seenApprovalIds.has(approvalId)) continue
      seenRunIds.add(run.runId)
      seenApprovalIds.add(approvalId)
      merged.push({
        approvalId,
        sessionId,
        subagentRunId: run.runId,
        workerId: run.workerId,
        role: run.role
      })
    }
  }

  const next = merged.length === 0 ? EMPTY_BUBBLED_APPROVALS : Object.freeze(merged)
  if (areBubbledApprovalsEqual(previous, next)) return
  if (next.length === 0) {
    bubbledApprovalsBySession.delete(sessionId)
  } else {
    bubbledApprovalsBySession.set(sessionId, next)
  }
  emitKeyed(bubbledApprovalListeners, sessionId)
}

function updateAwaitingApprovalSession(sessionId: string): void {
  const hasWaiting =
    (summaryCacheBySession.get(sessionId)?.waitingApprovalCount ?? 0) > 0 ||
    (bubbledApprovalsBySession.get(sessionId)?.length ?? 0) > 0
  const hadWaiting = awaitingApprovalSessionIdsCache.has(sessionId)
  if (hasWaiting === hadWaiting) return

  const next = new Set(awaitingApprovalSessionIdsCache)
  if (hasWaiting) next.add(sessionId)
  else next.delete(sessionId)
  awaitingApprovalSessionIdsCache = next.size === 0 ? EMPTY_SESSION_ID_SET : next
  for (const listener of Array.from(awaitingApprovalSessionListeners)) {
    if (awaitingApprovalSessionListeners.has(listener)) {
      listener()
    }
  }
}

function isRunSelectedAnywhere(runId: string): boolean {
  for (const selected of selectedRunIdBySession.values()) {
    if (selected === runId) return true
  }
  return false
}

function stripAnsiSequences(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\x9b')) return text
  const chunks: string[] = []
  let plainStart = 0
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code !== 27 && code !== 155) {
      index += 1
      continue
    }
    if (index > plainStart) chunks.push(text.slice(plainStart, index))
    if (code === 155) {
      index += 1
      while (index < text.length) {
        const ch = text.charCodeAt(index)
        index += 1
        if (ch >= 0x40 && ch <= 0x7e) break
      }
    } else {
      const marker = text.charAt(index + 1)
      if (marker === '[') {
        index += 2
        while (index < text.length) {
          const ch = text.charCodeAt(index)
          index += 1
          if (ch >= 0x40 && ch <= 0x7e) break
        }
      } else if (']PX^_'.includes(marker)) {
        index += 2
        while (index < text.length) {
          const ch = text.charCodeAt(index)
          if (ch === 7) {
            index += 1
            break
          }
          if (ch === 27 && text.charAt(index + 1) === '\\') {
            index += 2
            break
          }
          index += 1
        }
      } else if (marker === '(' || marker === ')') {
        index = Math.min(text.length, index + 3)
      } else {
        index = Math.min(text.length, index + 2)
      }
    }
    plainStart = index
  }
  if (plainStart === 0) return text
  if (plainStart < text.length) chunks.push(text.slice(plainStart))
  return chunks.join('')
}

function truncateCleanText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, maxChars)
  let cut = maxChars - 1
  const lastCode = text.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1
  }
  return `${text.slice(0, cut).trimEnd()}…`
}

function extractTailPreviewFromSlice(slice: string): string | null {
  if (!slice) return null
  const stripped = stripAnsiSequences(slice)
  let end = stripped.length
  while (end > 0) {
    const lineStart = stripped.lastIndexOf('\n', end - 1)
    const rawLine = stripped.slice(lineStart + 1, end)
    const cleaned = rawLine.replace(/\s+/g, ' ').trim()
    if (cleaned) {
      return truncateCleanText(cleaned, MAX_TAIL_PREVIEW_CHARS)
    }
    if (lineStart < 0) break
    end = lineStart
  }
  return null
}

function extractTailPreview(text: string): string | null {
  if (!text) return null
  if (text.length <= TAIL_PREVIEW_FAST_SCAN_WINDOW) {
    return extractTailPreviewFromSlice(text)
  }
  const windowStart = text.length - TAIL_PREVIEW_FAST_SCAN_WINDOW
  const nextNewline = text.indexOf('\n', windowStart)
  if (nextNewline >= 0 && nextNewline < text.length - 1) {
    const aligned = extractTailPreviewFromSlice(text.slice(nextNewline + 1))
    if (aligned) return aligned
  }
  const fromWindow = extractTailPreviewFromSlice(text.slice(windowStart))
  if (fromWindow) return fromWindow
  return extractTailPreviewFromSlice(text)
}

function stripLeadingPrefix(target: string, prefix: string): string {
  if (!prefix) return target
  if (target === prefix) return ''
  if (target.length > prefix.length && target.startsWith(prefix)) {
    const boundary = target.charAt(prefix.length)
    if (boundary === ' ' || boundary === ':' || boundary === '(') {
      return target
        .slice(prefix.length)
        .replace(/^[:\s]+/, '')
        .trim()
    }
  }
  return target
}

/** Formats an active-tense live tool action string (e.g. `Reading src/app.ts`, `Running pnpm test`). */
function formatLiveToolAction(toolName: string, target?: string): string {
  const label = toolLabel(toolName)
  const verb = LIVE_TOOL_VERBS[toolName] ?? `Using ${label}`
  const rawTarget = target?.replace(/\s+/g, ' ').trim()
  if (!rawTarget) return truncateCleanText(verb, MAX_LIVE_HEADLINE_CHARS)
  let cleanedTarget = stripLeadingPrefix(rawTarget, toolName)
  if (cleanedTarget === rawTarget && label !== toolName) {
    cleanedTarget = stripLeadingPrefix(rawTarget, label)
  }
  if (!cleanedTarget) return truncateCleanText(verb, MAX_LIVE_HEADLINE_CHARS)
  return truncateCleanText(`${verb} ${cleanedTarget}`, MAX_LIVE_HEADLINE_CHARS)
}

function isJsonStringValue(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isJsonNumberValue(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function readPayloadString(value: JsonValue | undefined): string | undefined {
  if (!isJsonStringValue(value)) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readPayloadInt(value: JsonValue | undefined, min = 0): number | undefined {
  if (!isJsonNumberValue(value) || !Number.isInteger(value) || value < min) return undefined
  return value
}

function extractToolLiveTailPreview(liveOutput: SubagentToolLiveOutput | undefined): string | null {
  if (!liveOutput) return null
  if (liveOutput.lastStream) {
    const fromLast = extractTailPreview(liveOutput[liveOutput.lastStream])
    if (fromLast) return fromLast
  }
  return (
    extractTailPreview(liveOutput.stderr) ??
    extractTailPreview(liveOutput.stdout) ??
    extractTailPreview(liveOutput.preview)
  )
}

function combineLiveText(deltas: SubagentDetailDeltas): string {
  if (deltas.text && deltas.output) return `${deltas.text}\n${deltas.output}`
  return deltas.text || deltas.output
}

function areRecentToolsEqual(
  left: readonly SubagentRecentToolItem[],
  right: readonly SubagentRecentToolItem[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.toolCallId !== b.toolCallId ||
      a.toolName !== b.toolName ||
      a.target !== b.target ||
      a.summary !== b.summary ||
      a.errorLine !== b.errorLine ||
      a.state !== b.state ||
      a.startedAt !== b.startedAt ||
      a.durationMs !== b.durationMs
    ) {
      return false
    }
  }
  return true
}

function areLiveActivitiesEqual(left: SubagentLiveActivity, right: SubagentLiveActivity): boolean {
  if (left === right) return true
  return (
    left.phase === right.phase &&
    left.headline === right.headline &&
    left.activeToolCount === right.activeToolCount &&
    left.retryAttempt === right.retryAttempt &&
    left.retryMaxAttempts === right.retryMaxAttempts &&
    left.retryDelayMs === right.retryDelayMs &&
    areRecentToolsEqual(left.recentTools, right.recentTools)
  )
}

type MutableRecentToolItem = {
  toolCallId: string
  toolName: string
  target?: string
  summary?: string
  errorLine?: string
  state: 'running' | 'completed' | 'failed'
  startedAt: number
  durationMs?: number
}

function freezeRecentTools(
  items: readonly MutableRecentToolItem[]
): readonly SubagentRecentToolItem[] {
  if (items.length === 0) return EMPTY_RECENT_TOOLS
  return Object.freeze(
    items.map((item) => {
      const frozen: MutableRecentToolItem = {
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        state: item.state,
        startedAt: item.startedAt
      }
      if (item.target !== undefined) frozen.target = item.target
      if (item.summary !== undefined) frozen.summary = item.summary
      if (item.errorLine !== undefined) frozen.errorLine = item.errorLine
      if (item.durationMs !== undefined) frozen.durationMs = item.durationMs
      return Object.freeze(frozen)
    })
  )
}

type AttemptToolsSnapshot = {
  readonly items: readonly MutableRecentToolItem[]
  readonly activeTools: readonly MutableRecentToolItem[]
}

function collectAttemptTools(events: readonly SubagentEventRecord[]): AttemptToolsSnapshot {
  const items: MutableRecentToolItem[] = []
  const activeByCallId = new Map<string, MutableRecentToolItem>()

  for (const event of events) {
    if (event.kind !== 'tool_call') continue
    const { toolCallId, toolName, payload } = event
    if (!toolCallId || !toolName) continue
    const phase = payload?.phase
    if (phase === 'start') {
      const target = readPayloadString(payload?.target)
      const existing = activeByCallId.get(toolCallId)
      if (existing) {
        existing.toolName = toolName
        if (target !== undefined) existing.target = target
        existing.startedAt = event.timestamp
      } else {
        const next: MutableRecentToolItem = {
          toolCallId,
          toolName,
          state: 'running',
          startedAt: event.timestamp
        }
        if (target !== undefined) next.target = target
        items.push(next)
        activeByCallId.set(toolCallId, next)
      }
    } else if (phase === 'end') {
      const endState: 'completed' | 'failed' = payload?.isError === true ? 'failed' : 'completed'
      const target = readPayloadString(payload?.target)
      const summary = readPayloadString(payload?.summary)
      const errorLine = readPayloadString(payload?.errorLine)
      const durationMs = readPayloadInt(payload?.durationMs, 0)
      const existing = activeByCallId.get(toolCallId)
      if (existing) {
        existing.state = endState
        if (target !== undefined) existing.target = target
        if (summary !== undefined) existing.summary = summary
        if (errorLine !== undefined) existing.errorLine = errorLine
        if (durationMs !== undefined) existing.durationMs = durationMs
        activeByCallId.delete(toolCallId)
      } else {
        const next: MutableRecentToolItem = {
          toolCallId,
          toolName,
          state: endState,
          startedAt: event.timestamp
        }
        if (target !== undefined) next.target = target
        if (summary !== undefined) next.summary = summary
        if (errorLine !== undefined) next.errorLine = errorLine
        if (durationMs !== undefined) next.durationMs = durationMs
        items.push(next)
      }
    }
  }

  const activeTools = items.filter((item) => item.state === 'running')
  return { items, activeTools }
}

function isLifecycleProgressPhase(phase: JsonValue | undefined): boolean {
  const parsed = readPayloadString(phase)
  return parsed !== undefined && LIFECYCLE_PROGRESS_PHASES.has(parsed)
}

function computeSubagentLiveActivity(
  run: SubagentRunRecord | null,
  events: readonly SubagentEventRecord[],
  deltas: SubagentDetailDeltas,
  thinking: boolean
): SubagentLiveActivity {
  if (!run && events.length === 0 && deltas.updatedAt === 0 && !thinking) {
    return EMPTY_SUBAGENT_LIVE_ACTIVITY
  }

  const latestEventTs = events.at(-1)?.timestamp ?? 0
  const updatedAt = Math.max(run?.updatedAt ?? 0, deltas.updatedAt, latestEventTs)

  // 1. Terminal runs remain idle while keeping up to 6 settled tools from the last attempt.
  if (run && !isRunActive(run.state)) {
    const lastRunningIdx = events.findLastIndex(
      (event) => event.kind === 'state_changed' && event.state === 'running'
    )
    const lastAttemptEvents = lastRunningIdx >= 0 ? events.slice(lastRunningIdx + 1) : events
    const { items } = collectAttemptTools(lastAttemptEvents)
    const settled = items.filter((item) => item.state !== 'running').slice(-MAX_RECENT_TOOLS)
    return Object.freeze({
      phase: 'idle',
      headline: null,
      tailPreview: null,
      recentTools: freezeRecentTools(settled),
      activeToolCount: 0,
      updatedAt
    })
  }

  const activeBoundaryIdx = events.findLastIndex(
    (event) =>
      (event.kind === 'state_changed' && event.state === 'running') ||
      event.kind === 'completed' ||
      event.kind === 'aborted' ||
      event.kind === 'failed'
  )
  const attemptEvents = activeBoundaryIdx >= 0 ? events.slice(activeBoundaryIdx + 1) : events
  const { items, activeTools } = collectAttemptTools(attemptEvents)
  const recentTools = freezeRecentTools(items.slice(-MAX_RECENT_TOOLS))
  const activeToolCount = activeTools.length

  // 2. Waiting for tool approval.
  if (run?.state === 'waiting_approval') {
    return Object.freeze({
      phase: 'waiting_approval',
      headline: 'Waiting for tool approval',
      tailPreview: null,
      recentTools,
      activeToolCount,
      updatedAt
    })
  }

  // 3. Waiting for parent reply.
  if (run?.state === 'waiting_parent') {
    return Object.freeze({
      phase: 'waiting_parent',
      headline: 'Waiting for your reply',
      tailPreview: null,
      recentTools,
      activeToolCount,
      updatedAt
    })
  }

  // 4. Active tools in current attempt.
  if (activeTools.length > 0) {
    const primary = activeTools[0]
    const action = formatLiveToolAction(primary.toolName, primary.target)
    const headline = activeTools.length > 1 ? `${action} +${activeTools.length - 1}` : action
    let tailPreview = extractToolLiveTailPreview(deltas.byToolCallId[primary.toolCallId])
    if (!tailPreview && activeTools.length > 1) {
      for (let index = activeTools.length - 1; index >= 1; index -= 1) {
        const candidate = extractToolLiveTailPreview(
          deltas.byToolCallId[activeTools[index].toolCallId]
        )
        if (candidate) {
          tailPreview = candidate
          break
        }
      }
    }
    return Object.freeze({
      phase: 'tool',
      headline,
      tailPreview,
      recentTools,
      activeToolCount,
      updatedAt
    })
  }

  const liveText = combineLiveText(deltas)
  const hasLiveText = liveText.trim().length > 0
  const hasLiveReasoning = deltas.reasoning.trim().length > 0
  const lastPhaseOrToolEvent = attemptEvents.findLast(
    (event) =>
      event.kind === 'tool_call' ||
      (event.kind === 'progress' && isLifecycleProgressPhase(event.payload?.phase))
  )

  // 5. Latest active lifecycle progress event (when not superseded by newer live deltas).
  if (lastPhaseOrToolEvent?.kind === 'progress') {
    const phase = lastPhaseOrToolEvent.payload?.phase
    const supersededByLiveDelta =
      phase !== 'verifying_merge' &&
      phase !== 'writing' &&
      (hasLiveText || hasLiveReasoning) &&
      deltas.updatedAt > lastPhaseOrToolEvent.timestamp

    if (!supersededByLiveDelta) {
      if (phase === 'verifying_merge') {
        const command = readPayloadString(lastPhaseOrToolEvent.payload?.command)
        return Object.freeze({
          phase: 'verifying_merge',
          headline: command
            ? truncateCleanText(`Verifying ${command}`, MAX_LIVE_HEADLINE_CHARS)
            : 'Reviewing worktree changes',
          tailPreview: null,
          recentTools,
          activeToolCount: 0,
          updatedAt
        })
      }
      if (phase === 'retrying') {
        const retryAttempt = readPayloadInt(lastPhaseOrToolEvent.payload?.attempt, 1)
        const retryMaxAttempts = readPayloadInt(lastPhaseOrToolEvent.payload?.maxAttempts, 1)
        const retryDelayMs = readPayloadInt(lastPhaseOrToolEvent.payload?.retryDelayMs, 0)
        const headline =
          retryAttempt !== undefined && retryMaxAttempts !== undefined
            ? `Retrying (${retryAttempt}/${retryMaxAttempts})`
            : 'Retrying model request'
        return Object.freeze({
          phase: 'retrying',
          headline,
          tailPreview: null,
          recentTools,
          activeToolCount: 0,
          ...(retryAttempt !== undefined ? { retryAttempt } : undefined),
          ...(retryMaxAttempts !== undefined ? { retryMaxAttempts } : undefined),
          ...(retryDelayMs !== undefined ? { retryDelayMs } : undefined),
          updatedAt
        })
      }
      if (phase === 'compacting') {
        return Object.freeze({
          phase: 'compacting',
          headline: 'Compacting context',
          tailPreview: null,
          recentTools,
          activeToolCount: 0,
          updatedAt
        })
      }
      if (phase === 'preparing_worktree') {
        return Object.freeze({
          phase: 'preparing_worktree',
          headline: 'Preparing isolated worktree',
          tailPreview: null,
          recentTools,
          activeToolCount: 0,
          updatedAt
        })
      }
      if (phase === 'stagger_wait') {
        return Object.freeze({
          phase: 'stagger_wait',
          headline: 'Waiting for shared cache warmup',
          tailPreview: null,
          recentTools,
          activeToolCount: 0,
          updatedAt
        })
      }
      if (phase === 'writing') {
        return Object.freeze({
          phase: 'writing',
          headline: 'Drafting report',
          tailPreview:
            hasLiveText && deltas.updatedAt >= lastPhaseOrToolEvent.timestamp
              ? extractTailPreview(liveText)
              : null,
          recentTools,
          activeToolCount: 0,
          updatedAt
        })
      }
    }
  }

  // 6. Wrapping up state.
  if (run?.state === 'wrapping_up') {
    const lastWrapUpEvent = attemptEvents.findLast(
      (event) => event.kind === 'state_changed' && event.state === 'wrapping_up'
    )
    const hasFreshWrapUpText =
      hasLiveText && (!lastWrapUpEvent || deltas.updatedAt >= lastWrapUpEvent.timestamp)
    return Object.freeze({
      phase: 'wrapping_up',
      headline: hasFreshWrapUpText ? 'Writing final report' : 'Wrapping up',
      tailPreview: hasFreshWrapUpText ? extractTailPreview(liveText) : null,
      recentTools,
      activeToolCount: 0,
      updatedAt
    })
  }

  // 7. Streaming live text (not superseded by a newer thinking or tool_call event).
  const isStalePreToolText =
    lastPhaseOrToolEvent?.kind === 'tool_call' && deltas.updatedAt <= lastPhaseOrToolEvent.timestamp
  if (hasLiveText && !thinking && !isStalePreToolText) {
    return Object.freeze({
      phase: 'writing',
      headline: 'Writing response',
      tailPreview: extractTailPreview(liveText),
      recentTools,
      activeToolCount: 0,
      updatedAt
    })
  }

  // 8. Explicit thinking state or active reasoning stream.
  if (thinking || (hasLiveReasoning && !isStalePreToolText)) {
    return Object.freeze({
      phase: 'thinking',
      headline: 'Thinking',
      tailPreview: null,
      recentTools,
      activeToolCount: 0,
      updatedAt
    })
  }

  // 9. Queued state or calm sticky fallback after a tool ends before the next model step.
  if (run?.state === 'queued') {
    return Object.freeze({
      phase: 'queued',
      headline: 'Queued',
      tailPreview: null,
      recentTools,
      activeToolCount: 0,
      updatedAt
    })
  }

  if (recentTools.length > 0) {
    const lastTool = recentTools[recentTools.length - 1]
    const label = toolLabel(lastTool.toolName)
    const headline =
      lastTool.state === 'failed'
        ? truncateCleanText(
            lastTool.target ? `${label} failed · ${lastTool.target}` : `${label} failed`,
            MAX_LIVE_HEADLINE_CHARS
          )
        : truncateCleanText(
            lastTool.target ? `Completed ${label} ${lastTool.target}` : `Completed ${label}`,
            MAX_LIVE_HEADLINE_CHARS
          )
    const tailPreview =
      lastTool.state === 'failed'
        ? extractTailPreview(lastTool.errorLine ?? '')
        : extractTailPreview(lastTool.summary ?? '')
    return Object.freeze({
      phase: 'thinking',
      headline,
      tailPreview,
      recentTools,
      activeToolCount: 0,
      updatedAt
    })
  }

  return Object.freeze({
    phase: 'idle',
    headline: null,
    tailPreview: null,
    recentTools,
    activeToolCount: 0,
    updatedAt
  })
}

function getFallbackLiveActivity(run: SubagentRunRecord | null): SubagentLiveActivity {
  if (!run) return EMPTY_SUBAGENT_LIVE_ACTIVITY
  const cached = fallbackLiveActivityByRun.get(run)
  if (cached) return cached
  const computed = computeSubagentLiveActivity(run, EMPTY_EVENTS, EMPTY_DELTAS, false)
  fallbackLiveActivityByRun.set(run, computed)
  return computed
}

function computeSessionActiveRuns(
  runs: ReadonlyMap<string, SubagentRunRecord> | undefined
): readonly SubagentRunRecord[] {
  if (!runs || runs.size === 0) return EMPTY_RUNS
  const active: SubagentRunRecord[] = []
  for (const run of runs.values()) {
    if (getRunTriagePriority(run) < 5) {
      active.push(run)
    }
  }
  if (active.length === 0) return EMPTY_RUNS
  active.sort(
    (left, right) =>
      getRunTriagePriority(left) - getRunTriagePriority(right) || compareRecency(left, right)
  )
  return Object.freeze(active)
}

function toDetailMeta(entry: SubagentDetailEntry): SubagentDetailMeta {
  return Object.freeze({
    sessionId: entry.sessionId,
    runId: entry.runId,
    run: entry.run,
    events: entry.events,
    transcript: entry.transcript,
    hydratedStepsUsed: entry.hydratedStepsUsed,
    settledDeltasFallback: entry.settledDeltasFallback,
    thinking: entry.thinking,
    hasHistory: entry.hasHistory,
    resumeUnavailableReason: entry.resumeUnavailableReason,
    loading: entry.loading,
    loaded: entry.loaded,
    error: entry.error,
    worktreeDiff: entry.worktreeDiff,
    worktreeDiffLoading: entry.worktreeDiffLoading,
    worktreeDiffError: entry.worktreeDiffError,
    hasLiveText: Boolean(entry.deltas.text || entry.deltas.output),
    hasLiveReasoning: Boolean(entry.deltas.reasoning)
  })
}

function areDetailMetasEqual(
  left: SubagentDetailMeta | undefined,
  right: SubagentDetailMeta
): boolean {
  if (!left) return false
  return (
    left.sessionId === right.sessionId &&
    left.runId === right.runId &&
    left.run === right.run &&
    left.events === right.events &&
    left.transcript === right.transcript &&
    left.hydratedStepsUsed === right.hydratedStepsUsed &&
    left.settledDeltasFallback === right.settledDeltasFallback &&
    left.thinking === right.thinking &&
    left.hasHistory === right.hasHistory &&
    left.resumeUnavailableReason === right.resumeUnavailableReason &&
    left.loading === right.loading &&
    left.loaded === right.loaded &&
    left.error === right.error &&
    left.worktreeDiff === right.worktreeDiff &&
    left.worktreeDiffLoading === right.worktreeDiffLoading &&
    left.worktreeDiffError === right.worktreeDiffError &&
    left.hasLiveText === right.hasLiveText &&
    left.hasLiveReasoning === right.hasLiveReasoning
  )
}

function setDetailEntryLru(
  runId: string,
  entry: SubagentDetailEntry,
  options?: { readonly deltaOnly?: boolean }
): void {
  const previous = detailsByRunId.get(runId)
  const eventsChanged = previous?.events !== entry.events
  const deltasChanged = previous?.deltas !== entry.deltas
  const thinkingChanged = Boolean(previous?.thinking) !== Boolean(entry.thinking)
  const fallbackActivity = getFallbackLiveActivity(getSubagentRun(entry.sessionId, runId))
  const prevHeadlineActivity = headlineActivityByRunId.get(runId) ?? fallbackActivity
  const activityChanged = !areLiveActivitiesEqual(prevHeadlineActivity, entry.liveActivity)
  const nextHeadlineActivity = activityChanged ? entry.liveActivity : prevHeadlineActivity
  headlineActivityByRunId.set(runId, nextHeadlineActivity)

  const prevTailPreview = previous
    ? previous.liveActivity.tailPreview
    : fallbackActivity.tailPreview
  const tailPreviewChanged = prevTailPreview !== entry.liveActivity.tailPreview

  const stabilizedEntry =
    !activityChanged &&
    !tailPreviewChanged &&
    previous?.liveActivity !== undefined &&
    previous.liveActivity !== entry.liveActivity
      ? Object.freeze({ ...entry, liveActivity: previous.liveActivity })
      : entry

  const prevMeta = detailMetaByRunId.get(runId)
  const candidateMeta = toDetailMeta(stabilizedEntry)
  const metaChanged = !areDetailMetasEqual(prevMeta, candidateMeta)
  if (metaChanged) {
    detailMetaByRunId.set(runId, candidateMeta)
  }

  detailsByRunId.delete(runId)
  detailsByRunId.set(runId, stabilizedEntry)

  const evictedEntries: Array<
    [string, SubagentDetailEntry | undefined, SubagentLiveActivity | undefined]
  > = []
  while (detailsByRunId.size > MAX_HYDRATED_DETAILS) {
    let victim: string | undefined
    for (const candidate of detailsByRunId.keys()) {
      if (candidate === runId) continue
      if (!isRunSelectedAnywhere(candidate)) {
        victim = candidate
        break
      }
    }
    if (victim === undefined) {
      for (const candidate of detailsByRunId.keys()) {
        if (candidate !== runId) {
          victim = candidate
          break
        }
      }
    }
    if (victim === undefined) break
    const evictedEntry = detailsByRunId.get(victim)
    const evictedHeadline = headlineActivityByRunId.get(victim)
    detailsByRunId.delete(victim)
    detailMetaByRunId.delete(victim)
    headlineActivityByRunId.delete(victim)
    dirtyDeltasByRunId.delete(victim)
    detailEventIdsByRunId.delete(victim)
    pendingDeltaNotifyRunIds.delete(victim)
    pendingDetailMetaNotifyRunIds.delete(victim)
    pendingDeltaStreamNotifyRunIds.delete(victim)
    pendingActivityNotifyRunIds.delete(victim)
    pendingTailPreviewNotifyRunIds.delete(victim)
    evictedEntries.push([victim, evictedEntry, evictedHeadline])
  }

  if (options?.deltaOnly) {
    pendingDeltaNotifyRunIds.add(runId)
    if (deltasChanged) {
      pendingDeltaStreamNotifyRunIds.add(runId)
    }
    if (metaChanged) {
      pendingDetailMetaNotifyRunIds.add(runId)
    }
    if (activityChanged) {
      pendingActivityNotifyRunIds.add(runId)
    }
    if (tailPreviewChanged) {
      pendingTailPreviewNotifyRunIds.add(runId)
    }
    deltaNotifyBatcher.schedule()
    if (thinkingChanged) {
      emitKeyed(detailThinkingListeners, runId)
    }
  } else {
    const hadPendingMeta = pendingDetailMetaNotifyRunIds.delete(runId)
    const hadPendingDeltas = pendingDeltaStreamNotifyRunIds.delete(runId)
    const hadPendingActivity = pendingActivityNotifyRunIds.delete(runId)
    const hadPendingTailPreview = pendingTailPreviewNotifyRunIds.delete(runId)
    pendingDeltaNotifyRunIds.delete(runId)
    emitKeyed(detailListeners, runId)
    if (metaChanged || hadPendingMeta) {
      emitKeyed(detailMetaListeners, runId)
    }
    if (deltasChanged || hadPendingDeltas) {
      emitKeyed(detailDeltaListeners, runId)
    }
    if (eventsChanged) {
      emitKeyed(detailEventsListeners, runId)
    }
    if (thinkingChanged) {
      emitKeyed(detailThinkingListeners, runId)
    }
    if (activityChanged || hadPendingActivity) {
      emitKeyed(detailActivityListeners, runId)
    }
    if (tailPreviewChanged || hadPendingTailPreview) {
      emitKeyed(detailTailPreviewListeners, runId)
    }
  }

  for (const [evictedId, evictedEntry, evictedHeadline] of evictedEntries) {
    emitKeyed(detailListeners, evictedId)
    emitKeyed(detailMetaListeners, evictedId)
    emitKeyed(detailDeltaListeners, evictedId)
    emitKeyed(detailEventsListeners, evictedId)
    emitKeyed(detailThinkingListeners, evictedId)
    if (evictedEntry) {
      const fallback = getFallbackLiveActivity(getSubagentRun(evictedEntry.sessionId, evictedId))
      if (!areLiveActivitiesEqual(evictedHeadline ?? evictedEntry.liveActivity, fallback)) {
        emitKeyed(detailActivityListeners, evictedId)
      }
      if (evictedEntry.liveActivity.tailPreview !== fallback.tailPreview) {
        emitKeyed(detailTailPreviewListeners, evictedId)
      }
    }
  }
}

function appendBoundedText(base: string, chunk: string, maxChars = MAX_DELTA_STREAM_CHARS): string {
  if (!chunk) return base
  const combined = base + chunk
  if (combined.length <= maxChars) return combined
  return combined.slice(combined.length - maxChars)
}

function createInitialDetailEntry(sessionId: string, runId: string): SubagentDetailEntry {
  const run = getSubagentRun(sessionId, runId)
  return {
    sessionId,
    runId,
    run,
    events: EMPTY_EVENTS,
    deltas: EMPTY_DELTAS,
    liveActivity: getFallbackLiveActivity(run),
    hasHistory: false,
    loading: false,
    loaded: false,
    error: null,
    worktreeDiff: null,
    worktreeDiffLoading: false,
    worktreeDiffError: null
  }
}

function freezeDirtyDeltaBuffer(dirty: DirtySubagentDeltaBuffer): SubagentDetailDeltas {
  let frozenByToolCallId: Readonly<Record<string, SubagentToolLiveOutput>> = EMPTY_TOOL_LIVE_OUTPUTS
  if (dirty.byToolCallId.size > 0) {
    const map: Record<string, SubagentToolLiveOutput> = {}
    for (const [toolCallId, entry] of dirty.byToolCallId.entries()) {
      map[toolCallId] = Object.freeze({
        preview: entry.preview,
        stdout: entry.stdout,
        stderr: entry.stderr,
        lastStream: entry.lastStream
      })
    }
    frozenByToolCallId = Object.freeze(map)
  }
  return Object.freeze({
    text: dirty.text,
    reasoning: dirty.reasoning,
    output: dirty.output,
    stdout: dirty.stdout,
    stderr: dirty.stderr,
    preview: dirty.preview,
    byToolCallId: frozenByToolCallId,
    lastStep: dirty.lastStep,
    updatedAt: dirty.updatedAt
  })
}

function materializeDirtySubagentDelta(runId: string): void {
  const dirty = dirtyDeltasByRunId.get(runId)
  if (!dirty) return
  dirtyDeltasByRunId.delete(runId)

  const existing = detailsByRunId.get(runId)
  const base =
    existing && existing.sessionId === dirty.sessionId
      ? existing
      : createInitialDetailEntry(dirty.sessionId, runId)
  const nextDeltas = freezeDirtyDeltaBuffer(dirty)
  const nextLiveActivity = computeSubagentLiveActivity(base.run, base.events, nextDeltas, false)
  setDetailEntryLru(
    runId,
    Object.freeze({
      ...base,
      thinking: false,
      deltas: nextDeltas,
      liveActivity: nextLiveActivity
    }),
    { deltaOnly: true }
  )
}

function bufferSubagentDelta(
  sessionId: string,
  runId: string,
  stream: SubagentDeltaStream,
  delta: string,
  step: number,
  timestamp: number,
  toolCallId?: string
): void {
  let dirty = dirtyDeltasByRunId.get(runId)
  if (!dirty || dirty.sessionId !== sessionId) {
    if (
      !detailsByRunId.has(runId) &&
      detailsByRunId.size + dirtyDeltasByRunId.size >= MAX_HYDRATED_DETAILS
    ) {
      const oldestDirtyKey = dirtyDeltasByRunId.keys().next().value
      if (oldestDirtyKey !== undefined && oldestDirtyKey !== runId) {
        materializeDirtySubagentDelta(oldestDirtyKey)
      }
    }
    const existing = detailsByRunId.get(runId)
    const baseDeltas =
      existing && existing.sessionId === sessionId && existing.deltas.lastStep === step
        ? existing.deltas
        : EMPTY_DELTAS
    const byToolCallId = new Map<string, DirtyToolLiveOutputBuffer>()
    for (const [key, item] of Object.entries(baseDeltas.byToolCallId)) {
      byToolCallId.set(key, {
        preview: item.preview,
        stdout: item.stdout,
        stderr: item.stderr,
        lastStream: item.lastStream ?? 'stdout'
      })
    }
    dirty = {
      sessionId,
      text: baseDeltas.text,
      reasoning: baseDeltas.reasoning,
      output: baseDeltas.output,
      stdout: baseDeltas.stdout,
      stderr: baseDeltas.stderr,
      preview: baseDeltas.preview,
      byToolCallId,
      lastStep: Math.max(baseDeltas.lastStep, step),
      updatedAt: Math.max(baseDeltas.updatedAt, timestamp)
    }
    dirtyDeltasByRunId.set(runId, dirty)
  } else if (step !== dirty.lastStep) {
    dirty.text = ''
    dirty.reasoning = ''
    dirty.output = ''
    dirty.stdout = ''
    dirty.stderr = ''
    dirty.preview = ''
    dirty.byToolCallId.clear()
    dirty.lastStep = Math.max(0, step)
    dirty.updatedAt = Math.max(0, timestamp)
  } else {
    dirty.lastStep = Math.max(dirty.lastStep, step)
    dirty.updatedAt = Math.max(dirty.updatedAt, timestamp)
  }

  if (stream === 'text') dirty.text = appendBoundedText(dirty.text, delta)
  else if (stream === 'reasoning') dirty.reasoning = appendBoundedText(dirty.reasoning, delta)
  else if (stream === 'output') dirty.output = appendBoundedText(dirty.output, delta)
  else if (stream === 'stdout') dirty.stdout = appendBoundedText(dirty.stdout, delta)
  else if (stream === 'stderr') dirty.stderr = appendBoundedText(dirty.stderr, delta)
  else if (stream === 'preview') dirty.preview = appendBoundedText(dirty.preview, delta)

  const trimmedToolCallId = toolCallId?.trim()
  if (trimmedToolCallId && (stream === 'stdout' || stream === 'stderr' || stream === 'preview')) {
    const prevTool = dirty.byToolCallId.get(trimmedToolCallId)
    dirty.byToolCallId.delete(trimmedToolCallId)
    dirty.byToolCallId.set(trimmedToolCallId, {
      preview:
        stream === 'preview'
          ? appendBoundedText(prevTool?.preview ?? '', delta, MAX_TOOL_DELTA_STREAM_CHARS)
          : (prevTool?.preview ?? ''),
      stdout:
        stream === 'stdout'
          ? appendBoundedText(prevTool?.stdout ?? '', delta, MAX_TOOL_DELTA_STREAM_CHARS)
          : (prevTool?.stdout ?? ''),
      stderr:
        stream === 'stderr'
          ? appendBoundedText(prevTool?.stderr ?? '', delta, MAX_TOOL_DELTA_STREAM_CHARS)
          : (prevTool?.stderr ?? ''),
      lastStream: stream
    })
    while (dirty.byToolCallId.size > MAX_LIVE_TOOL_OUTPUT_ENTRIES) {
      const oldestToolKey = dirty.byToolCallId.keys().next().value
      if (oldestToolKey === undefined) break
      dirty.byToolCallId.delete(oldestToolKey)
    }
  }

  deltaNotifyBatcher.schedule()
}

// Keep incoming activity in the same bounded cache even before the inspector opens.
function detailForRun(sessionId: string, runId: string): SubagentDetailEntry {
  const existing = getSubagentDetail(sessionId, runId)
  if (existing) return existing
  return createInitialDetailEntry(sessionId, runId)
}

function mergeDetailEvents(
  checkpoint: readonly SubagentEventRecord[],
  live: readonly SubagentEventRecord[]
): readonly SubagentEventRecord[] {
  const ids = new Set(checkpoint.map((event) => event.id))
  const pending = live.filter((event) => !ids.has(event.id))
  const events = [...checkpoint, ...pending]
  if (pending.length > 0) events.sort((a, b) => a.timestamp - b.timestamp)
  return Object.freeze(events.slice(-MAX_DETAIL_EVENTS))
}

function isThinking(
  run: SubagentRunRecord | null,
  events: readonly SubagentEventRecord[],
  deltas: SubagentDetailDeltas
): boolean {
  if (run && run.state !== 'running' && run.state !== 'wrapping_up') return false
  const last = events.findLast(
    (event) =>
      event.kind === 'tool_call' ||
      event.kind === 'state_changed' ||
      (event.kind === 'progress' &&
        (event.payload?.step !== undefined || isLifecycleProgressPhase(event.payload?.phase)))
  )
  return last?.payload?.phase === 'thinking' && last.timestamp > deltas.updatedAt
}

function invalidateWorktreeRequests(runId: string): void {
  for (const key of inFlightWorktreeDiffByRunId.keys()) {
    if (key === runId || key.startsWith(`${runId}\0`)) inFlightWorktreeDiffByRunId.delete(key)
  }
}

function syncRunDetail(
  sessionId: string,
  run: SubagentRunRecord,
  previous: SubagentRunRecord | undefined
): void {
  const active = isRunActive(run.state)
  // The same worker ID can run again. A diff from either side of that transition
  // cannot describe what is currently available for review.
  const invalidate =
    previous &&
    (isRunActive(previous.state) !== active ||
      previous.worktree?.state !== run.worktree?.state ||
      (!active && previous.updatedAt !== run.updatedAt))
  if (invalidate) invalidateWorktreeRequests(run.runId)
  const detail = getSubagentDetail(sessionId, run.runId)
  if (!detail) return
  const nextDeltas = active ? detail.deltas : EMPTY_DELTAS
  const nextThinking = Boolean(
    (run.state === 'running' || run.state === 'wrapping_up') && detail.thinking
  )
  const nextHydratedStepsUsed =
    detail.hydratedStepsUsed !== undefined && run.budget.stepsUsed < detail.hydratedStepsUsed
      ? undefined
      : detail.hydratedStepsUsed
  let nextSettledDeltasFallback = detail.settledDeltasFallback
  if (!active) {
    const priorLiveText = (detail.deltas.text + detail.deltas.output).trim()
    if (priorLiveText) {
      nextSettledDeltasFallback = priorLiveText
    }
  } else {
    nextSettledDeltasFallback = undefined
  }
  const nextLiveActivity = computeSubagentLiveActivity(run, detail.events, nextDeltas, nextThinking)
  setDetailEntryLru(
    run.runId,
    Object.freeze({
      ...detail,
      run,
      thinking: nextThinking,
      deltas: nextDeltas,
      hydratedStepsUsed: nextHydratedStepsUsed,
      settledDeltasFallback: nextSettledDeltasFallback,
      liveActivity: nextLiveActivity,
      worktreeDiff: invalidate ? null : detail.worktreeDiff,
      worktreeDiffLoading: !invalidate && detail.worktreeDiffLoading,
      worktreeDiffError: invalidate ? null : detail.worktreeDiffError
    })
  )
}

function commitSessionRuns(
  sessionId: string,
  nextMap: ReadonlyMap<string, SubagentRunRecord>,
  changedRunIds: ReadonlySet<string>
): void {
  const previousMap = runsBySession.get(sessionId)
  if (nextMap.size === 0) {
    runsBySession.delete(sessionId)
  } else {
    runsBySession.set(sessionId, nextMap)
  }

  const affectedToolCallKeys = rebuildToolCallIndexForSession(sessionId, previousMap, nextMap)

  const prevSummary = summaryCacheBySession.get(sessionId) ?? EMPTY_SUBAGENT_SUMMARY
  const nextSummary = computeSessionSummary(nextMap)
  const summaryChanged = !areSummariesEqual(prevSummary, nextSummary)
  if (nextMap.size === 0) {
    summaryCacheBySession.delete(sessionId)
  } else if (summaryChanged) {
    summaryCacheBySession.set(sessionId, nextSummary)
  }

  const prevTree = treeCacheBySession.get(sessionId) ?? EMPTY_TREE
  const nextTree = nextMap.size === 0 ? EMPTY_TREE : buildSessionTree(sessionId, nextMap)
  const treeChanged = prevTree !== nextTree
  if (nextMap.size === 0) {
    treeCacheBySession.delete(sessionId)
    treeNodesBySession.delete(sessionId)
  } else if (treeChanged) {
    treeCacheBySession.set(sessionId, nextTree)
  }

  const nextActiveRuns = computeSessionActiveRuns(nextMap)
  const prevActiveRuns = activeRunsCacheBySession.get(sessionId) ?? EMPTY_RUNS
  const activeRunsChanged = !areRunListsEqual(prevActiveRuns, nextActiveRuns)
  if (nextActiveRuns.length === 0) {
    activeRunsCacheBySession.delete(sessionId)
  } else if (activeRunsChanged) {
    activeRunsCacheBySession.set(sessionId, nextActiveRuns)
  }

  rebuildBubbledApprovalsForSession(sessionId)
  updateAwaitingApprovalSession(sessionId)

  if (summaryChanged) {
    emitKeyed(sessionSummaryListeners, sessionId)
  }
  if (treeChanged) {
    emitKeyed(sessionTreeListeners, sessionId)
  }
  if (activeRunsChanged) {
    emitKeyed(sessionActiveRunsListeners, sessionId)
  }
  for (const key of affectedToolCallKeys) {
    emitKeyed(toolCallListeners, key)
  }
  for (const runId of changedRunIds) {
    const previousRun = previousMap?.get(runId)
    const run = nextMap.get(runId)
    if (run) {
      const hadDetail = Boolean(getSubagentDetail(sessionId, runId))
      syncRunDetail(sessionId, run, previousRun)
      if (!hadDetail) {
        const prevActivity = getFallbackLiveActivity(previousRun ?? null)
        const nextActivity = getFallbackLiveActivity(run)
        if (!areLiveActivitiesEqual(prevActivity, nextActivity)) {
          emitKeyed(detailActivityListeners, runId)
        }
        if (prevActivity.tailPreview !== nextActivity.tailPreview) {
          emitKeyed(detailTailPreviewListeners, runId)
        }
      }
    } else {
      invalidateWorktreeRequests(runId)
      if (!getSubagentDetail(sessionId, runId)) {
        const prevActivity = getFallbackLiveActivity(previousRun ?? null)
        if (!areLiveActivitiesEqual(prevActivity, EMPTY_SUBAGENT_LIVE_ACTIVITY)) {
          emitKeyed(detailActivityListeners, runId)
        }
        if (prevActivity.tailPreview !== EMPTY_SUBAGENT_LIVE_ACTIVITY.tailPreview) {
          emitKeyed(detailTailPreviewListeners, runId)
        }
      }
    }
    emitKeyed(runListeners, runKey(sessionId, runId))
  }
}

function upsertRunRecord(sessionId: string, run: SubagentRunRecord): void {
  const previousMap = runsBySession.get(sessionId)
  const nextMap = new Map(previousMap)
  nextMap.set(run.runId, run)
  commitSessionRuns(sessionId, nextMap, new Set([run.runId]))
}

/** Pure reducer applying coalesced main-process `agents:event` frames to store state. */
function applySubagentEvent(event: SubagentIpcEvent): void {
  switch (event.type) {
    case 'subagent.upsert': {
      upsertRunRecord(event.sessionId, event.run)
      return
    }
    case 'subagent.event': {
      const hydrated = detailForRun(event.sessionId, event.event.runId)
      let seenIds = detailEventIdsByRunId.get(event.event.runId)
      if (!seenIds) {
        seenIds = new Set(hydrated.events.map((existing) => existing.id))
        detailEventIdsByRunId.set(event.event.runId, seenIds)
      }
      if (seenIds.has(event.event.id)) return
      const appended = [...hydrated.events, event.event]
      let bounded: SubagentEventRecord[]
      if (appended.length > MAX_DETAIL_EVENTS) {
        const dropCount = appended.length - MAX_DETAIL_EVENTS
        for (let index = 0; index < dropCount; index += 1) {
          seenIds.delete(appended[index].id)
        }
        bounded = appended.slice(dropCount)
      } else {
        bounded = appended
      }
      seenIds.add(event.event.id)
      const nextEvents = Object.freeze(bounded)
      const nextThinking = isThinking(hydrated.run, nextEvents, hydrated.deltas)
      setDetailEntryLru(
        event.event.runId,
        Object.freeze({
          ...hydrated,
          thinking: nextThinking,
          events: nextEvents,
          liveActivity: computeSubagentLiveActivity(
            hydrated.run,
            nextEvents,
            hydrated.deltas,
            nextThinking
          )
        })
      )
      return
    }
    case 'subagent.delta': {
      bufferSubagentDelta(
        event.sessionId,
        event.subagentRunId,
        event.stream,
        event.delta,
        event.step,
        event.timestamp,
        event.toolCallId
      )
      return
    }
    case 'subagent.removed': {
      const previousMap = runsBySession.get(event.sessionId)
      if (previousMap?.has(event.subagentRunId)) {
        const nextMap = new Map(previousMap)
        nextMap.delete(event.subagentRunId)
        commitSessionRuns(event.sessionId, nextMap, new Set([event.subagentRunId]))
      }
      const hadDirtyDelta = dirtyDeltasByRunId.delete(event.subagentRunId)
      pendingDeltaNotifyRunIds.delete(event.subagentRunId)
      pendingDetailMetaNotifyRunIds.delete(event.subagentRunId)
      pendingDeltaStreamNotifyRunIds.delete(event.subagentRunId)
      pendingActivityNotifyRunIds.delete(event.subagentRunId)
      pendingTailPreviewNotifyRunIds.delete(event.subagentRunId)
      detailEventIdsByRunId.delete(event.subagentRunId)
      detailMetaByRunId.delete(event.subagentRunId)
      const removedHeadline = headlineActivityByRunId.get(event.subagentRunId)
      headlineActivityByRunId.delete(event.subagentRunId)
      const removedDetail = detailsByRunId.get(event.subagentRunId)
      if (detailsByRunId.delete(event.subagentRunId) || hadDirtyDelta) {
        emitKeyed(detailListeners, event.subagentRunId)
        emitKeyed(detailMetaListeners, event.subagentRunId)
        emitKeyed(detailDeltaListeners, event.subagentRunId)
        emitKeyed(detailEventsListeners, event.subagentRunId)
        emitKeyed(detailThinkingListeners, event.subagentRunId)
        if (
          removedDetail &&
          !areLiveActivitiesEqual(
            removedHeadline ?? removedDetail.liveActivity,
            EMPTY_SUBAGENT_LIVE_ACTIVITY
          )
        ) {
          emitKeyed(detailActivityListeners, event.subagentRunId)
        }
        if (removedDetail && removedDetail.liveActivity.tailPreview !== null) {
          emitKeyed(detailTailPreviewListeners, event.subagentRunId)
        }
      }
      if (selectedRunIdBySession.get(event.sessionId) === event.subagentRunId) {
        selectedRunIdBySession.set(event.sessionId, null)
        emitKeyed(selectedRunListeners, event.sessionId)
      }
      return
    }
  }
}

/** Synchronizes live pending tool approvals from the active turn into bubbled subagent approvals. */
function syncBubbledSubagentApprovals(
  sessionId: string,
  permissions: readonly ToolPermissionData[]
): void {
  const filtered = permissions.filter(
    (permission) => permission.state === 'pending' && Boolean(permission.sourceSubagent)
  )
  if (filtered.length === 0) {
    livePermissionsBySession.delete(sessionId)
  } else {
    livePermissionsBySession.set(sessionId, Object.freeze([...filtered]))
  }
  rebuildBubbledApprovalsForSession(sessionId)
  updateAwaitingApprovalSession(sessionId)
}

/** Subscribes once to main-process `agents.onEvent` push frames (mounted in `App.tsx`). */
function useSubagentEventSync(enabled = true): void {
  useIpcEvent(getDesktopApi()?.agents?.onEvent, applySubagentEvent, enabled)
}

/** Loads all live and persisted subagent runs for a session with in-flight deduplication. */
function loadSessionSubagents(sessionId: string): Promise<readonly SubagentRunRecord[]> {
  const listRunsApi = getDesktopApi()?.agents?.listRuns
  if (!listRunsApi) {
    const existing = runsBySession.get(sessionId)
    return Promise.resolve(existing ? [...existing.values()] : EMPTY_RUNS)
  }

  const inFlight = inFlightListBySession.get(sessionId)
  if (inFlight) return inFlight

  const before = runsBySession.get(sessionId)
  const request = listRunsApi({ sessionId })
    .then((runs) => {
      const previousMap = runsBySession.get(sessionId)
      const nextMap = new Map<string, SubagentRunRecord>()
      const changedRunIds = new Set<string>()
      if (previousMap) {
        for (const runId of previousMap.keys()) {
          changedRunIds.add(runId)
        }
      }
      for (const run of runs) {
        if (before?.has(run.runId) && !previousMap?.has(run.runId)) continue
        nextMap.set(run.runId, run)
        changedRunIds.add(run.runId)
      }
      // The list may predate a newly started worker, a terminal snapshot or removal.
      for (const [id, current] of previousMap ?? []) {
        const snapshot = nextMap.get(id)
        if (current !== before?.get(id) && (!snapshot || current.updatedAt >= snapshot.updatedAt))
          nextMap.set(id, current)
      }
      commitSessionRuns(sessionId, nextMap, changedRunIds)
      // A reloaded window can miss the original question. Fetch only blocked workers
      // and reuse the normal checkpoint request if the inspector is already open.
      for (const run of nextMap.values()) {
        if (run.state !== 'waiting_parent' && run.state !== 'needs_decision') continue
        const previous = previousMap?.get(run.runId)
        void hydrateSubagentDetail(sessionId, run.runId, {
          force: previous?.state !== run.state || previous.updatedAt !== run.updatedAt
        })
      }
      return [...nextMap.values()]
    })
    .finally(() => {
      if (inFlightListBySession.get(sessionId) === request) {
        inFlightListBySession.delete(sessionId)
      }
    })

  inFlightListBySession.set(sessionId, request)
  return request
}

/** Hydrates full milestone events and resumable history metadata for one subagent worker. */
function hydrateSubagentDetail(
  sessionId: string,
  runId: string,
  options?: { readonly force?: boolean; readonly eventLimit?: number }
): Promise<SubagentDetailEntry | null> {
  const getDetailApi = getDesktopApi()?.agents?.getRunDetail
  const existing = getSubagentDetail(sessionId, runId)
  if (!getDetailApi) return Promise.resolve(existing)
  if (!options?.force && existing?.loaded && !existing.error) {
    setDetailEntryLru(runId, existing)
    return Promise.resolve(existing)
  }

  const inFlight = inFlightDetailByRunId.get(runId)
  if (inFlight) return inFlight

  const cachedRun = runsBySession.get(sessionId)?.get(runId) ?? existing?.run ?? null
  const pendingEntry: SubagentDetailEntry = Object.freeze({
    ...(existing ?? detailForRun(sessionId, runId)),
    run: cachedRun,
    loading: true,
    error: null
  })
  setDetailEntryLru(runId, pendingEntry)

  const payload: AgentsGetRunDetailRequest = { sessionId, runId }
  if (options?.eventLimit !== undefined) {
    payload.eventLimit = options.eventLimit
  }

  // A terminal snapshot can arrive while the previous checkpoint is loading. Share the
  // request, but re-read if it missed a transition that happened during that read.
  const readCheckpoint = async () => {
    let before = cachedRun
    while (true) {
      const response = await getDetailApi(payload)
      const current = runsBySession.get(sessionId)?.get(runId)
      if (
        !current ||
        current === before ||
        current.updatedAt < response.run.updatedAt ||
        (current.state === response.run.state &&
          current.budget.stepsUsed === response.run.budget.stepsUsed)
      ) {
        return response
      }
      before = current
    }
  }
  const request = readCheckpoint()
    .then(
      (response) => {
        const current = runsBySession.get(sessionId)?.get(runId)
        if (!current && !getSubagentDetail(sessionId, runId)) return null
        const run = current && current.updatedAt > response.run.updatedAt ? current : response.run
        if (run === response.run) upsertRunRecord(sessionId, run)
        const latest = getSubagentDetail(sessionId, runId)
        const deltas = latest?.deltas ?? EMPTY_DELTAS
        const tail = response.transcript?.at(-1)
        const output = deltas.text + deltas.output
        // Stream steps count previously completed requests. A delta can also belong to
        // the next request, even if the last known step number has not advanced yet.
        const replayed =
          response.transcript?.length &&
          deltas.updatedAt <= response.run.updatedAt &&
          (deltas.lastStep < response.run.budget.stepsUsed ||
            (deltas.lastStep === response.run.budget.stepsUsed &&
              tail?.kind === 'text' &&
              tail.text === output &&
              response.transcript.length > (latest?.transcript?.length ?? 0)))
        const events = mergeDetailEvents(response.events, latest?.events ?? EMPTY_EVENTS)
        detailEventIdsByRunId.set(runId, new Set(events.map((event) => event.id)))
        const nextDeltas = replayed ? EMPTY_DELTAS : deltas
        const nextThinking = isThinking(run, events, deltas)
        const nextEntry: SubagentDetailEntry = Object.freeze({
          sessionId,
          runId,
          run,
          events,
          thinking: nextThinking,
          transcript: response.transcript,
          deltas: nextDeltas,
          liveActivity: computeSubagentLiveActivity(run, events, nextDeltas, nextThinking),
          hydratedStepsUsed: response.run.budget.stepsUsed,
          settledDeltasFallback: undefined,
          hasHistory: response.hasHistory,
          resumeUnavailableReason: response.resumeUnavailableReason,
          loading: false,
          loaded: true,
          error: null,
          worktreeDiff: latest?.worktreeDiff ?? null,
          worktreeDiffLoading: latest?.worktreeDiffLoading ?? false,
          worktreeDiffError: latest?.worktreeDiffError ?? null
        })
        setDetailEntryLru(runId, nextEntry)
        return nextEntry
      },
      (cause: Error | string) => {
        const latest = detailsByRunId.get(runId) ?? pendingEntry
        const message =
          cause instanceof Error ? cause.message : 'Could not load subagent details. Try again.'
        const failedEntry: SubagentDetailEntry = Object.freeze({
          ...latest,
          loading: false,
          error: message
        })
        setDetailEntryLru(runId, failedEntry)
        return failedEntry
      }
    )
    .finally(() => {
      if (inFlightDetailByRunId.get(runId) === request) {
        inFlightDetailByRunId.delete(runId)
      }
    })

  inFlightDetailByRunId.set(runId, request)
  return request
}

/** Selects the active subagent worker to inspect in the right sidebar for `sessionId`. */
function selectSubagent(sessionId: string, runId: string | null): void {
  const current = selectedRunIdBySession.get(sessionId) ?? null
  if (current === runId) return
  if (runId === null) {
    selectedRunIdBySession.delete(sessionId)
  } else {
    selectedRunIdBySession.set(sessionId, runId)
  }
  emitKeyed(selectedRunListeners, sessionId)
}

// A push or a cancellation can settle the worker before its message receipt arrives.
function reconcileMessageReceipt(
  sessionId: string,
  previous: SubagentRunRecord | null,
  response: AgentsSteerResponse
): AgentsSteerResponse {
  const current = getSubagentRun(sessionId, response.runId)
  if (current !== previous) {
    if (!current) return response
    if (!response.run || current.updatedAt >= response.run.updatedAt) {
      return { ...response, run: current, state: current.state }
    }
  }
  if (response.run) upsertRunRecord(sessionId, response.run)
  return response
}

/** Steers a running subagent mid-run with a new instruction. */
async function steerSubagent(
  sessionId: string,
  runId: string,
  message: string,
  replyTo?: string,
  assignmentId?: string
): Promise<AgentsSteerResponse> {
  const steerApi = getDesktopApi()?.agents?.steer
  if (!steerApi) {
    throw new Error('Subagent steering is unavailable.')
  }
  const previous = getSubagentRun(sessionId, runId)
  const response = await steerApi({
    sessionId,
    runId,
    message,
    ...(replyTo && { replyTo }),
    ...(assignmentId && { assignmentId })
  })
  return reconcileMessageReceipt(sessionId, previous, response)
}

/** Requests a graceful tool-free wrap-up synthesis turn on a running subagent. */
async function wrapUpSubagent(
  sessionId: string,
  runId: string,
  reason?: string
): Promise<AgentsStopResponse> {
  const wrapUpApi = getDesktopApi()?.agents?.wrapUp
  if (!wrapUpApi) {
    throw new Error('Subagent wrap-up is unavailable.')
  }
  const request: AgentsWrapUpRequest = { sessionId, runId }
  if (reason !== undefined) request.reason = reason
  const previous = getSubagentRun(sessionId, runId)
  const response = await wrapUpApi(request)
  const existing = getSubagentRun(sessionId, runId)
  // The same worker can be cancelled or resumed while the previous report is pending.
  if (
    existing &&
    (!isRunActive(existing.state) ||
      (previous?.startedAt !== undefined && existing.startedAt !== previous.startedAt))
  ) {
    return { ...response, state: existing.state, summary: existing.summary }
  }
  if (existing && existing.state !== response.state) {
    upsertRunRecord(sessionId, {
      ...existing,
      state: response.state,
      summary: response.summary ?? existing.summary,
      updatedAt: Date.now()
    })
  }
  return response
}

/** Immediately aborts a running subagent, optionally discarding its worktree. */
async function abortSubagent(
  sessionId: string,
  runId: string,
  options?: { readonly reason?: string; readonly discardWorktree?: boolean }
): Promise<AgentsStopResponse> {
  const abortApi = getDesktopApi()?.agents?.abort
  if (!abortApi) {
    throw new Error('Subagent abort is unavailable.')
  }
  const request: AgentsAbortRequest = { sessionId, runId }
  if (options?.reason !== undefined) request.reason = options.reason
  if (options?.discardWorktree !== undefined) request.discardWorktree = options.discardWorktree
  const response = await abortApi(request)
  const existing = runsBySession.get(sessionId)?.get(runId)
  if (existing) {
    const nextWorktree =
      response.worktreeDiscarded && existing.worktree
        ? { ...existing.worktree, state: 'discarded' as const }
        : existing.worktree
    upsertRunRecord(sessionId, {
      ...existing,
      state: response.state,
      summary: response.summary ?? existing.summary,
      worktree: nextWorktree,
      updatedAt: Date.now()
    })
  }
  return response
}

/** Resumes a settled subagent with a follow-up prompt using its persisted history. */
async function resumeSubagent(
  sessionId: string,
  runId: string,
  message: string,
  assignmentId?: string
): Promise<AgentsSteerResponse> {
  const resumeApi = getDesktopApi()?.agents?.resume
  if (!resumeApi) {
    throw new Error('Subagent resume is unavailable.')
  }
  // The dock follows progress over agents:event and must stay available for cancellation.
  const previous = getSubagentRun(sessionId, runId)
  const response = await resumeApi({
    sessionId,
    runId,
    message,
    wait: false,
    ...(assignmentId && { assignmentId })
  })
  return reconcileMessageReceipt(sessionId, previous, response)
}

/** Loads the redacted unified diff for a subagent's isolated worktree with deduplication. */
function loadSubagentWorktreeDiff(
  sessionId: string,
  runId: string,
  filePath?: string
): Promise<AgentsWorktreeDiffResponse | null> {
  const diffApi = getDesktopApi()?.agents?.worktreeDiff
  if (!diffApi) {
    return Promise.resolve(detailsByRunId.get(runId)?.worktreeDiff ?? null)
  }

  const inFlightKey = filePath ? `${runId}\0${filePath}` : runId
  const inFlight = inFlightWorktreeDiffByRunId.get(inFlightKey)
  if (inFlight) return inFlight

  const existing = detailForRun(sessionId, runId)
  const cachedRun = runsBySession.get(sessionId)?.get(runId) ?? existing.run
  const loadingEntry: SubagentDetailEntry = Object.freeze({
    ...existing,
    run: cachedRun,
    worktreeDiffLoading: true,
    worktreeDiffError: null
  })
  setDetailEntryLru(runId, loadingEntry)

  const payload: AgentsWorktreeDiffRequest = { sessionId, runId }
  if (filePath !== undefined) payload.filePath = filePath

  const request = diffApi(payload)
    .then(
      (diff) => {
        if (inFlightWorktreeDiffByRunId.get(inFlightKey) !== request) return null
        const latest = detailsByRunId.get(runId) ?? loadingEntry
        setDetailEntryLru(
          runId,
          Object.freeze({
            ...latest,
            worktreeDiff: diff,
            worktreeDiffLoading: false,
            worktreeDiffError: null
          })
        )
        return diff
      },
      (cause: Error | string) => {
        if (inFlightWorktreeDiffByRunId.get(inFlightKey) !== request) return null
        const latest = detailsByRunId.get(runId) ?? loadingEntry
        const message =
          cause instanceof Error ? cause.message : 'Could not load worktree diff. Try again.'
        setDetailEntryLru(
          runId,
          Object.freeze({
            ...latest,
            worktreeDiffLoading: false,
            worktreeDiffError: message
          })
        )
        return null
      }
    )
    .finally(() => {
      if (inFlightWorktreeDiffByRunId.get(inFlightKey) === request) {
        inFlightWorktreeDiffByRunId.delete(inFlightKey)
      }
    })

  inFlightWorktreeDiffByRunId.set(inFlightKey, request)
  return request
}

/** Executes a transactional merge of a subagent's isolated worktree into the main workspace. */
async function mergeSubagentWorktree(
  sessionId: string,
  runId: string,
  options?: { readonly verifyCommand?: string; readonly requiredChecks?: string[] }
): Promise<AgentsMergeWorktreeResponse> {
  const mergeApi = getDesktopApi()?.agents?.mergeWorktree
  if (!mergeApi) {
    throw new Error('Subagent worktree merge is unavailable.')
  }
  const request: AgentsMergeWorktreeRequest = { sessionId, runId }
  if (options?.verifyCommand !== undefined) request.verifyCommand = options.verifyCommand
  if (options?.requiredChecks !== undefined) request.requiredChecks = options.requiredChecks
  const response = await mergeApi(request)
  upsertRunRecord(sessionId, response.run)
  return response
}

/** Discards a subagent's isolated worktree without modifying the main workspace. */
async function discardSubagentWorktree(
  sessionId: string,
  runId: string,
  reason?: string
): Promise<AgentsDiscardWorktreeResponse> {
  const discardApi = getDesktopApi()?.agents?.discardWorktree
  if (!discardApi) {
    throw new Error('Subagent worktree discard is unavailable.')
  }
  const request: AgentsDiscardWorktreeRequest = { sessionId, runId }
  if (reason !== undefined) request.reason = reason
  const response = await discardApi(request)
  upsertRunRecord(sessionId, response.run)
  return response
}

function getSessionSubagentSummary(sessionId: string | null | undefined): SubagentSessionSummary {
  if (!sessionId) return EMPTY_SUBAGENT_SUMMARY
  return summaryCacheBySession.get(sessionId) ?? EMPTY_SUBAGENT_SUMMARY
}

function getSessionSubagentTree(sessionId: string | null | undefined): readonly SubagentTreeNode[] {
  if (!sessionId) return EMPTY_TREE
  return treeCacheBySession.get(sessionId) ?? EMPTY_TREE
}

function getSessionActiveSubagents(
  sessionId: string | null | undefined
): readonly SubagentRunRecord[] {
  if (!sessionId) return EMPTY_RUNS
  return activeRunsCacheBySession.get(sessionId) ?? EMPTY_RUNS
}

function getSubagentRun(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentRunRecord | null {
  if (!sessionId || !runId) return null
  return runsBySession.get(sessionId)?.get(runId) ?? null
}

function getSubagentDetail(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailEntry | null {
  if (!sessionId || !runId) return null
  if (dirtyDeltasByRunId.has(runId)) {
    materializeDirtySubagentDelta(runId)
  }
  const entry = detailsByRunId.get(runId)
  if (!entry || entry.sessionId !== sessionId) return null
  return entry
}

function getSubagentDetailMeta(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailMeta | null {
  if (!sessionId || !runId) return null
  if (dirtyDeltasByRunId.has(runId)) {
    materializeDirtySubagentDelta(runId)
  }
  const meta = detailMetaByRunId.get(runId)
  if (!meta || meta.sessionId !== sessionId) return null
  return meta
}

function getSubagentDeltas(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailDeltas {
  return getSubagentDetail(sessionId, runId)?.deltas ?? EMPTY_DELTAS
}

function getSubagentEvents(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): readonly SubagentEventRecord[] {
  return getSubagentDetail(sessionId, runId)?.events ?? EMPTY_EVENTS
}

function getSubagentThinking(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): boolean {
  return Boolean(getSubagentDetail(sessionId, runId)?.thinking)
}

function getSubagentLiveActivity(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentLiveActivity {
  if (!sessionId || !runId) return EMPTY_SUBAGENT_LIVE_ACTIVITY
  const detail = getSubagentDetail(sessionId, runId)
  if (detail) return detail.liveActivity
  return getFallbackLiveActivity(getSubagentRun(sessionId, runId))
}

function getSubagentHeadlineActivity(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentLiveActivity {
  if (!sessionId || !runId) return EMPTY_SUBAGENT_LIVE_ACTIVITY
  const detail = getSubagentDetail(sessionId, runId)
  if (detail) {
    return headlineActivityByRunId.get(runId) ?? detail.liveActivity
  }
  return getFallbackLiveActivity(getSubagentRun(sessionId, runId))
}

function getSubagentTailPreview(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): string | null {
  return getSubagentLiveActivity(sessionId, runId).tailPreview
}

function getSubagentByToolCall(
  sessionId: string | null | undefined,
  toolCallId: string | null | undefined
): SubagentRunRecord | null {
  if (!sessionId || !toolCallId) return null
  const key = toolCallKey(sessionId, toolCallId)
  const runId = runIdByToolCallId.get(key)
  if (!runId) return null
  return runsBySession.get(sessionId)?.get(runId) ?? null
}

function getSubagentsByToolCall(
  sessionId: string | null | undefined,
  toolCallId: string | null | undefined
): readonly SubagentRunRecord[] {
  if (!sessionId || !toolCallId) return EMPTY_RUNS
  return runsByToolCallCache.get(toolCallKey(sessionId, toolCallId)) ?? EMPTY_RUNS
}

function getSelectedSubagentId(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null
  return selectedRunIdBySession.get(sessionId) ?? null
}

function getSessionBubbledApprovals(
  sessionId: string | null | undefined
): readonly BubbledSubagentApproval[] {
  if (!sessionId) return EMPTY_BUBBLED_APPROVALS
  return bubbledApprovalsBySession.get(sessionId) ?? EMPTY_BUBBLED_APPROVALS
}

function getSubagentAwaitingApprovalSessionIds(): ReadonlySet<string> {
  return awaitingApprovalSessionIdsCache
}

function subscribeAwaitingApprovalSessions(listener: () => void): () => void {
  awaitingApprovalSessionListeners.add(listener)
  return () => {
    awaitingApprovalSessionListeners.delete(listener)
  }
}

function useSessionSubagentSummary(sessionId: string | null | undefined): SubagentSessionSummary {
  const key = sessionId || null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(sessionSummaryListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSessionSubagentSummary(key), [key])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSessionSubagentTree(sessionId: string | null | undefined): readonly SubagentTreeNode[] {
  const key = sessionId || null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(sessionTreeListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSessionSubagentTree(key), [key])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes to cached active and attention-needed runs sorted by triage priority. */
function useSessionActiveSubagents(
  sessionId: string | null | undefined
): readonly SubagentRunRecord[] {
  const key = sessionId || null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(sessionActiveRunsListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSessionActiveSubagents(key), [key])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSubagentRun(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentRunRecord | null {
  const key = sessionId && runId ? runKey(sessionId, runId) : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(runListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSubagentRun(sessionId, runId), [sessionId, runId])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSubagentDetail(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailEntry | null {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentDetail(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to detail metadata, milestones, and worktree diff state without re-rendering on streaming deltas. */
function useSubagentDetailMeta(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailMeta | null {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailMetaListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentDetailMeta(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to frame-coalesced streaming deltas for one run. */
function useSubagentDeltas(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentDetailDeltas {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailDeltaListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentDeltas(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to milestone events for one run without re-rendering on streaming deltas. */
function useSubagentEvents(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): readonly SubagentEventRecord[] {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailEventsListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentEvents(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to the thinking flag for one run, ignoring non-flipping streaming deltas. */
function useSubagentThinking(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): boolean {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailThinkingListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentThinking(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to sticky live activity phase and headline for one run, ignoring `tailPreview` churn. */
function useSubagentLiveActivity(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): SubagentLiveActivity {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailActivityListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentHeadlineActivity(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes strictly to the single-line tail preview for one run (e.g. open status popover). */
function useSubagentTailPreview(
  sessionId: string | null | undefined,
  runId: string | null | undefined
): string | null {
  const key = sessionId && runId ? runId : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(detailTailPreviewListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentTailPreview(sessionId, runId),
    [sessionId, runId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Subscribes only to the specific `runIds` requested instead of the entire session subagent tree. */
function useSubagentRunsByIds(
  sessionId: string | null | undefined,
  runIds: readonly string[]
): ReadonlyMap<string, SubagentRunRecord> {
  const idsKey = sessionId && runIds.length > 0 ? runIds.join('\0') : ''
  const stableIds = React.useMemo(
    () => (idsKey ? Array.from(new Set(idsKey.split('\0'))) : []),
    [idsKey]
  )
  const cacheRef = React.useRef<{
    sessionId: string | null | undefined
    idsKey: string
    map: ReadonlyMap<string, SubagentRunRecord>
  }>({ sessionId: null, idsKey: '', map: EMPTY_RUN_MAP })

  const subscribe = React.useCallback(
    (listener: () => void) => {
      if (!sessionId || stableIds.length === 0) return () => undefined
      const unsubscribes = stableIds.map((id) =>
        subscribeKeyed(runListeners, runKey(sessionId, id), listener)
      )
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
    },
    [sessionId, stableIds]
  )

  const getSnapshot = React.useCallback((): ReadonlyMap<string, SubagentRunRecord> => {
    if (!sessionId || stableIds.length === 0) return EMPTY_RUN_MAP
    const cached = cacheRef.current
    if (cached.sessionId === sessionId && cached.idsKey === idsKey) {
      let unchanged = true
      for (const id of stableIds) {
        const current = getSubagentRun(sessionId, id)
        const previous = cached.map.get(id) ?? null
        if (current !== previous) {
          unchanged = false
          break
        }
      }
      if (unchanged) return cached.map
    }

    const next = new Map<string, SubagentRunRecord>()
    for (const id of stableIds) {
      const run = getSubagentRun(sessionId, id)
      if (run) next.set(id, run)
    }
    const stabilized = next.size === 0 ? EMPTY_RUN_MAP : next
    cacheRef.current = { sessionId, idsKey, map: stabilized }
    return stabilized
  }, [idsKey, sessionId, stableIds])

  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSubagentByToolCall(
  sessionId: string | null | undefined,
  toolCallId: string | null | undefined
): SubagentRunRecord | null {
  const key = sessionId && toolCallId ? toolCallKey(sessionId, toolCallId) : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(toolCallListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentByToolCall(sessionId, toolCallId),
    [sessionId, toolCallId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSubagentsByToolCall(
  sessionId: string | null | undefined,
  toolCallId: string | null | undefined
): readonly SubagentRunRecord[] {
  const key = sessionId && toolCallId ? toolCallKey(sessionId, toolCallId) : null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(toolCallListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(
    () => getSubagentsByToolCall(sessionId, toolCallId),
    [sessionId, toolCallId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSelectedSubagentId(sessionId: string | null | undefined): string | null {
  const key = sessionId || null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(selectedRunListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSelectedSubagentId(key), [key])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSessionBubbledApprovals(
  sessionId: string | null | undefined
): readonly BubbledSubagentApproval[] {
  const key = sessionId || null
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeKeyed(bubbledApprovalListeners, key, listener),
    [key]
  )
  const getSnapshot = React.useCallback(() => getSessionBubbledApprovals(key), [key])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useSubagentAwaitingApprovalSessionIds(): ReadonlySet<string> {
  return React.useSyncExternalStore(
    subscribeAwaitingApprovalSessions,
    getSubagentAwaitingApprovalSessionIds
  )
}

/** Test-only seam to isolate subagent store state across Vitest cases without vi.mock. */
function resetSubagentStoreForTests(): void {
  deltaNotifyBatcher.cancel()
  dirtyDeltasByRunId.clear()
  pendingDeltaNotifyRunIds.clear()
  pendingDetailMetaNotifyRunIds.clear()
  pendingDeltaStreamNotifyRunIds.clear()
  pendingActivityNotifyRunIds.clear()
  pendingTailPreviewNotifyRunIds.clear()
  runsBySession.clear()
  runIdByToolCallId.clear()
  runIdsByToolCallId.clear()
  runsByToolCallCache.clear()
  detailsByRunId.clear()
  detailMetaByRunId.clear()
  headlineActivityByRunId.clear()
  detailEventIdsByRunId.clear()
  livePermissionsBySession.clear()
  bubbledApprovalsBySession.clear()
  selectedRunIdBySession.clear()
  summaryCacheBySession.clear()
  treeCacheBySession.clear()
  treeNodesBySession.clear()
  activeRunsCacheBySession.clear()
  awaitingApprovalSessionIdsCache = EMPTY_SESSION_ID_SET
  inFlightListBySession.clear()
  inFlightDetailByRunId.clear()
  inFlightWorktreeDiffByRunId.clear()
  sessionSummaryListeners.clear()
  sessionTreeListeners.clear()
  sessionActiveRunsListeners.clear()
  toolCallListeners.clear()
  runListeners.clear()
  detailListeners.clear()
  detailMetaListeners.clear()
  detailDeltaListeners.clear()
  detailEventsListeners.clear()
  detailThinkingListeners.clear()
  detailActivityListeners.clear()
  detailTailPreviewListeners.clear()
  selectedRunListeners.clear()
  bubbledApprovalListeners.clear()
  awaitingApprovalSessionListeners.clear()
}

export {
  abortSubagent,
  applySubagentEvent,
  type BubbledSubagentApproval,
  discardSubagentWorktree,
  EMPTY_SUBAGENT_LIVE_ACTIVITY,
  EMPTY_SUBAGENT_SUMMARY,
  flushSubagentDeltaNotifications,
  formatLiveToolAction,
  getRunTriagePriority,
  getSelectedSubagentId,
  getSessionActiveSubagents,
  getSessionBubbledApprovals,
  getSessionSubagentSummary,
  getSessionSubagentTree,
  getSubagentAwaitingApprovalSessionIds,
  getSubagentByToolCall,
  getSubagentDeltas,
  getSubagentDetail,
  getSubagentDetailMeta,
  getSubagentEvents,
  getSubagentLiveActivity,
  getSubagentRun,
  getSubagentsByToolCall,
  getSubagentTailPreview,
  getSubagentThinking,
  hydrateSubagentDetail,
  isRunActive,
  isRunWaitingMerge,
  loadSessionSubagents,
  loadSubagentWorktreeDiff,
  MAX_HYDRATED_DETAILS,
  MAX_LIVE_TOOL_OUTPUT_ENTRIES,
  MAX_TOOL_DELTA_STREAM_CHARS,
  mergeSubagentWorktree,
  resetSubagentStoreForTests,
  resumeSubagent,
  type SubagentDetailDeltas,
  type SubagentDetailEntry,
  type SubagentDetailMeta,
  type SubagentLiveActivity,
  type SubagentLivePhase,
  type SubagentRecentToolItem,
  type SubagentSessionSummary,
  type SubagentToolLiveOutput,
  type SubagentTreeNode,
  selectSubagent,
  steerSubagent,
  syncBubbledSubagentApprovals,
  useSelectedSubagentId,
  useSessionActiveSubagents,
  useSessionBubbledApprovals,
  useSessionSubagentSummary,
  useSessionSubagentTree,
  useSubagentAwaitingApprovalSessionIds,
  useSubagentByToolCall,
  useSubagentDeltas,
  useSubagentDetail,
  useSubagentDetailMeta,
  useSubagentEventSync,
  useSubagentEvents,
  useSubagentLiveActivity,
  useSubagentRun,
  useSubagentRunsByIds,
  useSubagentsByToolCall,
  useSubagentTailPreview,
  useSubagentThinking,
  wrapUpSubagent
}
