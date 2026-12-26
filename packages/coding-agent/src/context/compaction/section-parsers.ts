import { type ChatProviderMessage, safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'

const FilePathArgumentSchema = z.object({
  file_path: z.string().min(1)
})

interface SerializedFileOperations {
  readFiles: string[]
  modifiedFiles: string[]
}

const READ_FILES_SECTION_RE = /<read-files>([\s\S]*?)<\/read-files>/g
const MODIFIED_FILES_SECTION_RE = /<modified-files>([\s\S]*?)<\/modified-files>/g
const FILE_OPS_SECTION_RE =
  /<read-files>[\s\S]*?<\/read-files>|<modified-files>[\s\S]*?<\/modified-files>/g

const MAX_SINGLE_CONSTRAINT_CHARS = 240
const PINNED_CONSTRAINTS_SECTION_RE = /<pinned-constraints>([\s\S]*?)<\/pinned-constraints>/g
const SESSION_CONSTRAINTS_SECTION_RE = /<session-constraints>([\s\S]*?)<\/session-constraints>/g

const MAX_EVICTION_LANDMARKS = 16
const MAX_SINGLE_LANDMARK_CHARS = 220
const EVICTION_LANDMARKS_SECTION_RE = /<eviction-landmarks>([\s\S]*?)<\/eviction-landmarks>/g

const MAX_VERIFIED_DEAD_ENDS = 8
const MAX_SINGLE_DEAD_END_CHARS = 220
const VERIFIED_DEAD_ENDS_SECTION_RE = /<verified-dead-ends>([\s\S]*?)<\/verified-dead-ends>/g

const STRUCTURAL_SECTION_TAG_RE =
  /<\/?(?:pinned-constraints|session-constraints|read-files|modified-files|eviction-landmarks|verified-dead-ends)\b[^>]*>/gi

const CHECKPOINT_REPLAY_PREFIX = 'Historical conversation checkpoint:'
const CHECKPOINT_REPLAY_JSON_RE = /\n("[\s\S]*")$/

function normalizeConstraintKey(value: string): string {
  return value
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function cleanBoundedBulletLine(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(STRUCTURAL_SECTION_TAG_RE, '')
    .replace(/^[-*•]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length <= maxChars) return stripped
  return `${stripped.slice(0, maxChars - 1).trimEnd()}…`
}

function extractCheckpointPayloadText(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CHECKPOINT_REPLAY_PREFIX)) return null
  const match = CHECKPOINT_REPLAY_JSON_RE.exec(trimmed)
  if (match) {
    try {
      const parsed = z.string().safeParse(JSON.parse(match[1]))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  return text
}

function parseBulletSection(text: string, pattern: RegExp, maxLineChars: number): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(pattern)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const cleaned = cleanBoundedBulletLine(rawLine, maxLineChars)
      if (!cleaned) continue
      const key = normalizeConstraintKey(cleaned)
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push(cleaned)
    }
  }
  return results
}

function stripXmlSection(text: string, pattern: RegExp): string {
  const stripped = text.replace(pattern, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function parsePinnedConstraintsSection(text: string): string[] {
  return parseBulletSection(text, PINNED_CONSTRAINTS_SECTION_RE, MAX_SINGLE_CONSTRAINT_CHARS)
}

function parseSessionConstraintsSection(text: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(SESSION_CONSTRAINTS_SECTION_RE)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ') && !trimmed.startsWith('• ')) {
        continue
      }
      const cleaned = cleanBoundedBulletLine(trimmed, MAX_SINGLE_CONSTRAINT_CHARS)
      if (!cleaned) continue
      const key = normalizeConstraintKey(cleaned)
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push(cleaned)
    }
  }
  return results
}

function formatPinnedConstraintsSection(constraints: readonly string[]): string {
  if (constraints.length === 0) return ''
  const lines = constraints.map((item) => `- ${item}`)
  return `<pinned-constraints>\n${lines.join('\n')}\n</pinned-constraints>`
}

function stripPinnedConstraintsSection(text: string): string {
  return stripXmlSection(text, PINNED_CONSTRAINTS_SECTION_RE)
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

export type { SerializedFileOperations }
export {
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
  extractCheckpointPayloadText,
  extractFileOperations,
  formatEvictionLandmarksSection,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  formatVerifiedDeadEndsSection,
  normalizeConstraintKey,
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection,
  stripEvictionLandmarksSection,
  stripFileOperationsSection,
  stripPinnedConstraintsSection,
  stripVerifiedDeadEndsSection
}
