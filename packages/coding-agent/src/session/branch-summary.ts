import type { ChatProviderMessage } from '@mico/ai-providers'
import * as z from 'zod'
import { extractFileOperations } from '../context/compaction/section-parsers'
import type { SessionTreeEntry } from './types'

/** Deterministic summary of an abandoned branch ready for `appendBranchSummary`. */
type AbandonedBranchSummary = {
  summary: string
  readFiles: string[]
  modifiedFiles: string[]
}

const MAX_BRANCH_SUMMARY_CHARS = 2_000
const MAX_BRANCH_ACTIONS = 8
const MAX_BRANCH_FAILURES = 6
const MAX_BRANCH_FILES = 12

const ToolSummaryArgSchema = z.object({
  file_path: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  pattern: z.string().min(1).optional()
})

function truncateInline(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`
}

function formatToolCallAction(toolName: string, argumentsJson: string): string {
  try {
    const parsed = ToolSummaryArgSchema.safeParse(JSON.parse(argumentsJson))
    if (parsed.success) {
      const target =
        parsed.data.file_path ?? parsed.data.command ?? parsed.data.pattern ?? parsed.data.path
      if (target) return `${toolName}(${truncateInline(target, 72)})`
    }
  } catch {
    // Fall back to tool name alone if argumentsJson is malformed.
  }
  return `${toolName}()`
}

function summarizeAbandonedBranch(
  entries: readonly SessionTreeEntry[],
  options?: { lesson?: string; includeDetails?: boolean }
): AbandonedBranchSummary | null {
  const trimmedLesson = options?.lesson?.trim() ?? ''
  const includeDetails = options?.includeDetails ?? true
  if (!trimmedLesson && (!includeDetails || entries.length === 0)) return null

  const messages: ChatProviderMessage[] = []
  const readSet = new Set<string>()
  const modifiedSet = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'message') messages.push(entry.message)
    else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      for (const file of entry.readFiles ?? []) readSet.add(file)
      for (const file of entry.modifiedFiles ?? []) modifiedSet.add(file)
    }
  }

  const extractedOps = extractFileOperations(messages)
  for (const file of extractedOps.readFiles) readSet.add(file)
  for (const file of extractedOps.modifiedFiles) modifiedSet.add(file)
  const modifiedFiles = [...modifiedSet].sort()
  const readFiles = [...readSet].filter((file) => !modifiedSet.has(file)).sort()

  const sections: string[] = []
  if (trimmedLesson) sections.push(`Dead-end lesson: ${trimmedLesson}`)

  if (includeDetails && entries.length > 0) {
    const actions: string[] = []
    const seenActions = new Set<string>()
    const failures: string[] = []
    const seenFailures = new Set<string>()
    let lastAssistantNote = ''

    for (const message of messages) {
      if (message.role === 'assistant') {
        const textParts: string[] = []
        for (const part of message.parts) {
          if (part.type === 'tool-call') {
            const label = formatToolCallAction(part.toolName, part.argumentsJson)
            if (!seenActions.has(label) && actions.length < MAX_BRANCH_ACTIONS) {
              seenActions.add(label)
              actions.push(label)
            }
          } else if (part.type === 'text' && part.text.trim()) textParts.push(part.text)
        }
        if (textParts.length > 0) lastAssistantNote = truncateInline(textParts.join(' '), 180)
      } else if (message.role === 'tool') {
        for (const part of message.parts) {
          if (!part.isError) continue
          const firstLine =
            part.output
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line.length > 0) ?? 'failed'
          const label = `${part.toolName}: ${truncateInline(firstLine, 140)}`
          if (!seenFailures.has(label) && failures.length < MAX_BRANCH_FAILURES) {
            seenFailures.add(label)
            failures.push(label)
          }
        }
      }
    }

    const detailLines: string[] = [
      `Abandoned branch (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}):`
    ]
    if (modifiedFiles.length > 0) {
      detailLines.push(`- Modified files: ${modifiedFiles.slice(0, MAX_BRANCH_FILES).join(', ')}`)
    }
    if (readFiles.length > 0) {
      detailLines.push(`- Read files: ${readFiles.slice(0, MAX_BRANCH_FILES).join(', ')}`)
    }
    if (failures.length > 0) {
      detailLines.push('- Tool failures:')
      for (const failure of failures) detailLines.push(`  - ${failure}`)
    }
    if (actions.length > 0) detailLines.push(`- Actions attempted: ${actions.join(', ')}`)
    if (lastAssistantNote) detailLines.push(`- Last assistant note: ${lastAssistantNote}`)
    detailLines.push(
      'Avoid repeating this failed approach; adjust your strategy using these observations.'
    )
    sections.push(detailLines.join('\n'))
  }

  let summary = sections.join('\n\n')
  if (summary.length > MAX_BRANCH_SUMMARY_CHARS) {
    summary = `${summary.slice(0, MAX_BRANCH_SUMMARY_CHARS - 15).trimEnd()}\n[...truncated]`
  }

  return { summary, readFiles, modifiedFiles }
}

export { summarizeAbandonedBranch }
export type { AbandonedBranchSummary }
