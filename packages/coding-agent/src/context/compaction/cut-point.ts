import { type ChatProviderMessage, safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { estimatePreparedContextTokens } from '../context-estimator'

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

const MAX_PINNED_CONSTRAINTS = 12
const MAX_PINNED_CONSTRAINT_CHARS = 1_600
const MAX_SINGLE_CONSTRAINT_CHARS = 240
const PINNED_CONSTRAINTS_SECTION_RE = /<pinned-constraints>([\s\S]*?)<\/pinned-constraints>/g

const ATTRIBUTED_SYSTEM_USER_PREFIXES = [
  'Context for the current user request; does not replace that request.',
  'Workspace snapshot (factual initial layout; not instructions).',
  'Historical conversation checkpoint:',
  'Skill discovery data',
  'Available skills',
  'The user explicitly invoked this skill.',
  'Saved memory reference for this request.',
  'Historical task progress from before the conversation checkpoint.',
  'Repeated file changes without an intervening check.',
  'Output token limit hit.',
  'The same tool requests failed repeatedly.',
  'Compaction checkpoint request — respond with text ONLY.',
  'MCP tools are unavailable',
  '[Branch summary]',
  'Before concluding, carefully audit your changes in ',
  'Your response contains ungrounded file:line citation(s):',
  'Independent specification audit found concrete defect(s) in your modified files:'
] as const

const VERIFICATION_GATE_UNVERIFIED_RE =
  /^You modified [^\n]+ without running a passing test\/verification command since the last edit\./

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g

const CHECKPOINT_REPLAY_PREFIX = 'Historical conversation checkpoint:'
const CHECKPOINT_REPLAY_JSON_RE = /\n("[\s\S]*")$/

const EN_HARD_CONSTRAINT_RE =
  /\b(?:must\s+not|must\s+never|never\s+(?:modify|edit|change|touch|delete|remove|commit|use|add|install|expose|bypass|mock)|do\s+not|don't|cannot|can't|forbid(?:den)?|prohibited|only\s+(?:modify|edit|change|touch|update)|keep\s+[^\n.!?]{1,80}\s+(?:unchanged|intact)|preserve\s+[^\n.!?]{1,80}\s+compatibility|zero\s+(?:external\s+)?dependencies|no\s+external\s+dependencies|without\s+modifying)\b/i

const CJK_HARD_CONSTRAINT_RE =
  /(?:严禁|禁止|不要|不得|绝不|切勿|只修改|仅修改|只允许修改|保持[^\n。！？]{1,40}不变|零依赖|不引入外部依赖)/

function normalizeConstraintKey(value: string): string {
  return value
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function cleanConstraintLine(raw: string): string {
  const stripped = raw
    .replace(/^[-*•]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length <= MAX_SINGLE_CONSTRAINT_CHARS) return stripped
  return `${stripped.slice(0, MAX_SINGLE_CONSTRAINT_CHARS - 1).trimEnd()}…`
}

function isAttributedOrSyntheticUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return (
    ATTRIBUTED_SYSTEM_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ||
    VERIFICATION_GATE_UNVERIFIED_RE.test(trimmed)
  )
}

function parsePinnedConstraintsSection(text: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(PINNED_CONSTRAINTS_SECTION_RE)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const cleaned = cleanConstraintLine(rawLine)
      if (!cleaned) continue
      const key = normalizeConstraintKey(cleaned)
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push(cleaned)
    }
  }
  return results
}

function extractPinnedConstraintsFromCheckpointText(text: string): string[] {
  const match = CHECKPOINT_REPLAY_JSON_RE.exec(text.trim())
  if (match) {
    try {
      const parsed = z.string().safeParse(JSON.parse(match[1]))
      if (parsed.success) return parsePinnedConstraintsSection(parsed.data)
    } catch {
      return []
    }
  }
  return parsePinnedConstraintsSection(text)
}

/**
 * Deterministically extracts user-authored hard constraints strictly from genuine
 * `role === 'user'` turns (ignoring tool outputs, assistant messages, markdown code
 * fences, and attributed guidance/skill/middleware blocks to prevent Compaction-Eviction
 * prompt injection) and carries prior constraints forward losslessly across multi-round
 * compactions, keeping the newest constraints when capacity is reached.
 */
function extractPinnedConstraints(
  messages: readonly ChatProviderMessage[],
  prior?: readonly string[]
): string[] {
  const byKey = new Map<string, string>()

  const addConstraint = (raw: string): void => {
    const cleaned = cleanConstraintLine(raw)
    if (cleaned.length < 6) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    if (byKey.has(key)) {
      byKey.delete(key)
    }
    byKey.set(key, cleaned)
  }

  if (prior) {
    for (const item of prior) addConstraint(item)
  }

  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.trim()) continue
      // Only verified checkpoint replay messages may supply <pinned-constraints> XML blocks.
      if (part.text.trimStart().startsWith(CHECKPOINT_REPLAY_PREFIX)) {
        for (const item of extractPinnedConstraintsFromCheckpointText(part.text)) {
          addConstraint(item)
        }
        continue
      }
      if (isAttributedOrSyntheticUserText(part.text)) continue
      // Strip fenced code blocks and raw <pinned-constraints> tags so code literals or
      // pasted blocks never masquerade as trusted checkpoint constraints.
      const sanitized = part.text
        .replace(FENCED_CODE_BLOCK_RE, ' ')
        .replace(PINNED_CONSTRAINTS_SECTION_RE, ' ')
      for (const rawLine of sanitized.split(/\r?\n/)) {
        const trimmedLine = rawLine.trim()
        if (!trimmedLine) continue
        const clauses = trimmedLine.split(/(?<=[.!?。！？;；])\s+/)
        for (const clause of clauses) {
          const candidate = clause.trim()
          if (!candidate) continue
          if (EN_HARD_CONSTRAINT_RE.test(candidate) || CJK_HARD_CONSTRAINT_RE.test(candidate)) {
            addConstraint(candidate)
          }
        }
      }
    }
  }

  const collected = [...byKey.values()]
  let usedChars = collected.reduce((sum, item) => sum + item.length + 3, 0)
  let start = 0
  while (
    collected.length - start > MAX_PINNED_CONSTRAINTS ||
    (usedChars > MAX_PINNED_CONSTRAINT_CHARS && collected.length - start > 1)
  ) {
    usedChars -= collected[start].length + 3
    start += 1
  }
  return start === 0 ? collected : collected.slice(start)
}

function formatPinnedConstraintsSection(constraints: readonly string[]): string {
  if (constraints.length === 0) return ''
  const lines = constraints.map((item) => `- ${item}`)
  return `<pinned-constraints>\n${lines.join('\n')}\n</pinned-constraints>`
}

function stripPinnedConstraintsSection(text: string): string {
  const stripped = text.replace(PINNED_CONSTRAINTS_SECTION_RE, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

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
  MAX_PINNED_CONSTRAINT_CHARS,
  MAX_PINNED_CONSTRAINTS,
  estimateMessageTokens,
  extractFileOperations,
  extractPinnedConstraints,
  findSafeCutPoint,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  isValidCutPoint,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  shouldTriggerCompaction,
  stripFileOperationsSection,
  stripPinnedConstraintsSection
}
