import { redactSecrets } from '../../../governance/security/secret-redactor'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import { truncateUtf16Safe } from '../policies/budget-guard'

const MAX_TOOL_TARGET_CHARS = 200
const MAX_TOOL_INPUT_FIELD_CHARS = 512
const MAX_TOOL_SUMMARY_CHARS = 240
const MAX_PREVIEW_FIELDS = 12
const MAX_ABBREVIATE_PATH_CHARS = 60

const LEADING_CD_RE = /^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*)+/

const SAFE_INPUT_PREVIEW_KEYS = [
  'path',
  'file_path',
  'relative_path',
  'skill_id',
  'command',
  'query',
  'pattern',
  'glob',
  'type',
  'output_mode',
  'tool',
  'server',
  'serverName',
  'serverId',
  'namespace',
  'exactTool',
  'handle',
  'offset',
  'limit',
  'head_limit',
  'lineStart',
  'lineEnd',
  'regex',
  'find',
  'description',
  'role',
  'title',
  'runId',
  'mode',
  'replace_all',
  'timeout',
  'timeoutMs'
] as const

const StringSchema = z.string()
const TrimmedNonEmptyStringSchema = z.string().trim().min(1)
const FiniteNumberSchema = z.number().finite()
const BooleanSchema = z.boolean()
const JsonObjectSchema = z.record(z.string(), z.json())

interface ToolResultSummary {
  readonly summary?: string
  readonly errorLine?: string
}

function stripAnsi(text: string): string {
  const esc = 0x1b
  const bel = 0x07
  if (!text.includes('\u001B')) return text
  let out = ''
  let index = 0
  while (index < text.length) {
    if (text.charCodeAt(index) !== esc) {
      out += text[index]
      index += 1
      continue
    }
    const next = text.charCodeAt(index + 1)
    if (next === 0x5b) {
      let cursor = index + 2
      while (cursor < text.length) {
        const code = text.charCodeAt(cursor)
        cursor += 1
        if (code >= 0x40 && code <= 0x7e) break
      }
      index = cursor
    } else if (next === 0x5d) {
      let cursor = index + 2
      while (cursor < text.length) {
        const code = text.charCodeAt(cursor)
        if (code === bel) {
          cursor += 1
          break
        }
        if (code === esc && text.charCodeAt(cursor + 1) === 0x5c) {
          cursor += 2
          break
        }
        cursor += 1
      }
      index = cursor
    } else if (next >= 0x40 && next <= 0x5f) {
      index += 2
    } else {
      index += 1
    }
  }
  return out
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return truncateUtf16Safe(text, maxChars)
  return `${truncateUtf16Safe(text, maxChars - 1).trimEnd()}…`
}

function cleanOneLine(value: string, maxChars: number): string | undefined {
  const collapsed = redactSecrets(stripAnsi(value)).text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  return truncateWithEllipsis(collapsed, maxChars)
}

function parseJsonObject(value: JsonValue | undefined): JsonObject | undefined {
  const parsed = JsonObjectSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function readString(input: JsonObject | undefined, ...keys: readonly string[]): string | undefined {
  if (!input) return undefined
  for (const key of keys) {
    const parsed = TrimmedNonEmptyStringSchema.safeParse(input[key])
    if (parsed.success) return parsed.data
  }
  return undefined
}

function readRawString(input: JsonObject | undefined, key: string): string | undefined {
  if (!input) return undefined
  const parsed = StringSchema.safeParse(input[key])
  return parsed.success ? parsed.data : undefined
}

function readFiniteNumber(
  input: JsonObject | undefined,
  ...keys: readonly string[]
): number | undefined {
  if (!input) return undefined
  for (const key of keys) {
    const parsed = FiniteNumberSchema.safeParse(input[key])
    if (parsed.success) return parsed.data
  }
  return undefined
}

function abbreviatePath(rawPath: string): string | undefined {
  const redacted = redactSecrets(rawPath).text.trim()
  if (!redacted) return undefined
  const normalized = redacted.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized) return undefined
  const isAbsolute = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
  if (isAbsolute && normalized.length > MAX_ABBREVIATE_PATH_CHARS) {
    const segments = normalized.split('/').filter(Boolean)
    if (segments.length > 4) {
      return `…/${segments.slice(-3).join('/')}`
    }
  }
  return normalized
}

function extractBashTarget(command: string): string | undefined {
  const lines = command.split(/\r?\n/)
  let firstNonEmpty: string | undefined
  let candidate: string | undefined
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    firstNonEmpty ??= trimmed
    if (!trimmed.startsWith('#')) {
      candidate = trimmed
      break
    }
  }
  const chosen = candidate ?? firstNonEmpty
  if (!chosen) return undefined
  const stripped = chosen.replace(LEADING_CD_RE, '').trim()
  return cleanOneLine(stripped || chosen, MAX_TOOL_TARGET_CHARS)
}

function extractRunCodeTarget(input: JsonObject | undefined, fallback: string): string {
  const description = readString(input, 'description')
  if (description) {
    return cleanOneLine(description, MAX_TOOL_TARGET_CHARS) ?? fallback
  }
  const code = readString(input, 'code')
  if (code) {
    for (const rawLine of code.split(/\r?\n/)) {
      let line = rawLine.trim()
      if (
        !line ||
        line === '{' ||
        line === '}' ||
        line === '/*' ||
        line === '*/' ||
        line === '*' ||
        line === "'use strict';" ||
        line === '"use strict";'
      ) {
        continue
      }
      if (line.startsWith('//')) {
        line = line.replace(/^\/\/\s*/, '').trim()
        if (!line) continue
      } else if (line.startsWith('/*')) {
        line = line
          .replace(/^\/\*+\s*/, '')
          .replace(/\*+\/$/, '')
          .trim()
        if (!line) continue
      } else if (line.startsWith('*')) {
        line = line.replace(/^\*+\s*/, '').trim()
        if (!line) continue
      }
      const cleaned = cleanOneLine(line, MAX_TOOL_TARGET_CHARS)
      if (cleaned) return cleaned
    }
  }
  return fallback
}

function extractSpawnAgentSpecLabel(spec: JsonObject): string | undefined {
  const title = readString(spec, 'title')
  if (title) return cleanOneLine(title, 80)
  const role = readString(spec, 'role')
  const task = readString(spec, 'task')
  if (role && task) return cleanOneLine(`${role}: ${task}`, 80)
  if (role) return cleanOneLine(role, 80)
  if (task) return cleanOneLine(task, 80)
  return undefined
}

/**
 * Extracts a concise, secret-redacted target string (<= 200 chars) describing what
 * a tool call operates on, suitable for live activity feeds and persisted transcripts.
 */
function extractToolTarget(toolName: string, input: JsonObject | undefined): string | undefined {
  if (!input || toolName === 'MessageParent') return undefined

  switch (toolName) {
    case 'Read':
    case 'Write':
    case 'Edit': {
      const path = readString(input, 'file_path', 'path')
      const shortened = path ? abbreviatePath(path) : undefined
      return shortened ? cleanOneLine(shortened, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'LoadSkill': {
      const skill = readString(input, 'skill_id', 'path', 'name')
      if (!skill) return undefined
      const shortened = skill.includes('/') || skill.includes('\\') ? abbreviatePath(skill) : skill
      return shortened ? cleanOneLine(shortened, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'ReadSkillResource': {
      const skill = readString(input, 'skill_id')
      const rel = readString(input, 'relative_path', 'path')
      if (skill && rel) return cleanOneLine(`${skill}/${rel}`, MAX_TOOL_TARGET_CHARS)
      const fallback = rel ?? skill
      const shortened = fallback ? abbreviatePath(fallback) : undefined
      return shortened ? cleanOneLine(shortened, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'Bash': {
      const command = readString(input, 'command')
      if (command) return extractBashTarget(command)
      const description = readString(input, 'description')
      return description ? cleanOneLine(description, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'Glob':
    case 'Grep': {
      const pattern = readString(input, 'pattern', 'query')
      const rawPath = readString(input, 'path')
      const shortPath =
        rawPath && rawPath !== '.' && rawPath !== './' ? abbreviatePath(rawPath) : undefined
      if (pattern && shortPath) {
        return cleanOneLine(`${pattern} in ${shortPath}`, MAX_TOOL_TARGET_CHARS)
      }
      if (pattern) return cleanOneLine(pattern, MAX_TOOL_TARGET_CHARS)
      return shortPath ? cleanOneLine(shortPath, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'RunCode':
    case 'RunCodeProgram':
    case 'RunToolProgram':
      return extractRunCodeTarget(
        input,
        toolName === 'RunCodeProgram' ? 'RunCodeProgram' : 'RunCode'
      )
    case 'CallMcpTool': {
      const tool = readString(input, 'tool')
      const server = readString(input, 'serverName', 'server', 'serverId')
      if (server && tool) return cleanOneLine(`${server}/${tool}`, MAX_TOOL_TARGET_CHARS)
      return tool ? cleanOneLine(tool, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'SearchMcpTools':
    case 'SearchSkills': {
      const query = readString(input, 'query', 'exactTool', 'serverName', 'namespace', 'domain')
      return query ? cleanOneLine(query, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'ReadToolResult': {
      const query = readString(input, 'query')
      if (query) return cleanOneLine(query, MAX_TOOL_TARGET_CHARS)
      const handle = readString(input, 'handle')
      if (!handle) return undefined
      const lineStart = readFiniteNumber(input, 'lineStart')
      const lineEnd = readFiniteNumber(input, 'lineEnd')
      if (lineStart !== undefined) {
        const range = lineEnd !== undefined ? `L${lineStart}-${lineEnd}` : `L${lineStart}`
        return cleanOneLine(`${handle} ${range}`, MAX_TOOL_TARGET_CHARS)
      }
      const regex = readString(input, 'regex', 'find')
      if (regex) return cleanOneLine(`${handle} /${regex}/`, MAX_TOOL_TARGET_CHARS)
      return cleanOneLine(handle, MAX_TOOL_TARGET_CHARS)
    }
    case 'SpawnAgent': {
      const agents = input.agents
      if (Array.isArray(agents) && agents.length > 0) {
        const specs: JsonObject[] = []
        for (const entry of agents) {
          const parsed = parseJsonObject(entry)
          if (parsed) specs.push(parsed)
        }
        if (specs.length === 1) {
          return extractSpawnAgentSpecLabel(specs[0])
        }
        if (specs.length > 1) {
          const labels = specs
            .slice(0, 3)
            .map((spec) => readString(spec, 'title', 'role') ?? 'worker')
          const suffix = specs.length > 3 ? ', …' : ''
          return cleanOneLine(
            `${specs.length} agents (${labels.join(', ')}${suffix})`,
            MAX_TOOL_TARGET_CHARS
          )
        }
      }
      return extractSpawnAgentSpecLabel(input)
    }
    case 'SendAgent': {
      const runId = readString(input, 'runId')
      return runId ? cleanOneLine(runId, MAX_TOOL_TARGET_CHARS) : undefined
    }
    case 'WaitAgents': {
      const runIds = input.runIds
      if (Array.isArray(runIds)) {
        const ids: string[] = []
        for (const entry of runIds) {
          const parsed = TrimmedNonEmptyStringSchema.safeParse(entry)
          if (parsed.success) ids.push(parsed.data)
        }
        if (ids.length === 1) return cleanOneLine(ids[0], MAX_TOOL_TARGET_CHARS)
        if (ids.length === 2) return cleanOneLine(ids.join(', '), MAX_TOOL_TARGET_CHARS)
        if (ids.length > 2) return `${ids.length} agents`
      }
      return 'active agents'
    }
    case 'StopAgent': {
      const runId = readString(input, 'runId')
      if (!runId) return undefined
      const mode = readString(input, 'mode')
      return cleanOneLine(mode ? `${runId} (${mode})` : runId, MAX_TOOL_TARGET_CHARS)
    }
    default: {
      const generic = readString(
        input,
        'file_path',
        'path',
        'query',
        'pattern',
        'tool',
        'name',
        'url'
      )
      if (!generic) return undefined
      const shortened =
        generic.includes('/') || generic.includes('\\') ? abbreviatePath(generic) : generic
      return shortened ? cleanOneLine(shortened, MAX_TOOL_TARGET_CHARS) : undefined
    }
  }
}

/**
 * Returns a small, redacted scalar-only metadata object for tool inspection UIs,
 * excluding bulky payloads such as file bodies, edit hunks, source code, or messages.
 */
function sanitizeToolInputPreview(
  toolName: string,
  input: JsonObject | undefined
): JsonObject | undefined {
  if (!input || toolName === 'MessageParent') return undefined

  const preview: JsonObject = {}
  let count = 0
  for (const key of SAFE_INPUT_PREVIEW_KEYS) {
    if (count >= MAX_PREVIEW_FIELDS) break
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]

    const str = StringSchema.safeParse(value)
    if (str.success) {
      if (!str.data.trim()) continue
      const redacted = redactSecrets(str.data).text
      preview[key] = truncateWithEllipsis(redacted, MAX_TOOL_INPUT_FIELD_CHARS)
      count += 1
      continue
    }

    const num = FiniteNumberSchema.safeParse(value)
    if (num.success) {
      preview[key] = num.data
      count += 1
      continue
    }

    const bool = BooleanSchema.safeParse(value)
    if (bool.success) {
      preview[key] = bool.data
      count += 1
    }
  }

  return count > 0 ? preview : undefined
}

function extractCleanLines(output: string): string[] {
  if (!output) return []
  const cleaned = redactSecrets(stripAnsi(output)).text
  const lines: string[] = []
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed) lines.push(trimmed)
  }
  return lines
}

function countLines(text: string): number {
  if (!text) return 0
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!normalized) return 0
  return normalized.split(/\r?\n/).length
}

function countDiffChanges(output: string): { added: number; removed: number } | undefined {
  let added = 0
  let removed = 0
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return added > 0 || removed > 0 ? { added, removed } : undefined
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/**
 * Produces a compact, redacted result summary (<= 240 chars) and optional first error
 * line for tool completion events and persisted transcripts.
 */
function summarizeToolResult(
  toolName: string,
  input: JsonObject | undefined,
  output: string,
  isError: boolean,
  details?: JsonValue
): ToolResultSummary {
  if (isError) {
    const lines = extractCleanLines(output)
    const errorLine =
      lines.length > 0 ? (cleanOneLine(lines[0], MAX_TOOL_SUMMARY_CHARS) ?? 'Failed') : 'Failed'
    return { summary: errorLine, errorLine }
  }

  if (toolName === 'MessageParent') {
    return { summary: 'Message sent' }
  }

  const detailsObj = parseJsonObject(details)

  switch (toolName) {
    case 'Read': {
      const mode = readString(detailsObj, 'mode')
      const totalLines = readFiniteNumber(detailsObj, 'totalLines')
      if (mode === 'outline' && totalLines !== undefined) {
        return { summary: `Outline (${pluralize(totalLines, 'line', 'lines')})` }
      }
      const linesReturned = readFiniteNumber(detailsObj, 'linesReturned')
      if (linesReturned !== undefined) {
        return { summary: pluralize(linesReturned, 'line', 'lines') }
      }
      const withoutFooter = output.replace(/\n\n\[More content available\.[^\]]*\]\s*$/, '')
      return { summary: pluralize(countLines(withoutFooter), 'line', 'lines') }
    }
    case 'Write': {
      const content = readRawString(input, 'content')
      if (content !== undefined) {
        const lines = countLines(content)
        return { summary: `Wrote ${pluralize(lines, 'line', 'lines')}` }
      }
      const operation = readString(detailsObj, 'operation')
      const bytesWritten = readFiniteNumber(detailsObj, 'bytesWritten')
      if (operation && bytesWritten !== undefined) {
        const label = operation === 'created' ? 'Created' : 'Replaced'
        return { summary: `${label} (${bytesWritten} B)` }
      }
      const firstLine = extractCleanLines(output)[0]
      return {
        summary: firstLine ? cleanOneLine(firstLine, MAX_TOOL_SUMMARY_CHARS) : 'Written'
      }
    }
    case 'Edit': {
      const addedLines = readFiniteNumber(detailsObj, 'addedLines')
      const removedLines = readFiniteNumber(detailsObj, 'removedLines')
      if (addedLines !== undefined && removedLines !== undefined) {
        return { summary: `+${addedLines} -${removedLines}` }
      }
      const diffCounts = countDiffChanges(output)
      if (diffCounts) {
        return { summary: `+${diffCounts.added} -${diffCounts.removed}` }
      }
      const oldString = readRawString(input, 'old_string')
      const newString = readRawString(input, 'new_string')
      if (oldString !== undefined && newString !== undefined) {
        return {
          summary: `+${countLines(newString)} -${countLines(oldString)}`
        }
      }
      return { summary: 'Updated' }
    }
    case 'Glob': {
      const totalMatches = readFiniteNumber(detailsObj, 'totalMatches')
      if (totalMatches !== undefined) {
        return { summary: pluralize(totalMatches, 'file', 'files') }
      }
      const match = /^Found (\d+) file\(s\)\./.exec(output.trim())
      if (match) {
        return { summary: pluralize(Number(match[1]), 'file', 'files') }
      }
      return { summary: pluralize(extractCleanLines(output).length, 'file', 'files') }
    }
    case 'Grep': {
      const totalMatches = readFiniteNumber(detailsObj, 'totalMatches')
      const mode = readString(detailsObj, 'mode')
      if (totalMatches !== undefined) {
        return {
          summary:
            mode === 'files_with_matches'
              ? pluralize(totalMatches, 'file', 'files')
              : pluralize(totalMatches, 'match', 'matches')
        }
      }
      const trimmed = output.trim()
      if (trimmed.startsWith('No matches found.')) {
        return { summary: '0 matches' }
      }
      const match = /^Found (\d+) result\(s\)\./.exec(trimmed)
      if (match) {
        return { summary: pluralize(Number(match[1]), 'match', 'matches') }
      }
      return { summary: pluralize(extractCleanLines(output).length, 'match', 'matches') }
    }
    case 'Bash': {
      const lines = extractCleanLines(output)
      const lastLine = lines.at(-1)
      return {
        summary: lastLine ? cleanOneLine(lastLine, MAX_TOOL_SUMMARY_CHARS) : '(no output)'
      }
    }
    default: {
      const firstLine = extractCleanLines(output)[0]
      if (!firstLine) return {}
      return { summary: cleanOneLine(firstLine, MAX_TOOL_SUMMARY_CHARS) }
    }
  }
}

export {
  extractToolTarget,
  MAX_TOOL_INPUT_FIELD_CHARS,
  MAX_TOOL_SUMMARY_CHARS,
  MAX_TOOL_TARGET_CHARS,
  sanitizeToolInputPreview,
  summarizeToolResult,
  type ToolResultSummary
}
