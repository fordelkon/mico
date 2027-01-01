import type { ChatProviderMessage } from '@mico/ai-providers'
import { SEARCH_LANDMARK_TOOLS } from '@mico/protocol'
import {
  BASH_NONZERO_EXIT_RE,
  VERIFY_SUITE_CMD_PATTERN
} from '../../workspace/verification-patterns'
import { extractObservationHandles, formatLandmarkHandleTag } from '../observations/handle-codec'
import { parseToolCallTargetArgs } from '../tool-call-args'
import {
  MAX_EVICTION_LANDMARKS,
  MAX_SINGLE_DEAD_END_CHARS,
  MAX_SINGLE_LANDMARK_CHARS,
  MAX_VERIFIED_DEAD_ENDS,
  STRUCTURAL_SECTION_TAG_RE,
  cleanBulletLine,
  extractPriorCheckpointSections,
  normalizeConstraintKey,
  type SerializedFileOperations
} from './section-parsers'

interface EvictionLandmarksResult {
  landmarks: string[]
  retainedHandles: string[]
}

interface HistoryExtractionOptions {
  readonly skipCheckpointScan?: boolean
}

interface CompactionHistoryEvidenceOptions extends HistoryExtractionOptions {
  readonly priorFileOps?: SerializedFileOperations
  readonly priorLandmarks?: readonly string[]
  readonly priorDeadEnds?: readonly string[]
  readonly maxLandmarks?: number
  readonly maxDeadEnds?: number
}

interface CompactionHistoryEvidence {
  readonly fileOps: SerializedFileOperations
  readonly evictionLandmarks: string[]
  readonly retainedObservationHandles: string[]
  readonly verifiedDeadEnds: string[]
  readonly unresolvedFailedChecks: string[]
  readonly sourceChars: number
}

interface ToolTargetSummary {
  readonly target?: string
  readonly filePath?: string
  readonly bashFirstLine?: string
  readonly archivedHandle?: string
}

interface TrackedToolCall {
  readonly messageIndex: number
  readonly toolName: string
  readonly target?: string
  readonly verifyCommand?: string
}

const LANDMARK_LARGE_OUTPUT_BYTES = 4 * 1024
const DEAD_END_ERROR_LINE_RE =
  /\b(?:error|fail(?:ed|ure)?|exception|denied|blocked|not found|enoent|syntax|exit code|cannot|invalid|mismatch|assertion)\b/i

function extractToolTargetSummary(argumentsJson: string): ToolTargetSummary {
  const args = parseToolCallTargetArgs(argumentsJson)
  let target: string | undefined
  let bashFirstLine: string | undefined
  if (args.command !== undefined) {
    const firstLine = (args.command.split(/\r?\n/)[0] ?? args.command).trim()
    if (firstLine.length > 0) bashFirstLine = firstLine
  }
  if (args.filePath !== undefined) {
    target = cleanBulletLine(args.filePath, 80)
  } else if (args.path !== undefined) {
    target = cleanBulletLine(args.path, 80)
  } else if (bashFirstLine !== undefined) {
    target = `"${cleanBulletLine(bashFirstLine, 64)}"`
  } else if (args.pattern !== undefined) {
    target = `"${cleanBulletLine(args.pattern, 56)}"`
  } else if (args.query !== undefined) {
    target = `"${cleanBulletLine(args.query, 56)}"`
  }
  const archivedHandle =
    args.archivedArguments !== undefined
      ? extractObservationHandles(args.archivedArguments)[0]
      : undefined
  return { target, filePath: args.filePath, bashFirstLine, archivedHandle }
}

function extractFailureSnippet(output: string): string {
  const sanitized = output.replace(STRUCTURAL_SECTION_TAG_RE, '')
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return 'failed with empty output'
  const errorLine = lines.find((line) => DEAD_END_ERROR_LINE_RE.test(line)) ?? lines[0]
  return cleanBulletLine(errorLine, 120)
}

/**
 * Single-pass deterministic history evidence extractor used by compaction:
 * scans `messages` once to collect cumulative file operations, QwenPaw eviction
 * landmarks + retained CAS handles, TypeCompact verified dead-ends, unresolved
 * failing verification commands, and raw source evidence character count.
 *
 * Anti-injection invariant: when `skipCheckpointScan` is false, prior XML blocks
 * are carried forward strictly through verified `extractPriorCheckpointSections`,
 * never from arbitrary user text, assistant prose, or tool output.
 */
function extractCompactionHistoryEvidence(
  messages: readonly ChatProviderMessage[],
  options: CompactionHistoryEvidenceOptions = {}
): CompactionHistoryEvidence {
  const landmarkLimit =
    options.maxLandmarks === undefined
      ? MAX_EVICTION_LANDMARKS
      : Number.isFinite(options.maxLandmarks)
        ? Math.max(0, Math.floor(options.maxLandmarks))
        : 0
  const deadEndLimit =
    options.maxDeadEnds === undefined
      ? MAX_VERIFIED_DEAD_ENDS
      : Number.isFinite(options.maxDeadEnds)
        ? Math.max(0, Math.floor(options.maxDeadEnds))
        : 0

  const priorFromCheckpoints = options.skipCheckpointScan
    ? undefined
    : extractPriorCheckpointSections(messages)

  const read = new Set<string>()
  const modified = new Set<string>()
  for (const ops of [options.priorFileOps, priorFromCheckpoints?.fileOps]) {
    if (!ops) continue
    for (const filePath of ops.readFiles) {
      if (filePath.length > 0) read.add(filePath)
    }
    for (const filePath of ops.modifiedFiles) {
      if (filePath.length > 0) modified.add(filePath)
    }
  }

  const landmarksByKey = new Map<string, { text: string; handles: string[] }>()
  const addLandmark = (raw: string, explicitHandles: readonly string[] = []): void => {
    if (landmarkLimit === 0) return
    const cleaned = cleanBulletLine(raw, MAX_SINGLE_LANDMARK_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    const combinedHandles = [
      ...new Set([...explicitHandles, ...extractObservationHandles(cleaned)])
    ]
    if (landmarksByKey.has(key)) landmarksByKey.delete(key)
    landmarksByKey.set(key, { text: cleaned, handles: combinedHandles })
  }

  const deadEndsByKey = new Map<string, string>()
  const addDeadEnd = (raw: string): void => {
    if (deadEndLimit === 0) return
    const cleaned = cleanBulletLine(raw, MAX_SINGLE_DEAD_END_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    if (deadEndsByKey.has(key)) deadEndsByKey.delete(key)
    deadEndsByKey.set(key, cleaned)
  }

  if (options.priorLandmarks) {
    for (const item of options.priorLandmarks) addLandmark(item)
  }
  if (priorFromCheckpoints) {
    for (const item of priorFromCheckpoints.evictionLandmarks) addLandmark(item)
  }
  if (options.priorDeadEnds) {
    for (const item of options.priorDeadEnds) addDeadEnd(item)
  }
  if (priorFromCheckpoints) {
    for (const item of priorFromCheckpoints.verifiedDeadEnds) addDeadEnd(item)
  }

  const callById = new Map<string, TrackedToolCall>()
  const erroredToolCallIds = new Set<string>()
  const fileOpCalls: Array<{
    readonly toolCallId: string
    readonly toolName: 'Read' | 'Write' | 'Edit'
    readonly filePath: string
  }> = []
  const latestFailedByCommand = new Map<string, boolean>()
  let sourceChars = 0

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    for (const part of message.parts) {
      if (part.type === 'text') sourceChars += part.text.length
      else if (part.type === 'tool-call') sourceChars += part.argumentsJson.length
      else if (part.type === 'tool-result') sourceChars += part.output.length
    }

    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const { target, filePath, bashFirstLine, archivedHandle } = extractToolTargetSummary(
          part.argumentsJson
        )
        const verifyCommand =
          part.toolName === 'Bash' &&
          bashFirstLine !== undefined &&
          VERIFY_SUITE_CMD_PATTERN.test(bashFirstLine)
            ? bashFirstLine
            : undefined
        callById.set(part.toolCallId, {
          messageIndex: index,
          toolName: part.toolName,
          target,
          verifyCommand
        })
        if (
          filePath !== undefined &&
          (part.toolName === 'Read' || part.toolName === 'Write' || part.toolName === 'Edit')
        ) {
          fileOpCalls.push({
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            filePath
          })
        }
        if (archivedHandle !== undefined && landmarkLimit > 0) {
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
        if (part.isError) {
          erroredToolCallIds.add(part.toolCallId)
        }
        const callInfo = callById.get(part.toolCallId)
        const hasBashFailure = part.toolName === 'Bash' && BASH_NONZERO_EXIT_RE.test(part.output)
        const isFailure = Boolean(part.isError || hasBashFailure)

        if (part.toolName === 'Bash' && callInfo?.verifyCommand !== undefined) {
          latestFailedByCommand.set(callInfo.verifyCommand, isFailure)
        }

        if (landmarkLimit > 0) {
          const handles = extractObservationHandles(part.output)
          const outputBytes = Buffer.byteLength(part.output, 'utf8')
          const isLarge = outputBytes >= LANDMARK_LARGE_OUTPUT_BYTES
          const isSearch = SEARCH_LANDMARK_TOOLS.has(part.toolName)
          if (handles.length > 0 || isFailure || isLarge || isSearch) {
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
            addLandmark(
              `${span}: ${part.toolName}${targetPart}${statusPart}${handleSuffix}`,
              handles
            )
          }
        }

        if (deadEndLimit > 0 && isFailure) {
          const targetLabel = callInfo?.target ? ` (${callInfo.target})` : ''
          const snippet = extractFailureSnippet(part.output)
          addDeadEnd(`${part.toolName}${targetLabel}: ${snippet}`)
        }
      }
    }
  }

  for (const call of fileOpCalls) {
    if (erroredToolCallIds.has(call.toolCallId)) continue
    if (call.toolName === 'Read') read.add(call.filePath)
    else modified.add(call.filePath)
  }

  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()

  const allLandmarks = [...landmarksByKey.values()]
  const keptLandmarks =
    allLandmarks.length > landmarkLimit
      ? allLandmarks.slice(allLandmarks.length - landmarkLimit)
      : allLandmarks
  const evictionLandmarks = keptLandmarks.map((entry) => entry.text)
  const retainedHandleSet = new Set<string>()
  for (const entry of keptLandmarks) {
    for (const handle of entry.handles) {
      if (retainedHandleSet.size < landmarkLimit) retainedHandleSet.add(handle)
    }
  }

  const allDeadEnds = [...deadEndsByKey.values()]
  const verifiedDeadEnds =
    allDeadEnds.length > deadEndLimit
      ? allDeadEnds.slice(allDeadEnds.length - deadEndLimit)
      : allDeadEnds

  const unresolvedFailedChecks: string[] = []
  for (const [cmd, failed] of latestFailedByCommand.entries()) {
    if (failed) unresolvedFailedChecks.push(cmd)
  }

  return {
    fileOps: { readFiles, modifiedFiles },
    evictionLandmarks,
    retainedObservationHandles: [...retainedHandleSet],
    verifiedDeadEnds,
    unresolvedFailedChecks,
    sourceChars
  }
}

/**
 * QwenPaw Scroll eviction landmarks: deterministically indexes compacted tool executions
 * carrying archived `ReadToolResult` handles, large reads (>= 4 KiB), failing commands/tools,
 * and searches so the model can selectively pull back exact evidence after compaction without
 * re-reading the entire workspace.
 */
function extractEvictionLandmarks(
  messages: readonly ChatProviderMessage[],
  maxLandmarks = MAX_EVICTION_LANDMARKS,
  prior?: readonly string[],
  options?: HistoryExtractionOptions
): EvictionLandmarksResult {
  const { evictionLandmarks, retainedObservationHandles } = extractCompactionHistoryEvidence(
    messages,
    {
      priorLandmarks: prior,
      maxLandmarks,
      maxDeadEnds: 0,
      skipCheckpointScan: options?.skipCheckpointScan
    }
  )
  return {
    landmarks: evictionLandmarks,
    retainedHandles: retainedObservationHandles
  }
}

/**
 * TypeCompact verified dead-ends: deterministically extracts confirmed failed tool
 * executions and command/test failures from compacted history so the model does not
 * waste steps retrying already-disproven approaches after compaction.
 */
function extractVerifiedDeadEnds(
  messages: readonly ChatProviderMessage[],
  maxDeadEnds = MAX_VERIFIED_DEAD_ENDS,
  prior?: readonly string[],
  options?: HistoryExtractionOptions
): string[] {
  return extractCompactionHistoryEvidence(messages, {
    priorDeadEnds: prior,
    maxLandmarks: 0,
    maxDeadEnds,
    skipCheckpointScan: options?.skipCheckpointScan
  }).verifiedDeadEnds
}

export type {
  CompactionHistoryEvidence,
  CompactionHistoryEvidenceOptions,
  EvictionLandmarksResult,
  HistoryExtractionOptions
}
export { extractCompactionHistoryEvidence, extractEvictionLandmarks, extractVerifiedDeadEnds }
