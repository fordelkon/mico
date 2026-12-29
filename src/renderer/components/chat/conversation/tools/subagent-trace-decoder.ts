import {
  type JsonObject,
  type JsonValue,
  SUBAGENT_RUN_STATES,
  SUBAGENT_WORKTREE_STATES,
  type SubagentRunRecord,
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
  readonly roleInferred?: boolean
  readonly drafting?: boolean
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
  roleInferred?: boolean
  drafting?: boolean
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
  readonly isDraftingPlaceholder?: boolean
}

type MutableSubagentTrace = {
  toolName: SubagentCardToolName
  entries: readonly DecodedSubagentEntry[]
  primaryRunId?: string
  targetRunIds: readonly string[]
  timedOut?: boolean
  isDraftingPlaceholder?: boolean
}

type DecodeSubagentTraceOptions = {
  readonly isStreamingInput?: boolean
}

const MAX_STRING_OUTPUT_CACHE_LEN = 65_536

const settledTraceByObjectOutputCache = new WeakMap<
  object,
  WeakMap<object, Map<SubagentCardToolName, DecodedSubagentTrace>>
>()
const settledTraceByPrimitiveOutputCache = new WeakMap<object, Map<string, DecodedSubagentTrace>>()
const inputDescriptionCache = new WeakMap<object, Map<string, SubagentInputDescription>>()

let lastPartialAgentsScan: {
  readonly rawPrefix: string
  readonly closedEntries: readonly DecodedSubagentEntry[]
  readonly nextScanIndex: number
} | null = null

function isObjectWeakKey<T>(value: T): value is T & object {
  if (!value) return false
  return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]'
}

function getPrimitiveOutputCacheKey<T>(
  toolName: SubagentCardToolName,
  rawOutput: T
): string | null {
  if (rawOutput === undefined) return `${toolName}\0u`
  if (rawOutput === null) return `${toolName}\0n`
  if (Object.prototype.toString.call(rawOutput) === '[object String]') {
    const str = String(rawOutput)
    if (str.length <= MAX_STRING_OUTPUT_CACHE_LEN) {
      return `${toolName}\0s:${str}`
    }
  }
  return null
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

function buildDraftingEntry(
  role: string | undefined,
  title: string | undefined,
  task: string | undefined
): DecodedSubagentEntry | undefined {
  if (role === undefined && title === undefined && task === undefined) return undefined
  const entry: MutableSubagentEntry = {
    role: role ?? '',
    drafting: true
  }
  if (role === undefined) entry.roleInferred = true
  if (title !== undefined) entry.title = title
  if (task !== undefined) entry.task = task
  return entry
}

type PartialJsonStringResult = {
  readonly value: string
  readonly endIndex: number
}

function decodePartialJsonStringField(
  source: string,
  startQuoteIndex: number
): PartialJsonStringResult {
  let out = ''
  let index = startQuoteIndex + 1
  while (index < source.length) {
    const ch = source.charAt(index)
    if (ch === '"') {
      return { value: out, endIndex: index + 1 }
    }
    if (ch === '\\') {
      if (index + 1 >= source.length) {
        return { value: out, endIndex: source.length }
      }
      const esc = source.charAt(index + 1)
      if (esc === '"' || esc === '\\' || esc === '/') {
        out += esc
        index += 2
      } else if (esc === 'n') {
        out += '\n'
        index += 2
      } else if (esc === 'r') {
        out += '\r'
        index += 2
      } else if (esc === 't') {
        out += '\t'
        index += 2
      } else if (esc === 'b') {
        out += '\b'
        index += 2
      } else if (esc === 'f') {
        out += '\f'
        index += 2
      } else if (esc === 'u') {
        const hex = source.slice(index + 2, index + 6)
        if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 6
        } else {
          return { value: out, endIndex: source.length }
        }
      } else {
        out += esc
        index += 2
      }
      continue
    }
    out += ch
    index += 1
  }
  return { value: out, endIndex: source.length }
}

function extractFieldsFromPartialObjectChunk(chunk: string): DecodedSubagentEntry | undefined {
  const parsed = parseJsonText(chunk)
  if (isJsonObject(parsed)) {
    return buildDraftingEntry(
      readString(parsed.role, { trim: true, min: 1 }),
      readString(parsed.title, { trim: true, min: 1 }),
      readString(parsed.task, { trim: true, min: 1 })
    )
  }

  let role: string | undefined
  let title: string | undefined
  let task: string | undefined
  let depth = 0
  let index = 0

  while (index < chunk.length) {
    const ch = chunk.charAt(index)
    if (ch === '{' || ch === '[') {
      depth += 1
      index += 1
      continue
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1)
      index += 1
      continue
    }
    if (ch === '"') {
      const keyResult = decodePartialJsonStringField(chunk, index)
      index = keyResult.endIndex
      if (depth !== 1) continue
      let cursor = index
      while (cursor < chunk.length && /\s/.test(chunk.charAt(cursor))) cursor += 1
      if (chunk.charAt(cursor) !== ':') continue
      cursor += 1
      while (cursor < chunk.length && /\s/.test(chunk.charAt(cursor))) cursor += 1
      if (chunk.charAt(cursor) !== '"') {
        index = cursor
        continue
      }
      const valResult = decodePartialJsonStringField(chunk, cursor)
      index = valResult.endIndex
      const cleaned = valResult.value.trim()
      if (!cleaned) continue
      if (keyResult.value === 'role' && role === undefined) role = cleaned
      else if (keyResult.value === 'title' && title === undefined) title = cleaned
      else if (keyResult.value === 'task' && task === undefined) task = cleaned
      continue
    }
    index += 1
  }

  return buildDraftingEntry(role, title, task)
}

function extractPartialAgentsFromJsonString(raw: string): readonly DecodedSubagentEntry[] {
  const canResumePrefix =
    lastPartialAgentsScan !== null &&
    lastPartialAgentsScan.rawPrefix.length > 0 &&
    raw.startsWith(lastPartialAgentsScan.rawPrefix)

  const closedEntries: DecodedSubagentEntry[] = canResumePrefix
    ? [...lastPartialAgentsScan!.closedEntries]
    : []
  let scanStart = canResumePrefix ? lastPartialAgentsScan!.nextScanIndex : 0
  let inString = false
  let escaped = false
  let objectDepth = 0
  let chunkStart = -1

  for (let index = scanStart; index < raw.length; index += 1) {
    const ch = raw.charAt(index)
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (objectDepth === 0) chunkStart = index
      objectDepth += 1
    } else if (ch === '}' && objectDepth > 0) {
      objectDepth -= 1
      if (objectDepth === 0 && chunkStart >= 0) {
        const entry = extractFieldsFromPartialObjectChunk(raw.slice(chunkStart, index + 1))
        if (entry) closedEntries.push(entry)
        chunkStart = -1
        scanStart = index + 1
      }
    }
  }

  if (scanStart > 0) {
    lastPartialAgentsScan = {
      rawPrefix: raw.slice(0, scanStart),
      closedEntries: Object.freeze([...closedEntries]),
      nextScanIndex: scanStart
    }
  }

  if (objectDepth > 0 && chunkStart >= 0) {
    const trailing = extractFieldsFromPartialObjectChunk(raw.slice(chunkStart))
    if (trailing) {
      return [...closedEntries, trailing]
    }
  }

  return closedEntries
}

type StreamingSpawnDecodeResult = {
  readonly entries: readonly DecodedSubagentEntry[]
  readonly isDraftingPlaceholder?: true
}

function decodeStreamingSpawnEntries(input: JsonObject | undefined): StreamingSpawnDecodeResult {
  if (!input) return { entries: [], isDraftingPlaceholder: true }

  if (Object.hasOwn(input, 'agents')) {
    const rawAgents = input.agents
    const parsedAgents = isJsonString(rawAgents) ? parseJsonText(rawAgents) : rawAgents
    if (isJsonArray(parsedAgents)) {
      const entries: DecodedSubagentEntry[] = []
      for (const item of parsedAgents) {
        if (!isJsonObject(item)) continue
        const entry = buildDraftingEntry(
          readString(item.role, { trim: true, min: 1 }),
          readString(item.title, { trim: true, min: 1 }),
          readString(item.task, { trim: true, min: 1 })
        )
        if (entry) entries.push(entry)
      }
      return entries.length > 0 ? { entries } : { entries: [], isDraftingPlaceholder: true }
    }
    if (isJsonString(rawAgents)) {
      const partial = extractPartialAgentsFromJsonString(rawAgents)
      return partial.length > 0
        ? { entries: partial }
        : { entries: [], isDraftingPlaceholder: true }
    }
    return { entries: [], isDraftingPlaceholder: true }
  }

  const single = buildDraftingEntry(
    readString(input.role, { trim: true, min: 1 }),
    readString(input.title, { trim: true, min: 1 }),
    readString(input.task, { trim: true, min: 1 })
  )
  return single ? { entries: [single] } : { entries: [], isDraftingPlaceholder: true }
}

function entryFromRunRecord(run: SubagentRunRecord): DecodedSubagentEntry {
  const entry: MutableSubagentEntry = {
    runId: run.runId,
    workerId: run.workerId,
    role: run.role,
    state: run.state
  }
  const title = run.title?.trim()
  const task = run.task.trim()
  if (title) entry.title = title
  if (task) entry.task = task
  return entry
}

function mergeDecodedEntryWithRun(
  entry: DecodedSubagentEntry,
  run: SubagentRunRecord
): DecodedSubagentEntry {
  const merged: MutableSubagentEntry = {
    ...entry,
    runId: run.runId,
    workerId: run.workerId,
    role: run.role || entry.role,
    state: run.state
  }
  delete merged.drafting
  delete merged.roleInferred
  const title = run.title?.trim()
  const task = run.task.trim()
  if (title) merged.title = title
  if (task) merged.task = task
  return merged
}

function normalizeMatchText(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? ''
}

/**
 * Merges decoded planned `SpawnAgent` entries with live registered `SubagentRunRecord`s
 * without shrinking multi-agent batches while workers register incrementally.
 */
function mergeSpawnEntriesWithRuns(
  decodedEntries: readonly DecodedSubagentEntry[],
  spawnedRuns: readonly SubagentRunRecord[]
): readonly DecodedSubagentEntry[] {
  if (spawnedRuns.length === 0) return decodedEntries
  if (decodedEntries.length === 0) return spawnedRuns.map(entryFromRunRecord)

  const matchedRunByEntryIndex = new Map<number, SubagentRunRecord>()
  const usedRunIndices = new Set<number>()

  // Pass 1: exact runId match.
  for (let entryIndex = 0; entryIndex < decodedEntries.length; entryIndex += 1) {
    const entryRunId = decodedEntries[entryIndex].runId
    if (!entryRunId) continue
    const runIndex = spawnedRuns.findIndex(
      (run, idx) => !usedRunIndices.has(idx) && run.runId === entryRunId
    )
    if (runIndex >= 0) {
      matchedRunByEntryIndex.set(entryIndex, spawnedRuns[runIndex])
      usedRunIndices.add(runIndex)
    }
  }

  // Pass 2: match by title or task (preferring title + role agreement).
  for (let entryIndex = 0; entryIndex < decodedEntries.length; entryIndex += 1) {
    if (matchedRunByEntryIndex.has(entryIndex)) continue
    const entry = decodedEntries[entryIndex]
    if (entry.status === 'launch_failed') continue
    const entryTitle = normalizeMatchText(entry.title)
    const entryTask = normalizeMatchText(entry.task)
    const entryRole = normalizeMatchText(entry.role)
    if (!entryTitle && !entryTask) continue

    let bestRunIndex = -1
    let bestScore = 0
    for (let runIndex = 0; runIndex < spawnedRuns.length; runIndex += 1) {
      if (usedRunIndices.has(runIndex)) continue
      const run = spawnedRuns[runIndex]
      const runTitle = normalizeMatchText(run.title)
      const runTask = normalizeMatchText(run.task)
      const runRole = normalizeMatchText(run.role)
      let score = 0
      if (entryTitle && runTitle && entryTitle === runTitle) score += 4
      if (entryTask && runTask && entryTask === runTask) score += 2
      if (score > 0 && entryRole && runRole === entryRole) score += 1
      if (score > bestScore) {
        bestScore = score
        bestRunIndex = runIndex
      }
    }
    if (bestRunIndex >= 0) {
      matchedRunByEntryIndex.set(entryIndex, spawnedRuns[bestRunIndex])
      usedRunIndices.add(bestRunIndex)
    }
  }

  // Pass 3: positional fallback for any remaining unmatched entries and runs.
  for (let entryIndex = 0; entryIndex < decodedEntries.length; entryIndex += 1) {
    if (matchedRunByEntryIndex.has(entryIndex)) continue
    if (decodedEntries[entryIndex].status === 'launch_failed') continue
    let runIndex =
      entryIndex < spawnedRuns.length && !usedRunIndices.has(entryIndex) ? entryIndex : -1
    if (runIndex < 0) {
      runIndex = spawnedRuns.findIndex((_, idx) => !usedRunIndices.has(idx))
    }
    if (runIndex >= 0) {
      matchedRunByEntryIndex.set(entryIndex, spawnedRuns[runIndex])
      usedRunIndices.add(runIndex)
    }
  }

  const merged: DecodedSubagentEntry[] = decodedEntries.map((entry, index) => {
    const matched = matchedRunByEntryIndex.get(index)
    return matched ? mergeDecodedEntryWithRun(entry, matched) : entry
  })

  for (let runIndex = 0; runIndex < spawnedRuns.length; runIndex += 1) {
    if (!usedRunIndices.has(runIndex)) {
      merged.push(entryFromRunRecord(spawnedRuns[runIndex]))
    }
  }

  return merged
}

function decodeSubagentTraceUncached<TInput, TOutput>(
  toolName: SubagentCardToolName,
  rawInput: TInput,
  rawOutput: TOutput,
  options?: DecodeSubagentTraceOptions
): DecodedSubagentTrace {
  const input = decodeJsonObject(rawInput)
  const output = parseJsonObjectFromOutput(rawOutput)

  if (toolName === 'SpawnAgent') {
    if (options?.isStreamingInput && !output) {
      const streaming = decodeStreamingSpawnEntries(input)
      const result: MutableSubagentTrace = {
        toolName,
        entries: streaming.entries,
        targetRunIds: []
      }
      if (streaming.isDraftingPlaceholder) {
        result.isDraftingPlaceholder = true
      }
      return result
    }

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

function decodeSubagentTrace<TInput, TOutput>(
  toolName: SubagentCardToolName,
  rawInput: TInput,
  rawOutput: TOutput,
  options?: DecodeSubagentTraceOptions
): DecodedSubagentTrace {
  if (!options?.isStreamingInput && isObjectWeakKey(rawInput)) {
    if (isObjectWeakKey(rawOutput)) {
      let byOutput = settledTraceByObjectOutputCache.get(rawInput)
      const byTool = byOutput?.get(rawOutput)
      const cached = byTool?.get(toolName)
      if (cached) return cached

      const computed = decodeSubagentTraceUncached(toolName, rawInput, rawOutput, options)
      if (!byOutput) {
        byOutput = new WeakMap()
        settledTraceByObjectOutputCache.set(rawInput, byOutput)
      }
      let nextByTool = byOutput.get(rawOutput)
      if (!nextByTool) {
        nextByTool = new Map()
        byOutput.set(rawOutput, nextByTool)
      }
      nextByTool.set(toolName, computed)
      return computed
    }

    const primitiveKey = getPrimitiveOutputCacheKey(toolName, rawOutput)
    if (primitiveKey !== null) {
      let byKey = settledTraceByPrimitiveOutputCache.get(rawInput)
      const cached = byKey?.get(primitiveKey)
      if (cached) return cached

      const computed = decodeSubagentTraceUncached(toolName, rawInput, rawOutput, options)
      if (!byKey) {
        byKey = new Map()
        settledTraceByPrimitiveOutputCache.set(rawInput, byKey)
      }
      byKey.set(primitiveKey, computed)
      return computed
    }
  }

  return decodeSubagentTraceUncached(toolName, rawInput, rawOutput, options)
}

function describeSubagentToolInputUncached<TInput>(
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

function describeSubagentToolInput<TInput>(
  toolName: string,
  rawInput: TInput
): SubagentInputDescription {
  if (isObjectWeakKey(rawInput)) {
    let byTool = inputDescriptionCache.get(rawInput)
    const cached = byTool?.get(toolName)
    if (cached) return cached

    const computed = describeSubagentToolInputUncached(toolName, rawInput)
    if (!byTool) {
      byTool = new Map()
      inputDescriptionCache.set(rawInput, byTool)
    }
    byTool.set(toolName, computed)
    return computed
  }
  return describeSubagentToolInputUncached(toolName, rawInput)
}

export {
  type DecodedSubagentEntry,
  type DecodedSubagentTrace,
  type DecodeSubagentTraceOptions,
  decodeSubagentTrace,
  describeSubagentToolInput,
  isSubagentCardTool,
  mergeSpawnEntriesWithRuns,
  type SubagentCardToolName
}
