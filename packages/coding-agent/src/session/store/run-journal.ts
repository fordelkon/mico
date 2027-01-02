import type {
  ModelStepAccepted,
  ToolExecutionSettled,
  ToolExecutionStarted
} from '@mico/agent-core'
import type { ChatProviderMessage, ChatProviderToolCallPart } from '@mico/ai-providers'
import {
  type ChatMessage,
  MAX_STEERING_UPDATES,
  RECORD_TASK_PROGRESS,
  type SteeringReceipt,
  type TaskProgress,
  type TurnSteerRequest
} from '@mico/protocol'
import { TaskProgressSchema, TurnSteerRequestSchema } from '@mico/protocol/schemas'
import { toProviderReplayContext } from '../../context/assembly/provider-messages'
import type { ProviderUserMessage } from '../../ports/session-store'
import { replayToolResults } from '../tool-replay'
import type { SessionTreeEntry } from '../tree/types'
import {
  type CompactionBoundary,
  canonicalJson,
  type MessageTreeEntryExtra,
  type ProjectedRunMessage,
  persistTreeEntry,
  type RunRecord,
  type RunReplayProjection,
  requireRun,
  requireTurn,
  type SessionRecord,
  type TurnRecord
} from './types'

function toolKey(index: number, toolCallId: string): string {
  return `${index}:${toolCallId}`
}

function assertAcceptedToolCall(
  run: RunRecord,
  index: number,
  toolCallId: string
): ChatProviderToolCallPart {
  const step = run.modelSteps.get(index)
  const call = step?.assistant.parts.find(
    (part) => part.type === 'tool-call' && part.toolCallId === toolCallId
  )
  if (!call || call.type !== 'tool-call') {
    throw new Error('Tool execution has no accepted call.')
  }
  return call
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
  for (const event of run.timeline) {
    if (event.kind !== 'model_step') {
      messages.push({
        message: { role: 'user', parts: [{ type: 'text', text: event.text }] },
        isSteeringApplied: event.kind === 'steering_applied'
      })
      continue
    }
    const { index, assistant } = event.step
    messages.push({ message: structuredClone(assistant) })
    const toolResults = replayToolResults(assistant, (id) => {
      const key = toolKey(index, id)
      return { started: run.startedTools.has(key), result: run.settledTools.get(key)?.result }
    })
    if (toolResults.length > 0) {
      messages.push({ message: { role: 'tool', parts: structuredClone(toolResults) } })
    }
  }

  if (!run.modelSteps.size && fallbackDisplayAssistant) {
    messages.push({ message: toProviderReplayContext(fallbackDisplayAssistant) })
  }
  return messages
}

function buildRunReplay(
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
    const priorRun = requireRun(session, priorRunId)
    for (const projected of projectRunMessages(priorRun)) {
      messages.push(projected.message)
    }
  }

  return { messages, turnContextEnd }
}

function hasUnknownToolOutcomes(session: SessionRecord, turn: TurnRecord): boolean {
  for (const runId of turn.runIds) {
    const run = requireRun(session, runId)
    for (const startedKey of run.startedTools.keys()) {
      if (!run.settledTools.has(startedKey)) return true
    }
  }
  return false
}

function hasUnretriableLatestRun(session: SessionRecord): boolean {
  const latestRunId = session.orderedRunIds.at(-1)
  if (latestRunId === undefined) return false
  const latestRun = requireRun(session, latestRunId)
  if (latestRun.status !== 'failed') return false
  const turn = requireTurn(session, latestRun.turnId)
  return hasUnknownToolOutcomes(session, turn)
}

function hasUnsettledToolOutcomes(session: SessionRecord): boolean {
  if (session.activeRunId !== null) {
    const activeRun = session.runs.get(session.activeRunId)
    if (activeRun) {
      const turn = session.turns.get(activeRun.turnId)
      if (turn && hasUnknownToolOutcomes(session, turn)) return true
    }
  }
  return hasUnretriableLatestRun(session)
}

function receiveSteering(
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

function applySteering(session: SessionRecord, run: RunRecord, ids: string[]): void {
  const runReceiptSet = new Set(run.steeringReceiptIds)
  const pendingQueue = run.steeringReceiptIds
    .map((id) => session.steeringById.get(id))
    .filter((receipt): receipt is SteeringReceipt => receipt?.status === 'pending')
  let pendingCursor = 0

  // Validate the entire prefix before recording any item, as in the SQLite transaction.
  for (const id of new Set(ids)) {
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
  }
  for (const receipt of pendingQueue.slice(0, pendingCursor)) {
    receipt.status = 'applied'
    run.timeline.push({ kind: 'steering_applied', id: receipt.id, text: receipt.text })
  }
}

function expirePendingSteering(session: SessionRecord, run: RunRecord): void {
  for (const id of run.steeringReceiptIds) {
    const receipt = session.steeringById.get(id)
    if (receipt && receipt.status === 'pending') {
      receipt.status = 'expired'
    }
  }
}

function recordTurnContext(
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

function recordModelStep(run: RunRecord, step: ModelStepAccepted): void {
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
  run.timeline.push({ kind: 'model_step', step: cloned })
}

function recordToolExecutionStarted(run: RunRecord, execution: ToolExecutionStarted): void {
  if (run.status !== 'running') {
    throw new Error('Tool journal cannot be written after the run ended.')
  }
  assertAcceptedToolCall(run, execution.index, execution.toolCallId)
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

function recordToolExecutionSettled(run: RunRecord, execution: ToolExecutionSettled): void {
  if (run.status !== 'running') {
    throw new Error('Tool journal cannot be written after the run ended.')
  }
  const call = assertAcceptedToolCall(run, execution.index, execution.result.toolCallId)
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

function recordContinuationPrompt(run: RunRecord, input: { index: number; text: string }): void {
  if (run.status !== 'running') {
    throw new Error('A continuation cannot be recorded after the run ended.')
  }
  if (!run.modelSteps.has(input.index) || !input.text.trim()) {
    throw new Error('Invalid model step continuation.')
  }
  run.timeline.push({ kind: 'continuation_injected', text: input.text })
}

function appendTreeMessage(
  session: SessionRecord,
  message: ChatProviderMessage,
  extra?: MessageTreeEntryExtra
): string {
  return persistTreeEntry(session, session.tree.appendMessage(message, extra)).id
}

function commitTurnToTree(
  session: SessionRecord,
  turn: TurnRecord,
  completingRun: RunRecord,
  displayAssistant?: ChatMessage
): void {
  if (session.tree.leafId !== turn.baseLeafId) {
    session.tree.branch(turn.baseLeafId)
  }

  appendTreeMessage(session, toProviderReplayContext(turn.userMessage), {
    displayMessage: turn.userMessage,
    requestId: completingRun.requestId
  })

  if (turn.contextMessages) {
    for (const contextMessage of turn.contextMessages) {
      appendTreeMessage(session, contextMessage, { requestId: completingRun.requestId })
    }
  }

  const stepMessages: ProjectedRunMessage[] = []
  for (const runId of turn.runIds) {
    const attemptRun = requireRun(session, runId)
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
    const entryId = appendTreeMessage(session, projected.message, extra)
    if (projected.isSteeringApplied) {
      session.steeringAppliedEntryIds.add(entryId)
    }
  }

  if (lastAssistantIndex === -1 && displayAssistant !== undefined) {
    appendTreeMessage(session, toProviderReplayContext(displayAssistant), {
      displayMessage: displayAssistant,
      requestId: completingRun.requestId
    })
  }
}

function readTaskProgressFromRuns(
  session: SessionRecord,
  runIds: readonly string[]
): TaskProgress | null {
  for (let runIndex = runIds.length - 1; runIndex >= 0; runIndex -= 1) {
    const run = requireRun(session, runIds[runIndex])
    const projected = projectRunMessages(run)
    for (let msgIndex = projected.length - 1; msgIndex >= 0; msgIndex -= 1) {
      const progress = extractLatestTaskProgress(projected[msgIndex].message)
      if (progress !== null) return progress
    }
  }
  return null
}

function readTaskProgressFromBranch(branch: readonly SessionTreeEntry[]): TaskProgress | null {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]
    if (entry.type !== 'message') continue
    const progress = extractLatestTaskProgress(entry.message)
    if (progress !== null) return progress
  }
  return null
}

function readTaskProgress(session: SessionRecord): TaskProgress | null {
  if (session.activeRunId !== null) {
    const activeRun = requireRun(session, session.activeRunId)
    const activeTurn = requireTurn(session, activeRun.turnId)
    const inFlightProgress = readTaskProgressFromRuns(session, activeTurn.runIds)
    if (inFlightProgress !== null) return inFlightProgress
    return readTaskProgressFromBranch(session.tree.getBranch(activeTurn.baseLeafId))
  }
  return readTaskProgressFromBranch(session.tree.getBranch())
}

function readCheckpointTaskProgress(
  session: SessionRecord,
  turn: TurnRecord,
  run: RunRecord,
  boundary: CompactionBoundary | undefined
): TaskProgress | null {
  if (turn.pinnedCheckpointCoverage <= 0 || !boundary || boundary.leafId === null) return null

  // Any handoff or applied steering recorded in an earlier attempt of this turn supersedes
  // the handoff covered by the pinned checkpoint.
  for (const priorRunId of turn.runIds) {
    if (priorRunId === run.id) break
    const priorRun = requireRun(session, priorRunId)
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

export {
  applySteering,
  buildRunReplay,
  commitTurnToTree,
  expirePendingSteering,
  hasUnknownToolOutcomes,
  hasUnretriableLatestRun,
  hasUnsettledToolOutcomes,
  readCheckpointTaskProgress,
  readTaskProgress,
  receiveSteering,
  recordContinuationPrompt,
  recordModelStep,
  recordToolExecutionSettled,
  recordToolExecutionStarted,
  recordTurnContext
}
