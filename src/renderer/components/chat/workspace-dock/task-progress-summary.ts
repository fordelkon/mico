import {
  type ChatToolTracePresentation,
  type JsonValue,
  MEMORY_SCOPES,
  type TaskProgress
} from '@mico/protocol'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { DynamicToolUIPart } from 'ai'
import {
  decodeJsonValue,
  hasOnlyKeys,
  isJsonArray,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readEnum,
  readFiniteNumber,
  readInt,
  readString,
  readStringArray
} from '../conversation/tools/json-decode'
import { parseToolTraceInput } from '../conversation/tools/tool-trace-input'

type TaskProgressToolPart = DynamicToolUIPart

type CachedPartTaskProgress = {
  readonly input: DynamicToolUIPart['input']
  readonly output: unknown
  readonly presentation: ChatToolTracePresentation | undefined
  readonly progress: TaskProgress | undefined
}

type CachedMessageTaskProgress = {
  readonly parts: MicoUIMessage['parts']
  readonly partsLength: number
  readonly lastPart: MicoUIMessage['parts'][number] | undefined
  readonly found: boolean
  readonly progress: TaskProgress | undefined
}

const SHA256_RE = /^[a-f0-9]{64}$/
const TASK_PROGRESS_KEYS = new Set([
  'goal',
  'completed',
  'next',
  'blockers',
  'dependencies',
  'memoryDependencies',
  'gitHead',
  'planRevision',
  'replanCount',
  'protectedScope'
])
const DEPENDENCY_KEYS = new Set([
  'file_path',
  'sha256',
  'symbol',
  'snippetSha256',
  'size',
  'mtimeMs'
])
const MEMORY_DEP_KEYS = new Set(['scope', 'key', 'revision'])

const partTaskProgressCache = new WeakMap<TaskProgressToolPart, CachedPartTaskProgress>()
const settledMessageTaskProgressCache = new WeakMap<MicoUIMessage, CachedMessageTaskProgress>()

function isTaskProgressToolName(toolName: string): boolean {
  return toolName === 'RecordTaskProgress' || toolName === 'ReadTaskProgress'
}

function decodeTaskProgress(value: JsonValue | undefined): TaskProgress | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, TASK_PROGRESS_KEYS)) return undefined
  const goal = readString(value.goal, { trim: true, min: 1, max: 400 })
  const completed = readStringArray(value.completed, { trim: true, min: 1, max: 400, maxItems: 12 })
  const next = readStringArray(value.next, { trim: true, min: 1, max: 400, maxItems: 12 })
  const blockers = readStringArray(value.blockers, { trim: true, min: 1, max: 400, maxItems: 6 })
  if (!goal || !completed || !next || !blockers) return undefined

  const result: TaskProgress = { goal, completed, next, blockers }

  if (value.dependencies !== undefined) {
    if (!isJsonArray(value.dependencies) || value.dependencies.length > 16) return undefined
    const dependencies: NonNullable<TaskProgress['dependencies']> = []
    for (const entry of value.dependencies) {
      if (!isJsonObject(entry) || !hasOnlyKeys(entry, DEPENDENCY_KEYS)) return undefined
      const filePath = readString(entry.file_path, { trim: true, min: 1, max: 400 })
      if (!filePath) return undefined
      const dep: NonNullable<TaskProgress['dependencies']>[number] = { file_path: filePath }
      if (entry.sha256 !== undefined) {
        const sha = readString(entry.sha256, { pattern: SHA256_RE })
        if (!sha) return undefined
        dep.sha256 = sha
      }
      if (entry.symbol !== undefined) {
        const symbol = readString(entry.symbol, { trim: true, min: 1, max: 128 })
        if (!symbol) return undefined
        dep.symbol = symbol
      }
      if (entry.snippetSha256 !== undefined) {
        const snippetSha = readString(entry.snippetSha256, { pattern: SHA256_RE })
        if (!snippetSha) return undefined
        dep.snippetSha256 = snippetSha
      }
      if (entry.size !== undefined) {
        const size = readInt(entry.size, { min: 0 })
        if (size === undefined) return undefined
        dep.size = size
      }
      if (entry.mtimeMs !== undefined) {
        const mtimeMs = readFiniteNumber(entry.mtimeMs, { min: 0 })
        if (mtimeMs === undefined) return undefined
        dep.mtimeMs = mtimeMs
      }
      dependencies.push(dep)
    }
    result.dependencies = dependencies
  }

  if (value.memoryDependencies !== undefined) {
    if (!isJsonArray(value.memoryDependencies) || value.memoryDependencies.length > 16) {
      return undefined
    }
    const memoryDependencies: NonNullable<TaskProgress['memoryDependencies']> = []
    for (const entry of value.memoryDependencies) {
      if (!isJsonObject(entry) || !hasOnlyKeys(entry, MEMORY_DEP_KEYS)) return undefined
      const scope = readEnum(entry.scope, MEMORY_SCOPES)
      const key = readString(entry.key, { trim: true, min: 1, max: 64 })
      const revision = readInt(entry.revision, { min: 0, max: Number.MAX_SAFE_INTEGER })
      if (!scope || !key || revision === undefined) return undefined
      memoryDependencies.push({ scope, key, revision })
    }
    result.memoryDependencies = memoryDependencies
  }

  if (value.gitHead !== undefined) {
    const gitHead = readString(value.gitHead, { trim: true, min: 1, max: 128 })
    if (!gitHead) return undefined
    result.gitHead = gitHead
  }
  if (value.planRevision !== undefined) {
    const planRevision = readInt(value.planRevision, { min: 0, max: Number.MAX_SAFE_INTEGER })
    if (planRevision === undefined) return undefined
    result.planRevision = planRevision
  }
  if (value.replanCount !== undefined) {
    const replanCount = readInt(value.replanCount, { min: 0, max: Number.MAX_SAFE_INTEGER })
    if (replanCount === undefined) return undefined
    result.replanCount = replanCount
  }
  if (value.protectedScope !== undefined) {
    const protectedScope = readStringArray(value.protectedScope, {
      trim: true,
      min: 1,
      max: 400,
      maxItems: 32
    })
    if (!protectedScope) return undefined
    result.protectedScope = protectedScope
  }

  return result
}

/** Live calls return JSON. Replayed calls keep a receipt and a saved preview. */
function readTaskProgress(
  part: TaskProgressToolPart,
  presentation?: ChatToolTracePresentation
): TaskProgress | undefined {
  if (part.state !== 'output-available' || !isTaskProgressToolName(part.toolName)) return undefined

  const cached = partTaskProgressCache.get(part)
  if (
    cached &&
    cached.input === part.input &&
    cached.output === part.output &&
    cached.presentation === presentation
  ) {
    return cached.progress
  }

  const saved = presentation ?? parseToolTraceInput(part.input)?.__micoPresentation
  let progress: TaskProgress | undefined
  if (!saved?.isTruncated) {
    const decodedOutput = decodeJsonValue(part.output)
    const content =
      saved?.type === 'read'
        ? saved.content
        : isJsonString(decodedOutput)
          ? decodedOutput
          : undefined
    if (content) {
      progress = decodeTaskProgress(parseJsonText(content))
    }
  }

  partTaskProgressCache.set(part, {
    input: part.input,
    output: part.output,
    presentation,
    progress
  })
  return progress
}

type ScannedMessageTaskProgress = {
  readonly found: boolean
  readonly progress: TaskProgress | undefined
  readonly hasPendingProgressTool: boolean
}

function scanMessageTaskProgress(message: MicoUIMessage): ScannedMessageTaskProgress {
  let hasPendingProgressTool = false
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const candidate = message.parts[index]
    if (candidate.type !== 'dynamic-tool' || !isTaskProgressToolName(candidate.toolName)) continue
    if (candidate.state === 'output-available') {
      return {
        found: true,
        progress: readTaskProgress(candidate),
        hasPendingProgressTool
      }
    }
    if (candidate.state !== 'output-error' && candidate.state !== 'output-denied') {
      hasPendingProgressTool = true
    }
  }
  return {
    found: false,
    progress: undefined,
    hasPendingProgressTool
  }
}

/**
 * Pure helper extracting the latest `TaskProgress` snapshot from transcript
 * messages with per-part and per-message `WeakMap` caching so headers and
 * docks do not pull in `PlanTab` or re-scan settled history on stream ticks.
 */
function extractLatestTaskProgress(messages: readonly MicoUIMessage[]): TaskProgress | undefined {
  const tailIndex = messages.length - 1
  for (let index = tailIndex; index >= 0; index -= 1) {
    const message = messages[index]
    const parts = message.parts
    const partsLength = parts.length
    const lastPart = partsLength > 0 ? parts[partsLength - 1] : undefined

    const cached = settledMessageTaskProgressCache.get(message)
    if (
      cached &&
      cached.parts === parts &&
      cached.partsLength === partsLength &&
      cached.lastPart === lastPart
    ) {
      if (cached.found) return cached.progress
      continue
    }

    const scanned = scanMessageTaskProgress(message)
    const cacheable =
      index < tailIndex || message.role !== 'assistant' || !scanned.hasPendingProgressTool
    if (cacheable) {
      settledMessageTaskProgressCache.set(message, {
        parts,
        partsLength,
        lastPart,
        found: scanned.found,
        progress: scanned.progress
      })
    }
    if (scanned.found) return scanned.progress
  }
  return undefined
}

export {
  decodeTaskProgress,
  extractLatestTaskProgress,
  readTaskProgress,
  type TaskProgress,
  type TaskProgressToolPart
}
