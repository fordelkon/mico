import { createHash } from 'node:crypto'
import type {
  AgentStep,
  ModelStepAccepted,
  ToolExecutionSettled,
  ToolExecutionStarted
} from '@mico/agent-core'
import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderToolResultPart,
  JsonValue
} from '@mico/ai-providers'
import * as z from 'zod'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { extractFileOperations, type SerializedFileOperations } from '../context/cut-point'
import {
  type ChatMessage,
  type ExecutionProfileSnapshot,
  MAX_STEERING_UPDATES,
  type SessionSummary,
  type SteeringReceipt,
  type TurnFailure,
  type TurnSteerRequest,
  TurnSteerRequestSchema
} from '../contracts'
import { toProviderReplayContext } from '../conversation/provider-messages'
import type {
  CompactionNoticeReason,
  PendingTurnContext,
  ProviderUserMessage,
  SessionStore,
  TurnRunHandle
} from '../conversation/session-store'
import {
  RECORD_TASK_PROGRESS,
  type TaskProgress,
  TaskProgressSchema
} from '../tools/task-progress-tool'
import { SessionTree } from './session-tree'
import type { CompactionTreeEntry, SessionTreeEntry } from './types'

const DEFAULT_SESSION_TITLE = 'New chat'
const UNKNOWN_TOOL_OUTCOME_MESSAGE =
  'A tool execution outcome is unknown. Inspect the workspace files and command results before starting a new request.'

const JsonValueSchema = z.json()

interface InMemorySessionStoreOptions {
  createId?: () => string
  now?: () => number
}

interface CreateSessionInput {
  id?: string
  title?: string
  cwd?: string | null
  projectId?: string | null
  defaultProfile?: ExecutionProfileSnapshot | null
}

interface CompactionNoticeRecord {
  sessionId: string
  throughSequence: number
  sourceDigest: string
  reason: CompactionNoticeReason
  message: string
  timestamp: number
}

interface AcceptedContextCheckpoint {
  checkpointEventId: string
}

interface RunReplayProjection {
  messages: ChatProviderMessage[]
  turnContextEnd: number
}

interface MessageTreeEntryExtra {
  displayMessage?: ChatMessage
  requestId?: string
}

type RunTimelineEvent =
  | { kind: 'model_step'; index: number; assistant: ChatProviderAssistantMessage }
  | { kind: 'steering_applied'; id: string; text: string }

interface RunRecord {
  id: string
  sessionId: string
  turnId: string
  attempt: number
  requestId: string
  retryRunId?: string
  profile: ExecutionProfileSnapshot
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  failure?: TurnFailure
  finalAssistant?: ChatMessage
  modelSteps: Map<number, ModelStepAccepted>
  agentSteps: Map<number, AgentStep>
  startedTools: Map<string, ToolExecutionStarted>
  settledTools: Map<string, ToolExecutionSettled>
  timeline: RunTimelineEvent[]
  steeringReceiptIds: string[]
  completedSequence?: number
  endLeafId?: string | null
}

interface TurnRecord {
  id: string
  sessionId: string
  ordinal: number
  userMessage: ChatMessage
  contextMessages: ProviderUserMessage[] | undefined
  baseLeafId: string | null
  pinnedCheckpointCoverage: number
  runIds: string[]
}

interface CompactionBoundary {
  sequence: number
  leafId: string | null
  turnId: string
  runId: string
}

interface ProjectedRunMessage {
  message: ChatProviderMessage
  isSteeringApplied?: boolean
}

interface SessionRecord {
  summary: SessionSummary
  tree: SessionTree
  nextSequence: number
  nextTurnOrdinal: number
  activeRunId: string | null
  isCompacting: boolean
  turns: Map<string, TurnRecord>
  runs: Map<string, RunRecord>
  runsByRequestId: Map<string, string>
  orderedRunIds: string[]
  steeringReceipts: SteeringReceipt[]
  steeringById: Map<string, SteeringReceipt>
  steeringAppliedEntryIds: Set<string>
  compactionBoundaries: CompactionBoundary[]
  checkpointCoverageByEntryId: Map<string, number>
  compactionNotices: CompactionNoticeRecord[]
}

function canonicalizeJsonValue(value: JsonValue): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalizeJsonValue).join(',')}]`
  if (value instanceof Object) {
    const keys = Object.keys(value).sort()
    const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJsonValue(value[key])}`)
    return `{${pairs.join(',')}}`
  }
  return JSON.stringify(value)
}

function canonicalJson<T>(value: T): string {
  const jsonValue = JsonValueSchema.parse(JSON.parse(JSON.stringify(value)))
  return canonicalizeJsonValue(jsonValue)
}

function computeSourceDigest(
  throughSequence: number,
  messages: readonly ChatProviderMessage[]
): string {
  return createHash('sha256').update(canonicalJson({ throughSequence, messages })).digest('hex')
}

function toolKey(index: number, toolCallId: string): string {
  return `${index}:${toolCallId}`
}

function extractLatestTaskProgress(message: ChatProviderMessage): TaskProgress | null {
  if (message.role !== 'tool') return null
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index]
    if (part.toolName !== RECORD_TASK_PROGRESS || part.isError) continue
    try {
      const parsed = TaskProgressSchema.safeParse(JSON.parse(part.output))
      if (parsed.success) return parsed.data
    } catch {
      // Malformed tool output does not update saved task progress.
    }
  }
  return null
}

function projectRunMessages(
  run: RunRecord,
  fallbackDisplayAssistant?: ChatMessage
): ProjectedRunMessage[] {
  const messages: ProjectedRunMessage[] = []
  const hasModelSteps = run.timeline.some((event) => event.kind === 'model_step')

  if (hasModelSteps) {
    for (const event of run.timeline) {
      if (event.kind === 'steering_applied') {
        messages.push({
          message: { role: 'user', parts: [{ type: 'text', text: event.text }] },
          isSteeringApplied: true
        })
        continue
      }
      const { index, assistant } = event
      messages.push({ message: structuredClone(assistant) })

      const toolResults: ChatProviderToolResultPart[] = []
      const agentStep = run.agentSteps.get(index)
      for (const part of assistant.parts) {
        if (part.type !== 'tool-call') continue
        const key = toolKey(index, part.toolCallId)
        const settled = run.settledTools.get(key)
        if (settled) {
          toolResults.push(structuredClone(settled.result))
          continue
        }
        const agentResult = agentStep?.toolResults.find(
          (result) => result.toolCallId === part.toolCallId
        )
        if (agentResult) {
          toolResults.push(structuredClone(agentResult))
          continue
        }
        if (run.startedTools.has(key)) {
          toolResults.push({
            type: 'tool-result',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output:
              'Tool execution outcome is unknown. Inspect the workspace before starting a new request.',
            isError: true
          })
          continue
        }
        toolResults.push({
          type: 'tool-result',
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          output:
            'This tool call was not executed because the run ended before execution started. Review the request and submit it again if needed.',
          isError: true
        })
      }

      if (toolResults.length > 0) {
        messages.push({ message: { role: 'tool', parts: toolResults } })
      }
      if (agentStep?.continuationPrompt) {
        messages.push({
          message: {
            role: 'user',
            parts: [{ type: 'text', text: agentStep.continuationPrompt }]
          }
        })
      }
    }
    return messages
  }

  if (run.agentSteps.size > 0) {
    const sorted = [...run.agentSteps.values()].sort((a, b) => a.index - b.index)
    for (const step of sorted) {
      messages.push({ message: structuredClone(step.assistant) })
      if (step.toolResults.length > 0) {
        messages.push({ message: { role: 'tool', parts: structuredClone(step.toolResults) } })
      }
      if (step.continuationPrompt) {
        messages.push({
          message: {
            role: 'user',
            parts: [{ type: 'text', text: step.continuationPrompt }]
          }
        })
      }
    }
    return messages
  }

  if (fallbackDisplayAssistant) {
    messages.push({ message: toProviderReplayContext(fallbackDisplayAssistant) })
  }
  return messages
}

function cloneSummary(summary: SessionSummary): SessionSummary {
  return {
    id: summary.id,
    title: summary.title,
    projectId: summary.projectId ?? null,
    cwd: summary.cwd ?? null,
    defaultProfile: summary.defaultProfile ? { ...summary.defaultProfile } : null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    lastActivityAt: summary.lastActivityAt
  }
}

class InMemorySessionStore implements SessionStore {
  private readonly createId: () => string
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(options: InMemorySessionStoreOptions = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID())
    this.now = options.now ?? (() => Date.now())
  }

  createSession(input: CreateSessionInput = {}): SessionSummary {
    const id = input.id ?? this.createId()
    if (this.sessions.has(id)) {
      throw new Error(`Session already exists: ${id}`)
    }
    const createdAt = this.now()
    const title = input.title ?? DEFAULT_SESSION_TITLE
    const cwd = input.cwd ?? null
    const projectId = input.projectId ?? null
    const defaultProfile = input.defaultProfile ? { ...input.defaultProfile } : null

    const summary: SessionSummary = {
      id,
      title,
      projectId,
      cwd,
      defaultProfile,
      createdAt,
      updatedAt: createdAt,
      lastActivityAt: createdAt
    }

    const tree = new SessionTree({
      id,
      cwd,
      title,
      createdAt,
      createId: this.createId,
      now: this.now
    })

    this.sessions.set(id, {
      summary,
      tree,
      nextSequence: 0,
      nextTurnOrdinal: 0,
      activeRunId: null,
      isCompacting: false,
      turns: new Map(),
      runs: new Map(),
      runsByRequestId: new Map(),
      orderedRunIds: [],
      steeringReceipts: [],
      steeringById: new Map(),
      steeringAppliedEntryIds: new Set(),
      compactionBoundaries: [],
      checkpointCoverageByEntryId: new Map(),
      compactionNotices: []
    })

    return cloneSummary(summary)
  }

  getTree(sessionId: string): SessionTree {
    return this.requireSession(sessionId).tree
  }

  getDisplayMessages(sessionId: string): ChatMessage[] {
    const session = this.requireSession(sessionId)
    const messages: ChatMessage[] = []
    for (const entry of session.tree.getBranch()) {
      if (entry.type === 'message' && entry.displayMessage !== undefined) {
        messages.push(structuredClone(entry.displayMessage))
      }
    }
    return messages
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.summary.lastActivityAt - a.summary.lastActivityAt)
      .map((session) => cloneSummary(session.summary))
  }

  branchSession(sessionId: string, entryId: string | null): void {
    const session = this.requireSession(sessionId)
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (session.isCompacting) {
      throw new Error('A summary is running for this session.')
    }
    session.tree.branch(entryId)
    session.summary.updatedAt = this.now()
  }

  getSteeringReceipts(sessionId: string): SteeringReceipt[] {
    return this.requireSession(sessionId).steeringReceipts.map((receipt) => ({ ...receipt }))
  }

  getCompactionNotices(sessionId: string): CompactionNoticeRecord[] {
    return this.requireSession(sessionId).compactionNotices.map((notice) => ({ ...notice }))
  }

  readTaskProgress(sessionId: string): TaskProgress | null {
    const session = this.requireSession(sessionId)
    if (session.activeRunId !== null) {
      const activeRun = this.requireRun(session, session.activeRunId)
      const activeTurn = this.requireTurn(session, activeRun.turnId)
      const inFlightProgress = this.readTaskProgressFromRuns(session, activeTurn.runIds)
      if (inFlightProgress !== null) return inFlightProgress
      return this.readTaskProgressFromBranch(session.tree.getBranch(activeTurn.baseLeafId))
    }
    return this.readTaskProgressFromBranch(session.tree.getBranch())
  }

  previewTurn(sessionId: string, requestId: string, userMessage: ChatMessage): PendingTurnContext {
    const session = this.requireSession(sessionId)
    const existingRunId = session.runsByRequestId.get(requestId)
    if (existingRunId !== undefined) {
      const existingRun = this.requireRun(session, existingRunId)
      const turn = this.requireTurn(session, existingRun.turnId)
      const replay = this.buildRunReplay(session, turn, existingRun)
      return {
        cwd: session.summary.cwd ?? null,
        projectId: session.summary.projectId ?? null,
        replayMessages: replay.messages,
        contextMessages: turn.contextMessages ? structuredClone(turn.contextMessages) : undefined,
        existing: true,
        profile: { ...existingRun.profile }
      }
    }

    return {
      cwd: session.summary.cwd ?? null,
      projectId: session.summary.projectId ?? null,
      replayMessages: [...session.tree.buildReplayMessages(), toProviderReplayContext(userMessage)],
      contextMessages: undefined,
      existing: false,
      profile: undefined
    }
  }

  beginTurn(input: {
    sessionId: string
    requestId: string
    userMessage: ChatMessage
    profile: ExecutionProfileSnapshot
    retry: boolean
    retryRunId?: string
  }): TurnRunHandle {
    const session = this.requireSession(input.sessionId)
    if (session.isCompacting) {
      throw new Error(
        'A summary is running for this session. Wait for it to finish or cancel it before sending.'
      )
    }

    const run =
      input.retry || input.retryRunId !== undefined
        ? this.startRetryRun(session, input.requestId, input.userMessage, input.retryRunId)
        : this.startNewRun(session, input.requestId, input.userMessage, input.profile)

    const turn = this.requireTurn(session, run.turnId)
    const replay = this.buildRunReplay(session, turn, run)
    const cwd = session.summary.cwd ?? null
    const projectId = session.summary.projectId ?? null
    const checkpointTaskProgress =
      cwd !== null && turn.pinnedCheckpointCoverage > 0
        ? this.readCheckpointTaskProgress(session, turn, run)
        : null

    return {
      cwd,
      projectId,
      replayMessages: replay.messages,
      contextMessages: turn.contextMessages ? structuredClone(turn.contextMessages) : undefined,
      turnContextEnd: replay.turnContextEnd,
      profile: { ...run.profile },
      checkpointTaskProgress,
      shouldGenerateTitle: turn.ordinal === 1 && session.summary.title === DEFAULT_SESSION_TITLE,
      steering: {
        receive: (request) => this.receiveSteering(session, run, turn, request),
        apply: (ids) => this.applySteering(session, run, ids)
      },
      recordModelStep: (step) => this.recordModelStep(run, step),
      recordToolExecutionStarted: (execution) => this.recordToolExecutionStarted(run, execution),
      recordToolExecutionSettled: (execution) => this.recordToolExecutionSettled(run, execution),
      recordContext: (messages) => this.recordTurnContext(turn, run, messages),
      recordStep: (step) => this.recordAgentStep(run, step),
      complete: (assistant) => this.completeRun(session, turn, run, assistant),
      fail: (failure, assistant) => this.failRun(session, run, failure, assistant),
      cancel: (assistant) => this.cancelRun(session, turn, run, assistant)
    }
  }

  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot {
    const session = this.requireSession(sessionId)
    return { ...this.assertRetrySource(session, retryRunId).profile }
  }

  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null {
    const profile = this.requireSession(sessionId).summary.defaultProfile
    return profile ? { ...profile } : null
  }

  updateDefaultProfile(sessionId: string, profile: ExecutionProfileSnapshot): void {
    const session = this.requireSession(sessionId)
    session.summary.defaultProfile = { ...profile }
    session.summary.updatedAt = this.now()
  }

  updateDefaultProfileIfCurrent(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): void {
    const session = this.requireSession(sessionId)
    if (canonicalJson(session.summary.defaultProfile) !== canonicalJson(expected)) return
    session.summary.defaultProfile = { ...profile }
    session.summary.updatedAt = this.now()
  }

  renameSessionIfCurrentTitle(
    sessionId: string,
    currentTitle: string,
    title: string
  ): SessionSummary | null {
    const session = this.requireSession(sessionId)
    if (session.summary.title !== currentTitle) return null
    session.summary.title = title
    session.summary.updatedAt = this.now()
    return cloneSummary(session.summary)
  }

  beginCompaction(sessionId: string): void {
    const session = this.requireSession(sessionId)
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (session.isCompacting) {
      throw new Error('A summary is already running for this session.')
    }
    session.isCompacting = true
  }

  endCompaction(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) session.isCompacting = false
  }

  getLatestCheckpointCoverage(sessionId: string): number {
    const session = this.requireSession(sessionId)
    const latest = this.findLatestCompactionOnBranch(session)
    if (!latest) return 0
    return session.checkpointCoverageByEntryId.get(latest.entry.id) ?? 0
  }

  getCompactionSource(
    sessionId: string,
    options?: { beforeSequence: number }
  ): { throughSequence: number; sourceDigest: string; messages: ChatProviderMessage[] } | null {
    const session = this.requireSession(sessionId)
    const branch = session.tree.getBranch()
    const branchIndexById = new Map<string, number>()
    for (let index = 0; index < branch.length; index += 1) {
      branchIndexById.set(branch[index].id, index)
    }

    const latestCompaction = this.findLatestCompactionInPath(branch)
    const latestCoverage = latestCompaction
      ? (session.checkpointCoverageByEntryId.get(latestCompaction.entry.id) ?? 0)
      : 0
    const upperBound = options?.beforeSequence ?? Number.MAX_SAFE_INTEGER

    for (let index = session.compactionBoundaries.length - 1; index >= 0; index -= 1) {
      const boundary = session.compactionBoundaries[index]
      if (boundary.sequence >= upperBound || boundary.sequence < latestCoverage) continue
      if (boundary.leafId === null || !branchIndexById.has(boundary.leafId)) continue

      const messages = this.buildMessagesThroughBoundary(
        session,
        branchIndexById,
        latestCompaction,
        boundary.leafId
      )
      return {
        throughSequence: boundary.sequence,
        sourceDigest: computeSourceDigest(boundary.sequence, messages),
        messages
      }
    }
    return null
  }

  acceptContextCheckpoint(input: {
    sessionId: string
    coverage: { throughSequence: number }
    sourceDigest: string
    summary: string
    trigger: 'manual' | 'auto'
  }): AcceptedContextCheckpoint {
    const session = this.requireSession(input.sessionId)
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (this.hasUnretriableLatestRun(session)) {
      throw new Error(UNKNOWN_TOOL_OUTCOME_MESSAGE)
    }
    if (input.summary.trim().length === 0) {
      throw new Error('Compaction summary must not be empty.')
    }

    const boundary = this.findBoundaryBySequence(session, input.coverage.throughSequence)
    if (!boundary || boundary.leafId === null) {
      throw new Error('Checkpoint boundary does not match a completed turn on the active branch.')
    }

    const branch = session.tree.getBranch()
    const branchIndexById = new Map<string, number>()
    for (let index = 0; index < branch.length; index += 1) {
      branchIndexById.set(branch[index].id, index)
    }
    const boundaryIndex = branchIndexById.get(boundary.leafId)
    if (boundaryIndex === undefined) {
      throw new Error('Checkpoint boundary is not on the active branch.')
    }

    const latestCompaction = this.findLatestCompactionInPath(branch)
    const messages = this.buildMessagesThroughBoundary(
      session,
      branchIndexById,
      latestCompaction,
      boundary.leafId
    )
    const currentDigest = computeSourceDigest(boundary.sequence, messages)
    if (currentDigest !== input.sourceDigest) {
      throw new Error('Checkpoint source digest no longer matches the captured history.')
    }

    let firstKeptEntryId: string | null = null
    for (let index = boundaryIndex + 1; index < branch.length; index += 1) {
      const candidate = branch[index]
      if (candidate.type === 'message' || candidate.type === 'branch_summary') {
        firstKeptEntryId = candidate.id
        break
      }
    }

    const priorOps: SerializedFileOperations | undefined =
      latestCompaction &&
      (latestCompaction.entry.readFiles !== undefined ||
        latestCompaction.entry.modifiedFiles !== undefined)
        ? {
            readFiles: latestCompaction.entry.readFiles ?? [],
            modifiedFiles: latestCompaction.entry.modifiedFiles ?? []
          }
        : undefined
    const fileOps = extractFileOperations(messages, priorOps)

    const compactionInput: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'> = {
      summary: input.summary,
      firstKeptEntryId,
      tokensBefore: estimatePreparedContextTokens(messages).estimatedInputTokens,
      trigger: input.trigger
    }
    if (fileOps.readFiles.length > 0) compactionInput.readFiles = fileOps.readFiles
    if (fileOps.modifiedFiles.length > 0) compactionInput.modifiedFiles = fileOps.modifiedFiles

    const entry = session.tree.appendCompaction(compactionInput)
    session.checkpointCoverageByEntryId.set(entry.id, boundary.sequence)
    session.summary.updatedAt = this.now()

    return { checkpointEventId: entry.id }
  }

  recordCompactionNotice(input: {
    sessionId: string
    coverage: { throughSequence: number }
    sourceDigest: string
    reason: CompactionNoticeReason
    message: string
  }): void {
    const session = this.requireSession(input.sessionId)
    const boundary = this.findBoundaryBySequence(session, input.coverage.throughSequence)
    if (!boundary) {
      throw new Error('Compaction notice boundary does not exist.')
    }
    session.compactionNotices.push({
      sessionId: input.sessionId,
      throughSequence: input.coverage.throughSequence,
      sourceDigest: input.sourceDigest,
      reason: input.reason,
      message: input.message,
      timestamp: this.now()
    })
  }

  private startNewRun(
    session: SessionRecord,
    requestId: string,
    userMessage: ChatMessage,
    profile: ExecutionProfileSnapshot
  ): RunRecord {
    const existingRunId = session.runsByRequestId.get(requestId)
    if (existingRunId !== undefined) {
      const existingRun = this.requireRun(session, existingRunId)
      if (existingRun.attempt !== 1) {
        throw new Error('Request ID was already used to retry an existing turn.')
      }
      const turn = this.requireTurn(session, existingRun.turnId)
      if (
        canonicalJson(turn.userMessage) !== canonicalJson(userMessage) ||
        canonicalJson(existingRun.profile) !== canonicalJson(profile)
      ) {
        throw new Error('Request ID was already used with different turn input.')
      }
      if (existingRun.status !== 'running' || session.activeRunId !== existingRun.id) {
        throw new Error(`Request ID was already used by a ${existingRun.status} run.`)
      }
      return existingRun
    }

    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }

    const turnId = this.createId()
    const runId = this.createId()
    const ordinal = ++session.nextTurnOrdinal
    const pinnedCheckpointCoverage = this.getLatestCheckpointCoverage(session.summary.id)

    const turn: TurnRecord = {
      id: turnId,
      sessionId: session.summary.id,
      ordinal,
      userMessage: structuredClone(userMessage),
      contextMessages: undefined,
      baseLeafId: session.tree.leafId,
      pinnedCheckpointCoverage,
      runIds: [runId]
    }
    const run: RunRecord = {
      id: runId,
      sessionId: session.summary.id,
      turnId,
      attempt: 1,
      requestId,
      profile: { ...profile },
      status: 'running',
      modelSteps: new Map(),
      agentSteps: new Map(),
      startedTools: new Map(),
      settledTools: new Map(),
      timeline: [],
      steeringReceiptIds: []
    }

    session.turns.set(turnId, turn)
    session.runs.set(runId, run)
    session.runsByRequestId.set(requestId, runId)
    session.orderedRunIds.push(runId)
    session.activeRunId = runId
    this.touchSession(session)

    return run
  }

  private startRetryRun(
    session: SessionRecord,
    requestId: string,
    userMessage: ChatMessage,
    retryRunId?: string
  ): RunRecord {
    const existingRunId = session.runsByRequestId.get(requestId)
    if (existingRunId !== undefined) {
      const existingRun = this.requireRun(session, existingRunId)
      if (existingRun.attempt === 1) {
        throw new Error('Request ID was already used to start a new turn.')
      }
      const turn = this.requireTurn(session, existingRun.turnId)
      if (canonicalJson(turn.userMessage) !== canonicalJson(userMessage)) {
        throw new Error('Request ID was already used with a different user message.')
      }
      if (retryRunId !== undefined && existingRun.retryRunId !== retryRunId) {
        throw new Error('Request ID was already used with a different retry source.')
      }
      if (existingRun.status !== 'running' || session.activeRunId !== existingRun.id) {
        throw new Error(`Request ID was already used by a ${existingRun.status} run.`)
      }
      return existingRun
    }

    const failedRun = this.assertRetrySource(session, retryRunId)
    const turn = this.requireTurn(session, failedRun.turnId)
    if (canonicalJson(turn.userMessage) !== canonicalJson(userMessage)) {
      throw new Error('Request ID was already used with a different user message.')
    }

    const runId = this.createId()
    const retryRun: RunRecord = {
      id: runId,
      sessionId: session.summary.id,
      turnId: turn.id,
      attempt: failedRun.attempt + 1,
      requestId,
      retryRunId: failedRun.id,
      profile: { ...failedRun.profile },
      status: 'running',
      modelSteps: new Map(),
      agentSteps: new Map(),
      startedTools: new Map(),
      settledTools: new Map(),
      timeline: [],
      steeringReceiptIds: []
    }

    turn.runIds.push(runId)
    session.runs.set(runId, retryRun)
    session.runsByRequestId.set(requestId, runId)
    session.orderedRunIds.push(runId)
    session.activeRunId = runId
    this.touchSession(session)

    return retryRun
  }

  private assertRetrySource(session: SessionRecord, retryRunId?: string): RunRecord {
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    const latestRunId = session.orderedRunIds.at(-1)
    if (latestRunId === undefined) {
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    }
    const latestRun = this.requireRun(session, latestRunId)
    if (latestRun.status !== 'failed') {
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    }
    if (retryRunId !== undefined && latestRun.id !== retryRunId) {
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    }
    const turn = this.requireTurn(session, latestRun.turnId)
    if (this.hasUnknownToolOutcomes(session, turn)) {
      throw new Error(UNKNOWN_TOOL_OUTCOME_MESSAGE)
    }
    return latestRun
  }

  private hasUnretriableLatestRun(session: SessionRecord): boolean {
    const latestRunId = session.orderedRunIds.at(-1)
    if (latestRunId === undefined) return false
    const latestRun = this.requireRun(session, latestRunId)
    if (latestRun.status !== 'failed') return false
    const turn = this.requireTurn(session, latestRun.turnId)
    return this.hasUnknownToolOutcomes(session, turn)
  }

  private hasUnknownToolOutcomes(session: SessionRecord, turn: TurnRecord): boolean {
    for (const runId of turn.runIds) {
      const run = this.requireRun(session, runId)
      for (const startedKey of run.startedTools.keys()) {
        if (!run.settledTools.has(startedKey)) return true
      }
    }
    return false
  }

  private buildRunReplay(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord
  ): RunReplayProjection {
    const messages = session.tree.buildReplayMessages(turn.baseLeafId)
    messages.push(toProviderReplayContext(turn.userMessage))
    if (turn.contextMessages) {
      messages.push(...structuredClone(turn.contextMessages))
    }
    const turnContextEnd = messages.length

    for (const priorRunId of turn.runIds) {
      if (priorRunId === run.id) break
      const priorRun = this.requireRun(session, priorRunId)
      for (const projected of projectRunMessages(priorRun)) {
        messages.push(projected.message)
      }
    }

    return { messages, turnContextEnd }
  }

  private receiveSteering(
    session: SessionRecord,
    run: RunRecord,
    turn: TurnRecord,
    input: TurnSteerRequest
  ): SteeringReceipt {
    const request = TurnSteerRequestSchema.parse(input)
    if (
      run.status !== 'running' ||
      request.sessionId !== session.summary.id ||
      request.requestId !== run.requestId
    ) {
      throw new Error('This reply is no longer active. Review it before sending again.')
    }

    const existing = session.steeringById.get(request.id)
    if (existing) {
      if (existing.requestId === request.requestId && existing.text === request.text) {
        return { ...existing }
      }
      throw new Error('This update ID is already in use. Review previous updates before resending.')
    }

    if (run.steeringReceiptIds.length >= MAX_STEERING_UPDATES) {
      throw new Error('This reply has reached its update limit. Queue a follow-up instead.')
    }

    const receipt: SteeringReceipt = {
      ...request,
      turnId: turn.id,
      turnOrdinal: turn.ordinal,
      status: 'pending'
    }
    session.steeringReceipts.push(receipt)
    session.steeringById.set(receipt.id, receipt)
    run.steeringReceiptIds.push(receipt.id)
    return { ...receipt }
  }

  private applySteering(session: SessionRecord, run: RunRecord, ids: string[]): void {
    const runReceiptSet = new Set(run.steeringReceiptIds)
    const pendingQueue = run.steeringReceiptIds
      .map((id) => session.steeringById.get(id))
      .filter((receipt): receipt is SteeringReceipt => receipt?.status === 'pending')
    let pendingCursor = 0

    for (const id of ids) {
      if (!runReceiptSet.has(id)) {
        throw new Error('Missing steering receipt for this reply.')
      }
      const receipt = session.steeringById.get(id)
      if (!receipt) {
        throw new Error('Missing steering receipt for this reply.')
      }
      if (receipt.status === 'applied') continue
      if (receipt.status === 'expired') {
        throw new Error('This update already expired before it could be applied.')
      }
      if (pendingQueue[pendingCursor]?.id !== id) {
        throw new Error('The pending updates changed. Review the conversation before continuing.')
      }
      pendingCursor += 1
      receipt.status = 'applied'
      run.timeline.push({ kind: 'steering_applied', id: receipt.id, text: receipt.text })
    }
  }

  private recordTurnContext(
    turn: TurnRecord,
    run: RunRecord,
    messages: ProviderUserMessage[]
  ): void {
    if (turn.contextMessages !== undefined) {
      if (canonicalJson(turn.contextMessages) !== canonicalJson(messages)) {
        throw new Error('Turn context was already accepted with different content.')
      }
      return
    }
    if (run.status !== 'running') {
      throw new Error('Turn context cannot be accepted after the run ended.')
    }
    turn.contextMessages = structuredClone(messages)
  }

  private recordModelStep(run: RunRecord, step: ModelStepAccepted): void {
    if (run.status !== 'running') {
      throw new Error('Tool journal cannot be written after the run ended.')
    }
    if (!Number.isInteger(step.index) || step.index < 1 || step.assistant.role !== 'assistant') {
      throw new Error('Invalid model step.')
    }
    const existing = run.modelSteps.get(step.index)
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(step)) {
        throw new Error('Tool journal identity already has different content.')
      }
      return
    }
    const cloned = structuredClone(step)
    run.modelSteps.set(step.index, cloned)
    run.timeline.push({
      kind: 'model_step',
      index: step.index,
      assistant: structuredClone(step.assistant)
    })
  }

  private recordToolExecutionStarted(run: RunRecord, execution: ToolExecutionStarted): void {
    if (run.status !== 'running') {
      throw new Error('Tool journal cannot be written after the run ended.')
    }
    this.assertAcceptedToolCall(run, execution.index, execution.toolCallId)
    const key = toolKey(execution.index, execution.toolCallId)
    const existing = run.startedTools.get(key)
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(execution)) {
        throw new Error('Tool journal identity already has different content.')
      }
      return
    }
    run.startedTools.set(key, structuredClone(execution))
  }

  private recordToolExecutionSettled(run: RunRecord, execution: ToolExecutionSettled): void {
    if (run.status !== 'running') {
      throw new Error('Tool journal cannot be written after the run ended.')
    }
    const call = this.assertAcceptedToolCall(run, execution.index, execution.result.toolCallId)
    const { result, trace } = execution
    if (
      call.toolName !== result.toolName ||
      trace.toolCallId !== result.toolCallId ||
      trace.toolName !== result.toolName ||
      trace.output !== result.output ||
      trace.isError !== result.isError
    ) {
      throw new Error('Tool settlement does not match the accepted call.')
    }

    const key = toolKey(execution.index, result.toolCallId)
    const existing = run.settledTools.get(key)
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(execution)) {
        throw new Error('Tool journal identity already has different content.')
      }
      return
    }
    run.settledTools.set(key, structuredClone(execution))
  }

  private recordAgentStep(run: RunRecord, step: AgentStep): void {
    if (run.status !== 'running') return
    if (run.agentSteps.has(step.index)) return
    run.agentSteps.set(step.index, structuredClone(step))
  }

  private assertAcceptedToolCall(run: RunRecord, index: number, toolCallId: string) {
    const step = run.modelSteps.get(index)
    const call = step?.assistant.parts.find(
      (part) => part.type === 'tool-call' && part.toolCallId === toolCallId
    )
    if (!call || call.type !== 'tool-call') {
      throw new Error('Tool execution has no accepted call.')
    }
    return call
  }

  private completeRun(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord,
    assistant: ChatMessage
  ): void {
    if (run.status === 'completed') return
    if (run.status !== 'running') {
      throw new Error('Run already has a contradictory terminal state.')
    }
    run.status = 'completed'
    run.finalAssistant = structuredClone(assistant)
    if (session.activeRunId === run.id) session.activeRunId = null
    this.expirePendingSteering(session, run)

    this.commitTurnToTree(session, turn, run, assistant)

    const completedSequence = ++session.nextSequence
    run.completedSequence = completedSequence
    run.endLeafId = session.tree.leafId
    session.compactionBoundaries.push({
      sequence: completedSequence,
      leafId: session.tree.leafId,
      turnId: turn.id,
      runId: run.id
    })
    this.touchSession(session)
  }

  private failRun(
    session: SessionRecord,
    run: RunRecord,
    failure: TurnFailure,
    assistant?: ChatMessage
  ): void {
    if (run.status === 'failed') return
    if (run.status !== 'running') {
      throw new Error('Run already has a contradictory terminal state.')
    }
    run.status = 'failed'
    run.failure = structuredClone(failure)
    if (assistant !== undefined) {
      run.finalAssistant = {
        ...structuredClone(assistant),
        metadata: { completionState: 'stopped' }
      }
    }
    if (session.activeRunId === run.id) session.activeRunId = null
    this.expirePendingSteering(session, run)
    this.touchSession(session)
  }

  private cancelRun(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord,
    assistant?: ChatMessage
  ): void {
    if (run.status === 'cancelled') return
    if (run.status !== 'running') {
      throw new Error('Run already has a contradictory terminal state.')
    }
    run.status = 'cancelled'
    if (assistant !== undefined) {
      run.finalAssistant = structuredClone(assistant)
    }
    if (session.activeRunId === run.id) session.activeRunId = null
    this.expirePendingSteering(session, run)

    this.commitTurnToTree(session, turn, run, assistant)
    run.endLeafId = session.tree.leafId
    this.touchSession(session)
  }

  private commitTurnToTree(
    session: SessionRecord,
    turn: TurnRecord,
    completingRun: RunRecord,
    displayAssistant?: ChatMessage
  ): void {
    if (session.tree.leafId !== turn.baseLeafId) {
      session.tree.branch(turn.baseLeafId)
    }

    session.tree.appendMessage(toProviderReplayContext(turn.userMessage), {
      displayMessage: turn.userMessage,
      requestId: completingRun.requestId
    })

    if (turn.contextMessages) {
      for (const contextMessage of turn.contextMessages) {
        session.tree.appendMessage(contextMessage, { requestId: completingRun.requestId })
      }
    }

    const stepMessages: ProjectedRunMessage[] = []
    for (const runId of turn.runIds) {
      const attemptRun = this.requireRun(session, runId)
      const isFinalAttempt = runId === completingRun.id
      stepMessages.push(
        ...projectRunMessages(attemptRun, isFinalAttempt ? displayAssistant : undefined)
      )
    }

    let lastAssistantIndex = -1
    for (let index = stepMessages.length - 1; index >= 0; index -= 1) {
      if (stepMessages[index].message.role === 'assistant') {
        lastAssistantIndex = index
        break
      }
    }

    for (let index = 0; index < stepMessages.length; index += 1) {
      const projected = stepMessages[index]
      const extra: MessageTreeEntryExtra = {
        requestId: completingRun.requestId
      }
      if (index === lastAssistantIndex && displayAssistant !== undefined) {
        extra.displayMessage = displayAssistant
      }
      const entry = session.tree.appendMessage(projected.message, extra)
      if (projected.isSteeringApplied) {
        session.steeringAppliedEntryIds.add(entry.id)
      }
    }

    if (lastAssistantIndex === -1 && displayAssistant !== undefined) {
      session.tree.appendMessage(toProviderReplayContext(displayAssistant), {
        displayMessage: displayAssistant,
        requestId: completingRun.requestId
      })
    }
  }

  private expirePendingSteering(session: SessionRecord, run: RunRecord): void {
    for (const id of run.steeringReceiptIds) {
      const receipt = session.steeringById.get(id)
      if (receipt && receipt.status === 'pending') {
        receipt.status = 'expired'
      }
    }
  }

  private readTaskProgressFromRuns(
    session: SessionRecord,
    runIds: readonly string[]
  ): TaskProgress | null {
    for (let runIndex = runIds.length - 1; runIndex >= 0; runIndex -= 1) {
      const run = this.requireRun(session, runIds[runIndex])
      const projected = projectRunMessages(run)
      for (let msgIndex = projected.length - 1; msgIndex >= 0; msgIndex -= 1) {
        const progress = extractLatestTaskProgress(projected[msgIndex].message)
        if (progress !== null) return progress
      }
    }
    return null
  }

  private readTaskProgressFromBranch(branch: readonly SessionTreeEntry[]): TaskProgress | null {
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index]
      if (entry.type !== 'message') continue
      const progress = extractLatestTaskProgress(entry.message)
      if (progress !== null) return progress
    }
    return null
  }

  private readCheckpointTaskProgress(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord
  ): TaskProgress | null {
    if (turn.pinnedCheckpointCoverage <= 0) return null
    const boundary = this.findBoundaryBySequence(session, turn.pinnedCheckpointCoverage)
    if (!boundary || boundary.leafId === null) return null

    // Any handoff or applied steering recorded in an earlier attempt of this turn supersedes
    // the handoff covered by the pinned checkpoint.
    for (const priorRunId of turn.runIds) {
      if (priorRunId === run.id) break
      const priorRun = this.requireRun(session, priorRunId)
      for (const projected of projectRunMessages(priorRun)) {
        if (projected.isSteeringApplied || extractLatestTaskProgress(projected.message) !== null) {
          return null
        }
      }
    }

    const branch = session.tree.getBranch(turn.baseLeafId)
    let boundaryIndex = -1
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      if (branch[index].id === boundary.leafId) {
        boundaryIndex = index
        break
      }
    }
    if (boundaryIndex === -1) return null

    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index]
      if (session.steeringAppliedEntryIds.has(entry.id)) {
        return null
      }
      if (entry.type !== 'message') continue
      const progress = extractLatestTaskProgress(entry.message)
      if (progress !== null) {
        return index <= boundaryIndex ? progress : null
      }
    }
    return null
  }

  private findLatestCompactionOnBranch(
    session: SessionRecord
  ): { entry: CompactionTreeEntry; index: number } | null {
    return this.findLatestCompactionInPath(session.tree.getBranch())
  }

  private findLatestCompactionInPath(
    path: readonly SessionTreeEntry[]
  ): { entry: CompactionTreeEntry; index: number } | null {
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const entry = path[index]
      if (entry.type === 'compaction') return { entry, index }
    }
    return null
  }

  private findBoundaryBySequence(
    session: SessionRecord,
    throughSequence: number
  ): CompactionBoundary | undefined {
    for (let index = session.compactionBoundaries.length - 1; index >= 0; index -= 1) {
      const boundary = session.compactionBoundaries[index]
      if (boundary.sequence === throughSequence) return boundary
    }
    return undefined
  }

  private buildMessagesThroughBoundary(
    session: SessionRecord,
    branchIndexById: ReadonlyMap<string, number>,
    latestCompaction: { entry: CompactionTreeEntry; index: number } | null,
    boundaryLeafId: string
  ): ChatProviderMessage[] {
    const boundaryIndex = branchIndexById.get(boundaryLeafId)
    if (boundaryIndex === undefined) return []

    if (!latestCompaction || boundaryIndex > latestCompaction.index) {
      return session.tree.buildReplayMessages(boundaryLeafId)
    }

    // When a prior compaction retained a suffix containing this boundary, slice the canonical
    // replay bindings through boundaryLeafId without resurrecting earlier turns or duplicating
    // SessionTree projection rules.
    const bindings = session.tree.buildReplayBindings()
    const messages: ChatProviderMessage[] = []
    for (const binding of bindings) {
      if (binding.entryId === latestCompaction.entry.id) {
        messages.push(binding.message)
        continue
      }
      const entryIndex = branchIndexById.get(binding.entryId)
      if (entryIndex !== undefined && entryIndex <= boundaryIndex) {
        messages.push(binding.message)
      }
    }
    return messages
  }

  private touchSession(session: SessionRecord): void {
    const timestamp = this.now()
    session.summary.updatedAt = timestamp
    session.summary.lastActivityAt = timestamp
  }

  private requireSession(sessionId: string): SessionRecord {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Session does not exist: ${sessionId}`)
    return session
  }

  private requireTurn(session: SessionRecord, turnId: string): TurnRecord {
    const turn = session.turns.get(turnId)
    if (!turn) throw new Error(`Turn does not exist: ${turnId}`)
    return turn
  }

  private requireRun(session: SessionRecord, runId: string): RunRecord {
    const run = session.runs.get(runId)
    if (!run) throw new Error(`Run does not exist: ${runId}`)
    return run
  }
}

export type { CompactionNoticeRecord, CreateSessionInput, InMemorySessionStoreOptions }
export { InMemorySessionStore }
