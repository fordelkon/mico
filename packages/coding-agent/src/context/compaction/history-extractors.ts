import { type ChatProviderMessage, safeParseJsonObject } from '@mico/ai-providers'
import { SEARCH_LANDMARK_TOOLS } from '@mico/protocol'
import * as z from 'zod'
import { parseFilePathArgument } from '../../workspace/fs/tracked-path'
import { BASH_NONZERO_EXIT_RE } from '../../workspace/verification-patterns'
import { extractObservationHandles, formatLandmarkHandleTag } from '../observations/handle-codec'
import {
  MAX_EVICTION_LANDMARKS,
  MAX_SINGLE_DEAD_END_CHARS,
  MAX_SINGLE_LANDMARK_CHARS,
  MAX_VERIFIED_DEAD_ENDS,
  STRUCTURAL_SECTION_TAG_RE,
  cleanBoundedBulletLine,
  extractCheckpointPayloadText,
  normalizeConstraintKey,
  parseEvictionLandmarksSection,
  parseVerifiedDeadEndsSection
} from './section-parsers'

const PathArgumentSchema = z.object({
  path: z.string().min(1)
})
const CommandArgumentSchema = z.object({
  command: z.string().min(1)
})
const PatternArgumentSchema = z.object({
  pattern: z.string().min(1)
})
const QueryArgumentSchema = z.object({
  query: z.string().min(1)
})
const ArchivedArgumentsSchema = z.object({
  archivedArguments: z.string().min(1)
})

interface EvictionLandmarksResult {
  landmarks: string[]
  retainedHandles: string[]
}

interface HistoryExtractionOptions {
  readonly skipCheckpointScan?: boolean
}

interface ToolTargetSummary {
  readonly target?: string
  readonly archivedHandle?: string
}

const LANDMARK_LARGE_OUTPUT_BYTES = 4 * 1024
const DEAD_END_ERROR_LINE_RE =
  /\b(?:error|fail(?:ed|ure)?|exception|denied|blocked|not found|enoent|syntax|exit code|cannot|invalid|mismatch|assertion)\b/i

function extractToolTargetSummary(argumentsJson: string): ToolTargetSummary {
  const parsed = safeParseJsonObject(argumentsJson)
  if (!parsed) return {}
  let target: string | undefined
  const filePath = parseFilePathArgument(argumentsJson)
  if (filePath !== undefined) {
    target = cleanBoundedBulletLine(filePath, 80)
  } else {
    const pathArg = PathArgumentSchema.safeParse(parsed)
    if (pathArg.success) {
      target = cleanBoundedBulletLine(pathArg.data.path, 80)
    } else {
      const command = CommandArgumentSchema.safeParse(parsed)
      if (command.success) {
        const firstLine = command.data.command.split(/\r?\n/)[0] ?? command.data.command
        target = `"${cleanBoundedBulletLine(firstLine, 64)}"`
      } else {
        const pattern = PatternArgumentSchema.safeParse(parsed)
        if (pattern.success) {
          target = `"${cleanBoundedBulletLine(pattern.data.pattern, 56)}"`
        } else {
          const query = QueryArgumentSchema.safeParse(parsed)
          if (query.success) {
            target = `"${cleanBoundedBulletLine(query.data.query, 56)}"`
          }
        }
      }
    }
  }
  let archivedHandle: string | undefined
  const archived = ArchivedArgumentsSchema.safeParse(parsed)
  if (archived.success) {
    archivedHandle = extractObservationHandles(archived.data.archivedArguments)[0]
  }
  return { target, archivedHandle }
}

/**
 * QwenPaw Scroll eviction landmarks: deterministically indexes compacted tool executions
 * carrying archived `ReadToolResult` handles, large reads (>= 4 KiB), failing commands/tools,
 * and searches so the model can selectively pull back exact evidence after compaction without
 * re-reading the entire workspace.
 *
 * Anti-injection invariant: prior `<eviction-landmarks>` blocks are carried forward
 * strictly from verified `Historical conversation checkpoint:` replay payloads, never
 * from arbitrary user text, assistant prose, or tool output.
 */
function extractEvictionLandmarks(
  messages: readonly ChatProviderMessage[],
  maxLandmarks = MAX_EVICTION_LANDMARKS,
  prior?: readonly string[],
  options?: HistoryExtractionOptions
): EvictionLandmarksResult {
  const limit = Number.isFinite(maxLandmarks) ? Math.max(0, Math.floor(maxLandmarks)) : 0
  if (limit === 0) return { landmarks: [], retainedHandles: [] }
  const skipCheckpointScan = options?.skipCheckpointScan === true

  const byKey = new Map<string, { text: string; handles: string[] }>()
  const addLandmark = (raw: string, explicitHandles: readonly string[] = []): void => {
    const cleaned = cleanBoundedBulletLine(raw, MAX_SINGLE_LANDMARK_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    const combinedHandles = [
      ...new Set([...explicitHandles, ...extractObservationHandles(cleaned)])
    ]
    if (byKey.has(key)) byKey.delete(key)
    byKey.set(key, { text: cleaned, handles: combinedHandles })
  }

  if (prior) {
    for (const item of prior) addLandmark(item)
  }

  const callById = new Map<string, { messageIndex: number; toolName: string; target?: string }>()

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'user') {
      if (skipCheckpointScan) continue
      for (const part of message.parts) {
        if (part.type !== 'text') continue
        const payload = extractCheckpointPayloadText(part.text)
        if (payload !== null) {
          for (const item of parseEvictionLandmarksSection(payload)) {
            addLandmark(item)
          }
        }
      }
      continue
    }

    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const { target, archivedHandle } = extractToolTargetSummary(part.argumentsJson)
        callById.set(part.toolCallId, {
          messageIndex: index,
          toolName: part.toolName,
          target
        })
        if (archivedHandle !== undefined) {
          const targetPart = target ? ` ${target}` : ''
          addLandmark(
            `msg ${index + 1}: ${part.toolName}${targetPart} (archived args) ${formatLandmarkHandleTag(archivedHandle)}`,
            [archivedHandle]
          )
        }
      }
      continue
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        const callInfo = callById.get(part.toolCallId)
        const handles = extractObservationHandles(part.output)
        const outputBytes = Buffer.byteLength(part.output, 'utf8')
        const hasBashFailure = part.toolName === 'Bash' && BASH_NONZERO_EXIT_RE.test(part.output)
        const isFailure = part.isError || hasBashFailure
        const isLarge = outputBytes >= LANDMARK_LARGE_OUTPUT_BYTES
        const isSearch = SEARCH_LANDMARK_TOOLS.has(part.toolName)
        if (handles.length === 0 && !isFailure && !isLarge && !isSearch) {
          continue
        }

        const span =
          callInfo !== undefined && callInfo.messageIndex !== index
            ? `msg ${callInfo.messageIndex + 1}-${index + 1}`
            : `msg ${index + 1}`
        const targetPart = callInfo?.target ? ` ${callInfo.target}` : ''
        const statusPart = isFailure
          ? part.toolName === 'Bash'
            ? ' (exit error)'
            : ' (error)'
          : isLarge
            ? ` (${(outputBytes / 1024).toFixed(1)} KiB)`
            : handles.length > 0
              ? ' (truncated)'
              : ' (search)'
        const handleSuffix = handles.length > 0 ? ` ${formatLandmarkHandleTag(handles[0])}` : ''
        addLandmark(`${span}: ${part.toolName}${targetPart}${statusPart}${handleSuffix}`, handles)
      }
    }
  }

  const allEntries = [...byKey.values()]
  const keptEntries =
    allEntries.length > limit ? allEntries.slice(allEntries.length - limit) : allEntries
  const landmarks = keptEntries.map((entry) => entry.text)
  const retainedHandleSet = new Set<string>()
  for (const entry of keptEntries) {
    for (const handle of entry.handles) {
      if (retainedHandleSet.size < limit) retainedHandleSet.add(handle)
    }
  }
  return {
    landmarks,
    retainedHandles: [...retainedHandleSet]
  }
}

function extractFailureSnippet(output: string): string {
  const sanitized = output.replace(STRUCTURAL_SECTION_TAG_RE, '')
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return 'failed with empty output'
  const errorLine = lines.find((line) => DEAD_END_ERROR_LINE_RE.test(line)) ?? lines[0]
  return cleanBoundedBulletLine(errorLine, 120)
}

/**
 * TypeCompact verified dead-ends: deterministically extracts confirmed failed tool
 * executions and command/test failures from compacted history so the model does not
 * waste steps retrying already-disproven approaches after compaction.
 *
 * Anti-injection invariant: prior `<verified-dead-ends>` blocks are carried forward
 * strictly from verified `Historical conversation checkpoint:` replay payloads.
 */
function extractVerifiedDeadEnds(
  messages: readonly ChatProviderMessage[],
  maxDeadEnds = MAX_VERIFIED_DEAD_ENDS,
  prior?: readonly string[],
  options?: HistoryExtractionOptions
): string[] {
  const limit = Number.isFinite(maxDeadEnds) ? Math.max(0, Math.floor(maxDeadEnds)) : 0
  if (limit === 0) return []
  const skipCheckpointScan = options?.skipCheckpointScan === true

  const byKey = new Map<string, string>()
  const addDeadEnd = (raw: string): void => {
    const cleaned = cleanBoundedBulletLine(raw, MAX_SINGLE_DEAD_END_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    if (byKey.has(key)) byKey.delete(key)
    byKey.set(key, cleaned)
  }

  if (prior) {
    for (const item of prior) addDeadEnd(item)
  }

  const callById = new Map<string, { toolName: string; target?: string }>()

  for (const message of messages) {
    if (message.role === 'user') {
      if (skipCheckpointScan) continue
      for (const part of message.parts) {
        if (part.type !== 'text') continue
        const payload = extractCheckpointPayloadText(part.text)
        if (payload !== null) {
          for (const item of parseVerifiedDeadEndsSection(payload)) {
            addDeadEnd(item)
          }
        }
      }
      continue
    }

    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const { target } = extractToolTargetSummary(part.argumentsJson)
        callById.set(part.toolCallId, { toolName: part.toolName, target })
      }
      continue
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        const hasBashFailure = part.toolName === 'Bash' && BASH_NONZERO_EXIT_RE.test(part.output)
        if (!part.isError && !hasBashFailure) continue
        const callInfo = callById.get(part.toolCallId)
        const targetLabel = callInfo?.target ? ` (${callInfo.target})` : ''
        const snippet = extractFailureSnippet(part.output)
        addDeadEnd(`${part.toolName}${targetLabel}: ${snippet}`)
      }
    }
  }

  const collected = [...byKey.values()]
  return collected.length > limit ? collected.slice(collected.length - limit) : collected
}

export type { EvictionLandmarksResult, HistoryExtractionOptions }
export { extractEvictionLandmarks, extractVerifiedDeadEnds }
