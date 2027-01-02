import { splitsSurrogatePair } from '@mico/protocol'
import * as z from 'zod'
import { OBSERVATION_HANDLE_HEX_RE } from '../../context/observations/handle-codec'
import type { TurnObservations } from '../../context/observations/projection-state'
import { defineAgentTool } from '../contract/contract'
import { JsonValueSchema } from '../output/structured-json'

const MAX_PAGE_CHARS = 4_096
const MAX_LINE_SPAN = 400
const MAX_REGEX_MATCHES = 50
const MAX_SEARCH_LIMIT = 20
const MAX_REGEX_OUTPUT_CHARS = 16_384

const pageInput = z.strictObject({
  handle: z.string().regex(OBSERVATION_HANDLE_HEX_RE).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(2).max(MAX_PAGE_CHARS).optional(),
  find: z.string().min(1).max(256).optional(),
  lineStart: z.number().int().min(1).optional(),
  lineEnd: z.number().int().min(1).optional(),
  regex: z.string().min(1).max(256).optional(),
  query: z.string().trim().min(1).max(256).optional()
})

interface TruncatedUtf16Result {
  readonly text: string
  readonly truncated: boolean
}

interface RegexResultPayload {
  handle: string
  regex: string
  matchCount: number
  matches: Array<{ line: number; text: string }>
  truncated?: boolean
}

interface LineSlicePayload {
  handle: string
  startLine: number
  endLine: number
  totalLines: number
  text: string
  hasMore: boolean
  truncated?: boolean
}

function safeTruncateUtf16(text: string, maxChars: number): TruncatedUtf16Result {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = maxChars
  if (end > 0 && splitsSurrogatePair(text, end)) end -= 1
  return { text: text.slice(0, end), truncated: true }
}

const ReadToolResultOutputSchema = z.union([
  z.object({
    query: z.string(),
    handle: z.string().nullable(),
    hits: z.array(z.json())
  }),
  z.object({
    handle: z.string(),
    regex: z.string(),
    matchCount: z.number().int(),
    matches: z.array(z.object({ line: z.number().int(), text: z.string() })),
    truncated: z.boolean().optional()
  }),
  z.object({
    handle: z.string(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    totalLines: z.number().int(),
    text: z.string(),
    hasMore: z.boolean(),
    truncated: z.boolean().optional()
  }),
  z.object({
    offset: z.number().int(),
    text: z.string(),
    nextOffset: z.number().int().nullable()
  })
])

function createReadToolResult(observations: TurnObservations) {
  return defineAgentTool({
    name: 'ReadToolResult',
    description:
      'Recover content from a shortened workspace result, archived edit arguments, or durable session observation without repeating the action. Pass handle to page by UTF-16 offset/limit/find, slice by 1-based lineStart/lineEnd, or filter lines by regex. Pass query (with optional handle) to search across session observations via FTS5.',
    inputSchema: pageInput,
    outputSchema: ReadToolResultOutputSchema,
    codeMode: { namespace: 'tools', method: 'readToolResult', readOnly: true },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async validateInput(input) {
      if (!input.handle && !input.query) {
        return {
          message:
            'Provide either handle (24-hex observation ID) or query (keyword search across session observations).'
        }
      }
      if (!input.handle && (input.lineStart !== undefined || input.lineEnd !== undefined)) {
        return { message: 'lineStart and lineEnd require a specific observation handle.' }
      }
      if (!input.handle && input.regex !== undefined) {
        return { message: 'regex search requires a specific observation handle.' }
      }
      if (
        input.lineStart !== undefined &&
        input.lineEnd !== undefined &&
        input.lineEnd < input.lineStart
      ) {
        return { message: 'lineEnd must be greater than or equal to lineStart.' }
      }
      if (input.regex !== undefined) {
        try {
          new RegExp(input.regex)
        } catch {
          return { message: 'Invalid regular expression in regex. Correct the pattern and retry.' }
        }
      }
      return null
    },
    async execute(
      { handle, offset = 0, limit = MAX_PAGE_CHARS, find, lineStart, lineEnd, regex, query },
      { signal }
    ) {
      signal.throwIfAborted()

      if (query !== undefined) {
        const searchLimit = Math.min(limit, MAX_SEARCH_LIMIT)
        const searchOptions =
          handle !== undefined ? { handle, limit: searchLimit } : { limit: searchLimit }
        const hits = observations.search(query, searchOptions)
        const payload = {
          query,
          handle: handle ?? null,
          hits
        }
        const serialized = JSON.stringify(payload)
        return {
          output: serialized,
          structuredContent: JsonValueSchema.parse(JSON.parse(serialized))
        }
      }

      if (handle === undefined) {
        throw new Error('Unknown observation. Use a handle from this request.')
      }

      if (regex !== undefined) {
        const maxMatches = Math.min(limit, MAX_REGEX_MATCHES)
        const rawMatches = observations.searchRegex(handle, regex, maxMatches)
        if (rawMatches === undefined) {
          throw new Error('Unknown observation. Use a handle from this request.')
        }
        const boundedMatches: Array<{ line: number; text: string }> = []
        let usedChars = 0
        let truncated = false
        for (const match of rawMatches) {
          const item = safeTruncateUtf16(match.text, 512)
          if (usedChars + item.text.length > MAX_REGEX_OUTPUT_CHARS) {
            truncated = true
            break
          }
          boundedMatches.push({ line: match.line, text: item.text })
          usedChars += item.text.length
        }
        const payload: RegexResultPayload = {
          handle,
          regex,
          matchCount: boundedMatches.length,
          matches: boundedMatches
        }
        if (truncated) payload.truncated = true
        return { output: JSON.stringify(payload), structuredContent: { ...payload } }
      }

      if (lineStart !== undefined || lineEnd !== undefined) {
        const startLine = lineStart ?? 1
        const requestedEnd = lineEnd ?? startLine + 99
        const cappedEnd = Math.min(requestedEnd, startLine + MAX_LINE_SPAN - 1)
        const slice = observations.readLines(handle, startLine, cappedEnd)
        if (slice === undefined) {
          throw new Error('Unknown observation. Use a handle from this request.')
        }
        const bounded = safeTruncateUtf16(slice.text, limit)
        const payload: LineSlicePayload = {
          handle,
          startLine: slice.startLine,
          endLine: slice.endLine,
          totalLines: slice.totalLines,
          text: bounded.text,
          hasMore: slice.endLine < slice.totalLines || bounded.truncated
        }
        if (bounded.truncated) payload.truncated = true
        return { output: JSON.stringify(payload), structuredContent: { ...payload } }
      }

      const output = observations.get(handle)
      if (output === undefined)
        throw new Error('Unknown observation. Use a handle from this request.')
      if (offset > output.length || splitsSurrogatePair(output, offset))
        throw new Error('Invalid offset. Use the previous page’s nextOffset or start at 0.')
      const start = find ? output.indexOf(find, offset) : offset
      if (start < 0 || splitsSurrogatePair(output, start))
        throw new Error('No matching text in this observation. Change find or offset.')
      let end = Math.min(start + limit, output.length)
      if (splitsSurrogatePair(output, end)) end--
      const pagePayload = {
        offset: start,
        text: output.slice(start, end),
        nextOffset: end < output.length ? end : null
      }
      return {
        output: JSON.stringify(pagePayload),
        structuredContent: pagePayload
      }
    }
  })
}

export { createReadToolResult }
