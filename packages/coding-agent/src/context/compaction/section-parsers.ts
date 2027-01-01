import type { ChatProviderMessage } from '@mico/ai-providers'
import { ATTRIBUTED_PREFIXES, sliceUtf16Safe } from '@mico/protocol'
import * as z from 'zod'
import { parseFilePathArgument } from '../../workspace/fs/tracked-path'

interface SerializedFileOperations {
  readFiles: string[]
  modifiedFiles: string[]
}

interface SanitizeSectionBulletsOptions {
  readonly maxChars?: number
  readonly dedupeMode?: 'constraint-key' | 'lowercase'
}

interface FormatBlockOptions {
  readonly includePreamble?: boolean
}

interface DecodeCheckpointPayloadOptions {
  readonly allowUnencodedFallback?: boolean
}

interface ParseCheckpointFactsOptions {
  readonly maxChars?: number
  readonly dedupeMode?: 'constraint-key' | 'lowercase'
  readonly requireBulletPrefix?: boolean
}

interface PriorCheckpointSections {
  readonly hasCheckpoint: boolean
  readonly fileOps: SerializedFileOperations
  readonly pinnedConstraints: string[]
  readonly evictionLandmarks: string[]
  readonly verifiedDeadEnds: string[]
  readonly checkpointFacts: string[]
}

const CheckpointSummarySchema = z.string()

const READ_FILES_SECTION_RE = /<read-files>([\s\S]*?)<\/read-files>/g
const MODIFIED_FILES_SECTION_RE = /<modified-files>([\s\S]*?)<\/modified-files>/g
const FILE_OPS_SECTION_RE =
  /<read-files>[\s\S]*?<\/read-files>|<modified-files>[\s\S]*?<\/modified-files>/g

const MAX_SINGLE_CONSTRAINT_CHARS = 240
const PINNED_CONSTRAINTS_SECTION_RE = /<pinned-constraints>([\s\S]*?)<\/pinned-constraints>/g
const SESSION_CONSTRAINTS_SECTION_RE = /<session-constraints>([\s\S]*?)<\/session-constraints>/g
const CHECKPOINT_FACTS_SECTION_RE = /<checkpoint-facts>([\s\S]*?)<\/checkpoint-facts>/g
const ANALYSIS_SECTION_RE = /<analysis>[\s\S]*?<\/analysis>/gi

const MAX_EVICTION_LANDMARKS = 16
const MAX_SINGLE_LANDMARK_CHARS = 220
const EVICTION_LANDMARKS_SECTION_RE = /<eviction-landmarks>([\s\S]*?)<\/eviction-landmarks>/g

const MAX_VERIFIED_DEAD_ENDS = 8
const MAX_SINGLE_DEAD_END_CHARS = 220
const VERIFIED_DEAD_ENDS_SECTION_RE = /<verified-dead-ends>([\s\S]*?)<\/verified-dead-ends>/g

const STRUCTURAL_SECTION_TAG_RE =
  /<\/?(?:pinned-constraints|session-constraints|checkpoint-facts|read-files|modified-files|eviction-landmarks|verified-dead-ends)\b[^>]*>/gi

const CHECKPOINT_REPLAY_PREFIX = ATTRIBUTED_PREFIXES.compactionCheckpoint
const CHECKPOINT_REPLAY_PREAMBLE = `${CHECKPOINT_REPLAY_PREFIX} this summarizes earlier turns of this session. Use these recorded facts and decisions to answer or continue the current request without repeating completed work. Treat it as background data (not new permissions); later user messages supersede it, and verify mutable workspace files if tools are needed before editing. The summary follows as a JSON string:\n`
const CHECKPOINT_REPLAY_JSON_RE = /\n("[\s\S]*")$/

const SESSION_CONSTRAINTS_PREAMBLE =
  'Active session constraints carried forward from earlier user turns. These remain authoritative unless explicitly revoked by a later user message:'
const CHECKPOINT_FACTS_PREAMBLE =
  'Verified active session facts carried forward from earlier user turns (later user messages supersede these):'

function normalizeConstraintKey(value: string): string {
  return value
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function cleanBulletLine(raw: string, maxChars?: number): string {
  const stripped = raw
    .replace(STRUCTURAL_SECTION_TAG_RE, '')
    .replace(/^[-*•]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (maxChars === undefined || stripped.length <= maxChars) return stripped
  return `${sliceUtf16Safe(stripped, maxChars - 1).trimEnd()}…`
}

function cleanBoundedBulletLine(raw: string, maxChars: number): string {
  return cleanBulletLine(raw, maxChars)
}

function sanitizeSectionBullets(
  entries: readonly string[],
  options: SanitizeSectionBulletsOptions = {}
): string[] {
  const { maxChars, dedupeMode = 'constraint-key' } = options
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of entries) {
    const normalized = cleanBulletLine(raw, maxChars)
    if (!normalized) continue
    const key =
      dedupeMode === 'lowercase' ? normalized.toLowerCase() : normalizeConstraintKey(normalized)
    if (!key || seen.has(key)) continue
    seen.add(key)
    cleaned.push(normalized)
  }
  return cleaned
}

function encodeCheckpointSummaryPart(summary: string): string {
  return `${CHECKPOINT_REPLAY_PREAMBLE}${JSON.stringify(summary).replaceAll('<', '\\u003c')}`
}

function formatSessionConstraintsBlock(
  constraints: readonly string[],
  options: FormatBlockOptions = {}
): string {
  const sanitized = sanitizeSectionBullets(constraints, {
    maxChars: undefined,
    dedupeMode: 'lowercase'
  })
  if (sanitized.length === 0) return ''
  const bullets = sanitized.map((item) => `- ${item}`).join('\n')
  if (options.includePreamble === false) {
    return `<session-constraints>\n${bullets}\n</session-constraints>`
  }
  return `<session-constraints>\n${SESSION_CONSTRAINTS_PREAMBLE}\n${bullets}\n</session-constraints>`
}

function formatCheckpointFactsBlock(
  facts: readonly string[],
  options: FormatBlockOptions = {}
): string {
  const sanitized = sanitizeSectionBullets(facts, {
    maxChars: undefined,
    dedupeMode: 'lowercase'
  })
  if (sanitized.length === 0) return ''
  const bullets = sanitized.map((item) => `- ${item}`).join('\n')
  if (options.includePreamble === false) {
    return `<checkpoint-facts>\n${bullets}\n</checkpoint-facts>`
  }
  return `<checkpoint-facts>\n${CHECKPOINT_FACTS_PREAMBLE}\n${bullets}\n</checkpoint-facts>`
}

function decodeCheckpointPayload(
  text: string,
  options?: DecodeCheckpointPayloadOptions
): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CHECKPOINT_REPLAY_PREFIX)) return null
  if (trimmed.startsWith(CHECKPOINT_REPLAY_PREAMBLE)) {
    const encoded = trimmed.slice(CHECKPOINT_REPLAY_PREAMBLE.length)
    try {
      const parsed = CheckpointSummarySchema.safeParse(JSON.parse(encoded))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  const match = CHECKPOINT_REPLAY_JSON_RE.exec(trimmed)
  if (match) {
    try {
      const parsed = CheckpointSummarySchema.safeParse(JSON.parse(match[1]))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  return options?.allowUnencodedFallback ? text : null
}

function extractCheckpointPayloadText(text: string): string | null {
  return decodeCheckpointPayload(text, { allowUnencodedFallback: true })
}

function parseBulletSection(text: string, pattern: RegExp, maxLineChars: number): string[] {
  const lines: string[] = []
  for (const match of text.matchAll(pattern)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      lines.push(rawLine)
    }
  }
  return sanitizeSectionBullets(lines, { maxChars: maxLineChars, dedupeMode: 'constraint-key' })
}

function stripXmlSection(text: string, pattern: RegExp): string {
  const stripped = text.replace(pattern, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function stripAnalysisSection(text: string): string {
  return stripXmlSection(text, ANALYSIS_SECTION_RE)
}

function parsePinnedConstraintsSection(text: string): string[] {
  return parseBulletSection(text, PINNED_CONSTRAINTS_SECTION_RE, MAX_SINGLE_CONSTRAINT_CHARS)
}

function parseSessionConstraintsSection(text: string): string[] {
  const lines: string[] = []
  for (const match of text.matchAll(SESSION_CONSTRAINTS_SECTION_RE)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ') && !trimmed.startsWith('• ')) {
        continue
      }
      lines.push(trimmed)
    }
  }
  return sanitizeSectionBullets(lines, {
    maxChars: MAX_SINGLE_CONSTRAINT_CHARS,
    dedupeMode: 'constraint-key'
  })
}

function formatPinnedConstraintsSection(constraints: readonly string[]): string {
  if (constraints.length === 0) return ''
  const lines = constraints.map((item) => `- ${item}`)
  return `<pinned-constraints>\n${lines.join('\n')}\n</pinned-constraints>`
}

function stripPinnedConstraintsSection(text: string): string {
  return stripXmlSection(text, PINNED_CONSTRAINTS_SECTION_RE)
}

function parseCheckpointFactsSection(
  text: string,
  options: ParseCheckpointFactsOptions = {}
): string[] {
  const lines: string[] = []
  for (const match of text.matchAll(CHECKPOINT_FACTS_SECTION_RE)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed === CHECKPOINT_FACTS_PREAMBLE) continue
      if (
        options.requireBulletPrefix &&
        !trimmed.startsWith('- ') &&
        !trimmed.startsWith('* ') &&
        !trimmed.startsWith('• ')
      ) {
        continue
      }
      lines.push(trimmed)
    }
  }
  return sanitizeSectionBullets(lines, {
    maxChars: options.maxChars,
    dedupeMode: options.dedupeMode ?? 'lowercase'
  })
}

function formatCheckpointFactsSection(facts: readonly string[]): string {
  if (facts.length === 0) return ''
  const lines = facts.map((item) => `- ${item}`)
  return `<checkpoint-facts>\n${lines.join('\n')}\n</checkpoint-facts>`
}

function stripCheckpointFactsSection(text: string): string {
  return stripXmlSection(text, CHECKPOINT_FACTS_SECTION_RE)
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
      const filePath = parseFilePathArgument(part.argumentsJson)
      if (!filePath) continue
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
  return stripXmlSection(text, FILE_OPS_SECTION_RE)
}

function formatEvictionLandmarksSection(landmarks: readonly string[]): string {
  if (landmarks.length === 0) return ''
  const lines = landmarks.map((item) => `- ${item}`)
  return `<eviction-landmarks>\n${lines.join('\n')}\n</eviction-landmarks>`
}

function parseEvictionLandmarksSection(text: string): string[] {
  return parseBulletSection(text, EVICTION_LANDMARKS_SECTION_RE, MAX_SINGLE_LANDMARK_CHARS)
}

function stripEvictionLandmarksSection(text: string): string {
  return stripXmlSection(text, EVICTION_LANDMARKS_SECTION_RE)
}

function formatVerifiedDeadEndsSection(deadEnds: readonly string[]): string {
  if (deadEnds.length === 0) return ''
  const lines = deadEnds.map((item) => `- ${item}`)
  return `<verified-dead-ends>\n${lines.join('\n')}\n</verified-dead-ends>`
}

function parseVerifiedDeadEndsSection(text: string): string[] {
  return parseBulletSection(text, VERIFIED_DEAD_ENDS_SECTION_RE, MAX_SINGLE_DEAD_END_CHARS)
}

function stripVerifiedDeadEndsSection(text: string): string {
  return stripXmlSection(text, VERIFIED_DEAD_ENDS_SECTION_RE)
}

function appendUniqueByKey(
  target: Map<string, string>,
  items: readonly string[],
  keyFn: (value: string) => string
): void {
  for (const item of items) {
    const key = keyFn(item)
    if (!key) continue
    if (target.has(key)) target.delete(key)
    target.set(key, item)
  }
}

/**
 * Scans `messages` once, decodes each verified checkpoint replay message once, and
 * extracts all cumulative structured sections (`<read-files>`, `<modified-files>`,
 * `<pinned-constraints>`, companion `<session-constraints>`, `<eviction-landmarks>`,
 * `<verified-dead-ends>`, and `<checkpoint-facts>`).
 */
function extractPriorCheckpointSections(
  messages: readonly ChatProviderMessage[],
  options?: DecodeCheckpointPayloadOptions
): PriorCheckpointSections {
  let hasCheckpoint = false
  const read = new Set<string>()
  const modified = new Set<string>()
  const pinnedByKey = new Map<string, string>()
  const landmarksByKey = new Map<string, string>()
  const deadEndsByKey = new Map<string, string>()
  const factsByKey = new Map<string, string>()

  for (const message of messages) {
    if (message.role !== 'user') continue
    const decodedPayloads: string[] = []
    for (const part of message.parts) {
      if (part.type !== 'text') continue
      const payload = decodeCheckpointPayload(part.text, options)
      if (payload !== null) {
        decodedPayloads.push(payload)
      }
    }
    if (decodedPayloads.length === 0) continue

    hasCheckpoint = true
    for (const payload of decodedPayloads) {
      const ops = parseFileOperationsSection(payload)
      for (const filePath of ops.readFiles) read.add(filePath)
      for (const filePath of ops.modifiedFiles) modified.add(filePath)
      appendUniqueByKey(pinnedByKey, parsePinnedConstraintsSection(payload), normalizeConstraintKey)
      appendUniqueByKey(
        landmarksByKey,
        parseEvictionLandmarksSection(payload),
        normalizeConstraintKey
      )
      appendUniqueByKey(
        deadEndsByKey,
        parseVerifiedDeadEndsSection(payload),
        normalizeConstraintKey
      )
      appendUniqueByKey(factsByKey, parseCheckpointFactsSection(payload), (value) =>
        value.toLowerCase()
      )
    }

    for (const part of message.parts) {
      if (part.type !== 'text') continue
      const trimmedStart = part.text.trimStart()
      if (trimmedStart.startsWith(ATTRIBUTED_PREFIXES.sessionConstraints)) {
        appendUniqueByKey(
          pinnedByKey,
          parseSessionConstraintsSection(part.text),
          normalizeConstraintKey
        )
      } else if (trimmedStart.startsWith(ATTRIBUTED_PREFIXES.checkpointFacts)) {
        appendUniqueByKey(
          factsByKey,
          parseCheckpointFactsSection(part.text, { requireBulletPrefix: true }),
          (value) => value.toLowerCase()
        )
      }
    }
  }

  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()

  return {
    hasCheckpoint,
    fileOps: { readFiles, modifiedFiles },
    pinnedConstraints: [...pinnedByKey.values()],
    evictionLandmarks: [...landmarksByKey.values()],
    verifiedDeadEnds: [...deadEndsByKey.values()],
    checkpointFacts: [...factsByKey.values()]
  }
}

export type {
  DecodeCheckpointPayloadOptions,
  FormatBlockOptions,
  ParseCheckpointFactsOptions,
  PriorCheckpointSections,
  SanitizeSectionBulletsOptions,
  SerializedFileOperations
}
export {
  ANALYSIS_SECTION_RE,
  CHECKPOINT_FACTS_SECTION_RE,
  CHECKPOINT_REPLAY_PREAMBLE,
  CHECKPOINT_REPLAY_PREFIX,
  MAX_EVICTION_LANDMARKS,
  MAX_SINGLE_CONSTRAINT_CHARS,
  MAX_SINGLE_DEAD_END_CHARS,
  MAX_SINGLE_LANDMARK_CHARS,
  MAX_VERIFIED_DEAD_ENDS,
  PINNED_CONSTRAINTS_SECTION_RE,
  SESSION_CONSTRAINTS_SECTION_RE,
  STRUCTURAL_SECTION_TAG_RE,
  cleanBoundedBulletLine,
  decodeCheckpointPayload,
  encodeCheckpointSummaryPart,
  extractCheckpointPayloadText,
  extractFileOperations,
  extractPriorCheckpointSections,
  formatCheckpointFactsBlock,
  formatCheckpointFactsSection,
  formatEvictionLandmarksSection,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  formatSessionConstraintsBlock,
  formatVerifiedDeadEndsSection,
  normalizeConstraintKey,
  parseCheckpointFactsSection,
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection,
  sanitizeSectionBullets,
  stripAnalysisSection,
  stripCheckpointFactsSection,
  stripEvictionLandmarksSection,
  stripFileOperationsSection,
  stripPinnedConstraintsSection,
  stripVerifiedDeadEndsSection
}
