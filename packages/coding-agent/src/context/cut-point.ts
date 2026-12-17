import { type ChatProviderMessage, safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { estimatePreparedContextTokens } from './context-estimator'

const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384

const FilePathArgumentSchema = z.object({
  file_path: z.string().min(1)
})

interface SerializedFileOperations {
  readFiles: string[]
  modifiedFiles: string[]
}

interface CutPointResult {
  cutIndex: number
  toSummarize: ChatProviderMessage[]
  toKeep: ChatProviderMessage[]
  isSplitTurn: boolean
  turnPrefix: ChatProviderMessage[]
}

interface ShouldTriggerCompactionInput {
  estimatedTokens: number
  lastReportedInputTokens?: number
  contextWindow?: number
  budgetTokens: number | false
  reserveTokens?: number
}

function estimateMessageTokens(message: ChatProviderMessage): number {
  return estimatePreparedContextTokens([message]).estimatedInputTokens
}

/** Tool messages must never start a kept suffix because their preceding assistant tool-call would be separated. */
function isValidCutPoint(message: ChatProviderMessage): boolean {
  return message.role !== 'tool'
}

function findSafeCutPoint(
  messages: readonly ChatProviderMessage[],
  options: { keepRecentTokens: number }
): CutPointResult {
  if (messages.length === 0) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const keepRecentTokens = Number.isFinite(options.keepRecentTokens) ? options.keepRecentTokens : 0
  if (keepRecentTokens <= 0) {
    return {
      cutIndex: messages.length,
      toSummarize: [...messages],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let accumulatedTokens = 0
  let targetIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    accumulatedTokens += estimateMessageTokens(messages[index])
    if (accumulatedTokens >= keepRecentTokens) {
      targetIndex = index
      break
    }
  }

  if (targetIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let cutIndex = -1
  for (let index = targetIndex; index < messages.length; index += 1) {
    if (isValidCutPoint(messages[index])) {
      cutIndex = index
      break
    }
  }

  // Trailing tool results leave no valid cut point at or after targetIndex; walk backwards
  // to the nearest valid boundary so the tool result stays paired with its assistant tool-call.
  if (cutIndex === -1) {
    for (let index = targetIndex - 1; index >= 0; index -= 1) {
      if (isValidCutPoint(messages[index])) {
        cutIndex = index
        break
      }
    }
  }

  if (cutIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const cutMessage = messages[cutIndex]
  if (cutMessage?.role === 'assistant') {
    let turnStartIndex = -1
    for (let index = cutIndex - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') {
        turnStartIndex = index
        break
      }
    }
    if (turnStartIndex !== -1 && turnStartIndex < cutIndex) {
      return {
        cutIndex,
        toSummarize: messages.slice(0, turnStartIndex),
        toKeep: messages.slice(cutIndex),
        isSplitTurn: true,
        turnPrefix: messages.slice(turnStartIndex, cutIndex)
      }
    }
  }

  return {
    cutIndex,
    toSummarize: messages.slice(0, cutIndex),
    toKeep: messages.slice(cutIndex),
    isSplitTurn: false,
    turnPrefix: []
  }
}

function extractFileOperations(
  messages: readonly ChatProviderMessage[],
  prior?: SerializedFileOperations
): SerializedFileOperations {
  const read = new Set<string>()
  const written = new Set<string>()
  const edited = new Set<string>()

  if (prior) {
    for (const filePath of prior.readFiles) {
      if (filePath.length > 0) read.add(filePath)
    }
    for (const filePath of prior.modifiedFiles) {
      if (filePath.length > 0) edited.add(filePath)
    }
  }

  // Track tool-result error flags so failed or denied Write/Edit calls never pollute <modified-files>.
  const erroredToolCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.parts) {
      if (part.type === 'tool-result' && part.isError) {
        erroredToolCallIds.add(part.toolCallId)
      }
    }
  }

  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (part.type !== 'tool-call') continue
      if (part.toolName !== 'Read' && part.toolName !== 'Write' && part.toolName !== 'Edit') {
        continue
      }
      if (erroredToolCallIds.has(part.toolCallId)) continue
      const parsed = FilePathArgumentSchema.safeParse(safeParseJsonObject(part.argumentsJson))
      if (!parsed.success) continue
      const filePath = parsed.data.file_path
      if (part.toolName === 'Read') read.add(filePath)
      else if (part.toolName === 'Write') written.add(filePath)
      else edited.add(filePath)
    }
  }

  const modified = new Set<string>([...written, ...edited])
  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()

  return { readFiles, modifiedFiles }
}

const READ_FILES_SECTION_RE = /<read-files>([\s\S]*?)<\/read-files>/g
const MODIFIED_FILES_SECTION_RE = /<modified-files>([\s\S]*?)<\/modified-files>/g
const FILE_OPS_SECTION_RE =
  /<read-files>[\s\S]*?<\/read-files>|<modified-files>[\s\S]*?<\/modified-files>/g

function formatFileOperationsSection(ops: SerializedFileOperations): string {
  const sections: string[] = []
  if (ops.readFiles.length > 0) {
    sections.push(`<read-files>\n${ops.readFiles.join('\n')}\n</read-files>`)
  }
  if (ops.modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${ops.modifiedFiles.join('\n')}\n</modified-files>`)
  }
  return sections.join('\n\n')
}

function collectSectionPaths(text: string, pattern: RegExp, target: Set<string>): void {
  for (const match of text.matchAll(pattern)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (trimmed.length > 0) target.add(trimmed)
    }
  }
}

function parseFileOperationsSection(text: string): SerializedFileOperations {
  const read = new Set<string>()
  const modified = new Set<string>()
  collectSectionPaths(text, READ_FILES_SECTION_RE, read)
  collectSectionPaths(text, MODIFIED_FILES_SECTION_RE, modified)
  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()
  return { readFiles, modifiedFiles }
}

function stripFileOperationsSection(text: string): string {
  const stripped = text.replace(FILE_OPS_SECTION_RE, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function shouldTriggerCompaction(input: ShouldTriggerCompactionInput): boolean {
  const estimated = Number.isFinite(input.estimatedTokens) ? Math.max(0, input.estimatedTokens) : 0
  const reported =
    input.lastReportedInputTokens !== undefined &&
    Number.isFinite(input.lastReportedInputTokens) &&
    input.lastReportedInputTokens > 0
      ? input.lastReportedInputTokens
      : 0
  const effectiveTokens = Math.max(estimated, reported)

  const reserveTokens =
    input.reserveTokens !== undefined &&
    Number.isFinite(input.reserveTokens) &&
    input.reserveTokens >= 0
      ? input.reserveTokens
      : DEFAULT_COMPACTION_RESERVE_TOKENS

  const windowLimit =
    input.contextWindow !== undefined &&
    Number.isSafeInteger(input.contextWindow) &&
    input.contextWindow > 0
      ? Math.max(1, input.contextWindow - reserveTokens)
      : undefined

  const budgetLimit =
    input.budgetTokens !== false && Number.isFinite(input.budgetTokens) && input.budgetTokens > 0
      ? input.budgetTokens
      : undefined

  let threshold: number | undefined
  if (windowLimit !== undefined && budgetLimit !== undefined) {
    threshold = Math.min(windowLimit, budgetLimit)
  } else if (windowLimit !== undefined) {
    threshold = windowLimit
  } else if (budgetLimit !== undefined) {
    threshold = budgetLimit
  }

  return threshold !== undefined && effectiveTokens > threshold
}

export type { CutPointResult, SerializedFileOperations, ShouldTriggerCompactionInput }
export {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  estimateMessageTokens,
  extractFileOperations,
  findSafeCutPoint,
  formatFileOperationsSection,
  isValidCutPoint,
  parseFileOperationsSection,
  shouldTriggerCompaction,
  stripFileOperationsSection
}
