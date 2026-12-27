import {
  type JsonObject,
  type JsonValue,
  SUBAGENT_RUN_STATES,
  SUBAGENT_WORKTREE_STATES,
  type SubagentRunState,
  type SubagentWorktreeState
} from '@mico/protocol'
import {
  decodeJsonObject,
  decodeToolOutputText,
  isJsonArray,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readBoolean,
  readEnum,
  readInt,
  readString,
  readStringArray
} from './json-decode'

type SubagentCardToolName = 'SpawnAgent' | 'SendAgent' | 'WaitAgents' | 'StopAgent' | 'DelegateTask'

const SUBAGENT_CARD_TOOL_NAMES = new Set<string>([
  'SpawnAgent',
  'SendAgent',
  'WaitAgents',
  'StopAgent',
  'DelegateTask'
])

type DecodedSubagentEntry = {
  readonly runId?: string
  readonly workerId?: string
  readonly role: string
  readonly title?: string
  readonly task?: string
  readonly state?: SubagentRunState
  readonly status?: string
  readonly summary?: string
  readonly error?: string
  readonly stepsUsed?: number
  readonly totalTokens?: number
  readonly filesChanged?: number
  readonly worktreeState?: SubagentWorktreeState
  readonly delivery?: string
  readonly mode?: string
  readonly messages?: readonly string[]
}

type MutableSubagentEntry = {
  runId?: string
  workerId?: string
  role: string
  title?: string
  task?: string
  state?: SubagentRunState
  status?: string
  summary?: string
  error?: string
  stepsUsed?: number
  totalTokens?: number
  filesChanged?: number
  worktreeState?: SubagentWorktreeState
  delivery?: string
  mode?: string
}

type SpawnInputSpec = {
  role: string
  title?: string
  task?: string
}

type SubagentInputDescription = {
  readonly detail: string | null
  readonly fullDetail?: string
}

type DecodedSubagentTrace = {
  readonly toolName: SubagentCardToolName
  readonly entries: readonly DecodedSubagentEntry[]
  readonly primaryRunId?: string
  readonly targetRunIds: readonly string[]
  readonly timedOut?: boolean
}

type MutableSubagentTrace = {
  toolName: SubagentCardToolName
  entries: readonly DecodedSubagentEntry[]
  primaryRunId?: string
  targetRunIds: readonly string[]
  timedOut?: boolean
}

function isSubagentCardTool(toolName: string): toolName is SubagentCardToolName {
  return SUBAGENT_CARD_TOOL_NAMES.has(toolName)
}

function truncateLine(text: string, maxChars = 72): string {
  const firstLine = text.replaceAll('\r', '').split('\n')[0]?.trim() ?? ''
  if (firstLine.length <= maxChars) return firstLine
  return `${firstLine.slice(0, maxChars - 1)}…`
}

function readUsageTotalTokens(value: JsonValue | undefined): number | undefined {
  if (!isJsonObject(value)) return undefined
  return readInt(value.totalTokens, { min: 0 })
}

function readWorktreeState(value: JsonValue | undefined): SubagentWorktreeState | undefined {
  if (!isJsonObject(value)) return undefined
  return readEnum(value.state, SUBAGENT_WORKTREE_STATES)
}

function readFilesChanged(record: JsonObject): number | undefined {
  if (isJsonArray(record.appliedFiles)) {
    return record.appliedFiles.length
  }
  if (isJsonObject(record.worktree) && isJsonObject(record.worktree.diffStat)) {
    return readInt(record.worktree.diffStat.filesChanged, { min: 0 })
  }
  return undefined
}

function decodeOutputRunEntry(
  record: JsonObject,
  fallback?: { readonly role?: string; readonly title?: string; readonly task?: string }
): DecodedSubagentEntry {
  const runId = readString(record.runId, { trim: true, min: 1 })
  const workerId = readString(record.workerId, { trim: true, min: 1 })
  const role = readString(record.role, { trim: true, min: 1 }) ?? fallback?.role ?? 'explorer'
  const title = readString(record.title, { trim: true, min: 1 }) ?? fallback?.title
  const task = readString(record.task, { trim: true, min: 1 }) ?? fallback?.task
  const state = readEnum(record.state, SUBAGENT_RUN_STATES)
  const status = readString(record.status, { trim: true, min: 1 })
  const summary = readString(record.summary, { trim: true, min: 1 })
  const error = readString(record.error, { trim: true, min: 1 })
  const stepsUsed = readInt(record.stepsUsed, { min: 0 })
  const totalTokens = readUsageTotalTokens(record.usage)
  const filesChanged = readFilesChanged(record)
  const worktreeState = readWorktreeState(record.worktree)
  const delivery = readString(record.delivery, { trim: true, min: 1 })
  const mode = readString(record.mode, { trim: true, min: 1 })

  const mutable: MutableSubagentEntry = { role }

  if (runId !== undefined) mutable.runId = runId
  if (workerId !== undefined) mutable.workerId = workerId
  if (title !== undefined) mutable.title = title
  if (task !== undefined) mutable.task = task
  if (state !== undefined) mutable.state = state
  if (status !== undefined) mutable.status = status
  if (summary !== undefined) mutable.summary = summary
  if (error !== undefined) mutable.error = error
  if (stepsUsed !== undefined) mutable.stepsUsed = stepsUsed
  if (totalTokens !== undefined) mutable.totalTokens = totalTokens
  if (filesChanged !== undefined) mutable.filesChanged = filesChanged
  if (worktreeState !== undefined) mutable.worktreeState = worktreeState
  if (delivery !== undefined) mutable.delivery = delivery
  if (mode !== undefined) mutable.mode = mode
  return mutable
}

function decodeSpawnInputSpecs(input: JsonObject | undefined): readonly SpawnInputSpec[] {
  if (!input) return []
  const agents = isJsonString(input.agents) ? parseJsonText(input.agents) : input.agents
  if (isJsonArray(agents) && agents.length > 0) {
    const specs: SpawnInputSpec[] = []
    for (const item of agents) {
      if (!isJsonObject(item)) continue
      const role = readString(item.role, { trim: true, min: 1 }) ?? 'explorer'
      const title = readString(item.title, { trim: true, min: 1 })
      const task = readString(item.task, { trim: true, min: 1 })
      const spec: SpawnInputSpec = { role }
      if (title !== undefined) spec.title = title
      if (task !== undefined) spec.task = task
      specs.push(spec)
    }
    return specs
  }

  const role = readString(input.role, { trim: true, min: 1 }) ?? 'explorer'
  const title = readString(input.title, { trim: true, min: 1 })
  const task = readString(input.task, { trim: true, min: 1 })
  const single: SpawnInputSpec = { role }
  if (title !== undefined) single.title = title
  if (task !== undefined) single.task = task
  return [single]
}

function parseJsonObjectFromOutput<T>(rawOutput: T): JsonObject | undefined {
  const direct = decodeJsonObject(rawOutput)
  if (direct) return direct
  const text = decodeToolOutputText(rawOutput)
  if (!text) return undefined
  const parsed = parseJsonText(text)
  return isJsonObject(parsed) ? parsed : undefined
}

function readWorkerMessages(value: JsonValue | undefined): Map<string, Set<string>> {
  const byRun = new Map<string, Set<string>>()
  if (!isJsonArray(value)) return byRun
  for (const item of value) {
    // The live assignment card owns actionable questions. A stored wait snapshot
    // would duplicate them and keep showing old questions after a reply.
    if (!isJsonObject(item) || item.waitForReply === true) continue
    const runId = readString(item.runId, { trim: true, min: 1 })
    const message = readString(item.message, { trim: true, min: 1 })
    if (!runId || !message) continue
    const messages = byRun.get(runId) ?? new Set<string>()
    messages.add(message)
    byRun.set(runId, messages)
  }
  return byRun
}

function decodeSubagentTrace<TInput, TOutput>(
  toolName: SubagentCardToolName,
  rawInput: TInput,
  rawOutput: TOutput
): DecodedSubagentTrace {
  const input = decodeJsonObject(rawInput)
  const output = parseJsonObjectFromOutput(rawOutput)

  if (toolName === 'SpawnAgent') {
    const inputSpecs = decodeSpawnInputSpecs(input)
    const entries: DecodedSubagentEntry[] = []

    if (output && isJsonArray(output.runs) && output.runs.length > 0) {
      // Only registered workers have an ID. Reinsert failed launches before matching titles.
      const ordered = output.runs.filter(isJsonObject)
      if (isJsonArray(output.launchErrors)) {
        const failures = new Map<number, JsonObject>()
        for (const item of output.launchErrors) {
          if (!isJsonObject(item)) continue
          const index = readInt(item.index, {
            min: 0,
            max: ordered.length + output.launchErrors.length - 1
          })
          if (index === undefined) continue
          failures.set(index, {
            state: 'failed',
            status: 'launch_failed',
            role: item.role ?? 'agent',
            title:
              item.title ??
              inputSpecs[index]?.title ??
              inputSpecs[index]?.task ??
              `Assignment ${index + 1}`,
            error: item.error ?? 'Worker failed to start.'
          })
        }
        for (const [index, failure] of [...failures].sort(([a], [b]) => a - b)) {
          ordered.splice(index, 0, failure)
        }
      }
      ordered.forEach((rawRun, index) =>
        entries.push(decodeOutputRunEntry(rawRun, inputSpecs[index]))
      )
    } else if (output && (readString(output.runId) || readString(output.workerId))) {
      entries.push(decodeOutputRunEntry(output, inputSpecs[0]))
    } else {
      for (const spec of inputSpecs) {
        const entry: MutableSubagentEntry = { role: spec.role }
        if (spec.title !== undefined) entry.title = spec.title
        if (spec.task !== undefined) entry.task = spec.task
        entries.push(entry)
      }
    }

    const targetRunIds = entries.map((item) => item.runId).filter((id): id is string => Boolean(id))

    return {
      toolName,
      entries,
      primaryRunId: targetRunIds[0],
      targetRunIds
    }
  }

  if (toolName === 'SendAgent') {
    const runId =
      readString(output?.runId, { trim: true, min: 1 }) ??
      readString(input?.runId, { trim: true, min: 1 })
    const message = readString(input?.message, { trim: true, min: 1 })
    const entry = output
      ? decodeOutputRunEntry(output, { task: message })
      : (() => {
          const fallback: MutableSubagentEntry = { role: 'agent' }
          if (runId !== undefined) fallback.runId = runId
          if (message !== undefined) fallback.task = message
          return fallback
        })()
    return {
      toolName,
      entries: [entry],
      primaryRunId: runId,
      targetRunIds: runId ? [runId] : []
    }
  }

  if (toolName === 'StopAgent') {
    const runId =
      readString(output?.runId, { trim: true, min: 1 }) ??
      readString(input?.runId, { trim: true, min: 1 })
    const mode =
      readString(output?.mode, { trim: true, min: 1 }) ??
      readString(input?.mode, { trim: true, min: 1 })
    const reason = readString(input?.reason, { trim: true, min: 1 })
    const entry = output
      ? decodeOutputRunEntry(output, { task: reason })
      : (() => {
          const fallback: MutableSubagentEntry = { role: 'agent' }
          if (runId !== undefined) fallback.runId = runId
          if (reason !== undefined) fallback.task = reason
          if (mode !== undefined) fallback.mode = mode
          return fallback
        })()
    return {
      toolName,
      entries: [entry],
      primaryRunId: runId,
      targetRunIds: runId ? [runId] : []
    }
  }

  if (toolName === 'WaitAgents') {
    const inputRunIds = readStringArray(input?.runIds, { trim: true, min: 1 }) ?? []
    const entries: DecodedSubagentEntry[] = []
    const timedOut = readBoolean(output?.timedOut)

    if (output) {
      if (isJsonArray(output.completed)) {
        for (const item of output.completed) {
          if (isJsonObject(item)) entries.push(decodeOutputRunEntry(item))
        }
      }
      if (isJsonArray(output.pending)) {
        const messages = readWorkerMessages(output.messages)
        for (const item of output.pending) {
          if (!isJsonObject(item)) continue
          const entry = decodeOutputRunEntry(item)
          const updates = entry.runId && messages.get(entry.runId)
          entries.push(updates ? { ...entry, messages: [...updates] } : entry)
        }
      }
    }
    if (entries.length === 0) {
      for (const runId of inputRunIds) {
        entries.push({ runId, role: 'agent' })
      }
    }

    const targetRunIds =
      entries.length > 0
        ? entries.map((item) => item.runId).filter((id): id is string => Boolean(id))
        : inputRunIds

    const result: MutableSubagentTrace = {
      toolName: 'WaitAgents',
      entries,
      targetRunIds
    }
    if (targetRunIds[0] !== undefined) result.primaryRunId = targetRunIds[0]
    if (timedOut !== undefined) result.timedOut = timedOut
    return result
  }

  // Legacy DelegateTask fallback
  const role = readString(input?.role, { trim: true, min: 1 }) ?? 'explorer'
  const task =
    readString(input?.task, { trim: true, min: 1 }) ??
    readString(input?.followUp, { trim: true, min: 1 })
  const entry: DecodedSubagentEntry = output
    ? decodeOutputRunEntry(output, { role, task })
    : (() => {
        const fallback: MutableSubagentEntry = { role }
        const resumeWorkerId = readString(input?.resumeWorkerId, { trim: true, min: 1 })
        if (resumeWorkerId !== undefined) fallback.workerId = resumeWorkerId
        if (task !== undefined) fallback.task = task
        return fallback
      })()
  const primaryRunId = entry.runId ?? entry.workerId
  return {
    toolName: 'DelegateTask',
    entries: [entry],
    primaryRunId,
    targetRunIds: primaryRunId ? [primaryRunId] : []
  }
}

function describeSubagentToolInput<TInput>(
  toolName: string,
  rawInput: TInput
): SubagentInputDescription {
  const input = decodeJsonObject(rawInput)
  if (!input) return { detail: null }

  if (toolName === 'SpawnAgent') {
    const specs = decodeSpawnInputSpecs(input)
    if (specs.length > 1) {
      const roles = specs.map((spec) => spec.role)
      const full = `${specs.length} agents (${roles.join(', ')})`
      return { detail: truncateLine(full), fullDetail: full }
    }
    const first = specs[0]
    if (!first) return { detail: null }
    const text = first.title ?? first.task
    const full = text ? `${first.role}: ${text}` : first.role
    return { detail: truncateLine(full), fullDetail: full }
  }

  if (toolName === 'SendAgent') {
    const runId = readString(input.runId, { trim: true, min: 1 })
    const message = readString(input.message, { trim: true, min: 1 })
    if (runId && message) {
      const full = `${runId}: ${message}`
      return { detail: truncateLine(full), fullDetail: full }
    }
    return { detail: runId ? truncateLine(runId) : null, fullDetail: runId }
  }

  if (toolName === 'WaitAgents') {
    const runIds = readStringArray(input.runIds, { trim: true, min: 1 })
    if (!runIds || runIds.length === 0) return { detail: null }
    const label = `${runIds.length} ${runIds.length === 1 ? 'agent' : 'agents'}`
    return { detail: label, fullDetail: runIds.join(', ') }
  }

  if (toolName === 'StopAgent') {
    const runId = readString(input.runId, { trim: true, min: 1 })
    const mode = readString(input.mode, { trim: true, min: 1 })
    if (!runId) return { detail: null }
    const full = mode === 'wrap_up' ? `wrap up ${runId}` : runId
    return { detail: truncateLine(full), fullDetail: full }
  }

  if (toolName === 'DelegateTask') {
    const role = readString(input.role, { trim: true, min: 1 }) ?? 'explorer'
    const task =
      readString(input.task, { trim: true, min: 1 }) ??
      readString(input.followUp, { trim: true, min: 1 })
    const full = task ? `${role}: ${task}` : role
    return { detail: truncateLine(full), fullDetail: full }
  }

  return { detail: null }
}

export {
  type DecodedSubagentEntry,
  type DecodedSubagentTrace,
  decodeSubagentTrace,
  describeSubagentToolInput,
  isSubagentCardTool,
  type SubagentCardToolName
}
