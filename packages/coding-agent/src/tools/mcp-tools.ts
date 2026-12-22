import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import { McpCallInputSchema } from '../contracts/mcp'
import { defineAgentTool, registerTool, type RegisteredAgentTool } from './contract'

const MAX_OUTPUT_BYTES = 32 * 1024

/**
 * Progressive MCP tool disclosure thresholds modeled on Anthropic's Tool Search
 * Tool (`defer_loading`). Token-0 always declares only the fixed `SearchMcpTools`
 * and `CallMcpTool` meta-tools so prompt-cache prefixes stay byte-stable across
 * 5 or 50+ connected MCP tools; when the connected catalog exceeds these limits,
 * multi-tool discovery omits bulky `inputSchema` bodies until narrowed or asked.
 */
const MCP_DEFERRED_TOOL_COUNT_THRESHOLD = 16
const MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD = 12 * 1024
// Bound the first retrieval like Codex's ToolSearchHandler. Keep browsing and explicit
// limits independent so the caller can still enumerate the entire reviewed catalog.
const MCP_SEARCH_PAGE_SIZE = 5
const MCP_DEFERRED_SCHEMA_HINT =
  'Search again with serverId, exactTool and includeSchema: true before calling CallMcpTool.'

/**
 * Outbound MCP Presenter firewall inline ceiling modeled on `vinkius-labs/mcpfusion`
 * (Presenter payload shaping + Late Guillotine PII/secret redaction). Keeps
 * untrusted external tool output bounded well below the 32 KiB envelope cap.
 */
const MAX_MCP_INLINE_BYTES = 12 * 1024
const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'
const MAX_JSON_TRAVERSAL_DEPTH = 32

const JsonValueSchema = z.json()
const RequiredParamsSchema = z.array(z.string().min(1))

const PEM_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const PEM_END_PATTERN = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const INLINE_SECRET_PATTERN =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

const SearchInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  serverId: z.uuid().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(100).optional(),
  exactTool: z.string().trim().min(1).max(128).optional(),
  includeSchema: z.boolean().optional()
})

interface McpTool {
  readonly serverId: string
  readonly serverName: string
  /** Credential-free endpoint or executable with arguments, for the approval UI only. */
  readonly target: string
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonObject
  /** Optional local check before prompting. Must not contact a server or grant approval. */
  readonly assertCallable?: (args: JsonObject) => void | Promise<void>
  /** Recheck identity, current permissions and schema before sending the approved input. */
  readonly call: (args: JsonObject, signal: AbortSignal) => Promise<string>
}

interface McpToolSource {
  /** Return enabled tools from local discovery data without starting an external server. */
  snapshot(): readonly McpTool[] | Promise<readonly McpTool[]>
}

type McpPresenterOptions = {
  readonly maxInlineBytes?: number
}

type McpPresentedOutput = {
  readonly text: string
  readonly isTruncated: boolean
  readonly redactedSecrets: number
  readonly strippedEmptyFields: number
}

type McpToolsOptions = {
  readonly maxInlineBytes?: number
}

type McpSearchResultEntry = {
  serverId: string
  serverName: string
  name: string
  description: string
  inputSchema: JsonObject
  schemaDeferred?: boolean
  requiredParams?: string[]
}

type McpSearchResultPage = {
  tools: McpSearchResultEntry[]
  nextOffset?: number
  schemaDeferred?: boolean
  schemaHint?: string
}

type McpCallEnvelope = {
  serverName: string
  text: string
  isTruncated: boolean
  redactedSecrets?: number
}

type EmptyFieldStripResult = {
  readonly text: string
  readonly strippedEmptyFields: number
}

type PemRedactionResult = {
  readonly text: string
  readonly count: number
}

type SecretRedactionResult = {
  readonly text: string
  readonly redactedSecrets: number
}

type BoundedUtf8Result = {
  readonly text: string
  readonly isTruncated: boolean
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

/**
 * Determine whether the connected MCP catalog is large enough to defer bulky
 * `inputSchema` bodies during multi-tool discovery (`defer_loading` threshold).
 */
function shouldDeferMcpSchemas(tools: readonly McpTool[]): boolean {
  if (tools.length > MCP_DEFERRED_TOOL_COUNT_THRESHOLD) return true
  let totalSchemaBytes = 0
  for (const tool of tools) {
    totalSchemaBytes += Buffer.byteLength(JSON.stringify(tool.inputSchema))
    if (totalSchemaBytes > MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD) return true
  }
  return false
}

function extractRequiredParams(inputSchema: JsonObject): string[] | undefined {
  const parsed = RequiredParamsSchema.safeParse(inputSchema.required)
  if (!parsed.success || parsed.data.length === 0) return undefined
  return parsed.data
}

function toSearchResultEntry(tool: McpTool, deferSchemas: boolean): McpSearchResultEntry {
  const { serverId, serverName, name, description, inputSchema } = tool
  if (!deferSchemas) {
    return { serverId, serverName, name, description, inputSchema }
  }
  // Retain a minimal JSON object marker so existing trace renderers stay intact
  // without leaking bulky nested schema trees into browsing context.
  const entry: McpSearchResultEntry = {
    serverId,
    serverName,
    name,
    description,
    inputSchema: { deferred: true },
    schemaDeferred: true
  }
  const requiredParams = extractRequiredParams(inputSchema)
  if (requiredParams) entry.requiredParams = requiredParams
  return entry
}

function serializeSearchPage(
  tools: McpSearchResultEntry[],
  deferSchemas: boolean,
  nextOffset?: number
): string {
  const page: McpSearchResultPage = { tools }
  if (nextOffset !== undefined) page.nextOffset = nextOffset
  if (deferSchemas) {
    page.schemaDeferred = true
    page.schemaHint = MCP_DEFERRED_SCHEMA_HINT
  }
  return JSON.stringify(page)
}

function searchRank(tool: McpTool, query: string, terms: readonly string[]): number | undefined {
  const name = tool.name.toLowerCase()
  if (name === query) return 0
  if (terms.every((term) => name.includes(term))) return 1
  // Search top-level argument names without indexing schema prose or example values.
  const properties = tool.inputSchema.properties
  const params = isJsonObject(properties) ? Object.keys(properties).join(' ') : ''
  const identifiers = [name, tool.serverName, params].join(' ').toLowerCase()
  if (terms.every((term) => identifiers.includes(term))) return 2
  const description = tool.description.toLowerCase()
  if (terms.every((term) => identifiers.includes(term) || description.includes(term))) return 3
  return undefined
}

function catalogPage(
  tools: readonly McpTool[],
  { query, serverId, offset = 0, limit, exactTool, includeSchema }: z.infer<typeof SearchInput>
): string {
  const normalized = query?.toLowerCase()
  const exactKey = exactTool?.toLowerCase()
  const terms = normalized?.split(/\s+/) ?? []
  const matches: { tool: McpTool; rank: number }[] = []
  for (const tool of tools) {
    if (serverId && serverId !== tool.serverId) continue
    if (exactKey && tool.name.toLowerCase() !== exactKey) continue
    const rank = normalized ? searchRank(tool, normalized, terms) : 0
    if (rank !== undefined) matches.push({ tool, rank })
  }
  if (normalized) matches.sort((a, b) => a.rank - b.rank)
  const deferSchemas =
    matches.length > 0 &&
    (includeSchema === false ||
      (includeSchema === undefined &&
        !exactKey &&
        matches.length > 1 &&
        shouldDeferMcpSchemas(tools)))
  const pageSize = limit ?? (normalized && deferSchemas ? MCP_SEARCH_PAGE_SIZE : undefined)
  const page: McpSearchResultEntry[] = []
  // Reserve space for the serialized envelope, optional schemaHint, and ,"nextOffset":<digits>.
  let bytes = Buffer.byteLength(serializeSearchPage([], deferSchemas)) + 32
  const remaining = matches.slice(offset)
  for (const { tool } of remaining) {
    if (pageSize !== undefined && page.length >= pageSize) {
      return serializeSearchPage(page, deferSchemas, offset + page.length)
    }
    const item = toSearchResultEntry(tool, deferSchemas)
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + (page.length > 0 ? 1 : 0)
    if (bytes + itemBytes > MAX_OUTPUT_BYTES) {
      if (!page.length)
        throw new Error('This MCP schema is too large to display. Choose a different tool.')
      return serializeSearchPage(page, deferSchemas, offset + page.length)
    }
    bytes += itemBytes
    page.push(item)
  }
  return serializeSearchPage(page, deferSchemas)
}

function parseStructuredJson(text: string): JsonObject | JsonValue[] | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(trimmed))
    if (!parsed.success) return null
    const value = parsed.data
    if (Array.isArray(value) || isJsonObject(value)) return value
    return null
  } catch {
    return null
  }
}

function isEmptyJsonFieldValue(value: JsonValue): boolean {
  if (value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (isJsonObject(value)) return Object.keys(value).length === 0
  return false
}

function pruneEmptyFields(
  value: JsonValue,
  depth: number,
  counter: { stripped: number }
): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return value
  if (Array.isArray(value)) {
    return value.map((item) => pruneEmptyFields(item, depth + 1, counter))
  }
  if (!isJsonObject(value)) return value
  const pruned: JsonObject = {}
  for (const [key, entryValue] of Object.entries(value)) {
    const nextValue = pruneEmptyFields(entryValue, depth + 1, counter)
    if (isEmptyJsonFieldValue(nextValue)) {
      counter.stripped += 1
      continue
    }
    pruned[key] = nextValue
  }
  return pruned
}

function stripEmptyJsonFields(rawText: string): EmptyFieldStripResult {
  const structured = parseStructuredJson(rawText)
  if (structured === null) return { text: rawText, strippedEmptyFields: 0 }
  const counter = { stripped: 0 }
  const pruned = pruneEmptyFields(structured, 0, counter)
  if (counter.stripped === 0) return { text: rawText, strippedEmptyFields: 0 }
  const compacted = JSON.stringify(pruned)
  if (Buffer.byteLength(compacted) >= Buffer.byteLength(rawText)) {
    return { text: rawText, strippedEmptyFields: 0 }
  }
  return { text: compacted, strippedEmptyFields: counter.stripped }
}

function redactPemPrivateKeys(text: string): PemRedactionResult {
  if (!text.includes('PRIVATE KEY-----')) return { text, count: 0 }
  PEM_BEGIN_PATTERN.lastIndex = 0
  let count = 0
  let cursor = 0
  let output = ''
  let beginMatch = PEM_BEGIN_PATTERN.exec(text)
  while (beginMatch !== null) {
    const beginStart = beginMatch.index
    const beginEnd = beginStart + beginMatch[0].length
    PEM_END_PATTERN.lastIndex = beginEnd
    const endMatch = PEM_END_PATTERN.exec(text)
    if (endMatch === null) break
    const endEnd = endMatch.index + endMatch[0].length
    output += text.slice(cursor, beginStart) + REDACTED_SECRET_PLACEHOLDER
    cursor = endEnd
    count += 1
    PEM_BEGIN_PATTERN.lastIndex = endEnd
    beginMatch = PEM_BEGIN_PATTERN.exec(text)
  }
  if (count === 0) return { text, count: 0 }
  return { text: output + text.slice(cursor), count }
}

/**
 * Late Guillotine secret redaction (`vinkius-labs/mcpfusion`): deterministically
 * scrubs accidentally echoed credentials before external MCP text enters context.
 */
function redactMcpSecrets(text: string): SecretRedactionResult {
  const pem = redactPemPrivateKeys(text)
  let inlineCount = 0
  const redacted = pem.text.replace(INLINE_SECRET_PATTERN, () => {
    inlineCount += 1
    return REDACTED_SECRET_PLACEHOLDER
  })
  return { text: redacted, redactedSecrets: pem.count + inlineCount }
}

function findMaxArrayLength(value: JsonValue, depth: number): number {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return 0
  if (Array.isArray(value)) {
    let maxLen = value.length
    for (const item of value) {
      const nested = findMaxArrayLength(item, depth + 1)
      if (nested > maxLen) maxLen = nested
    }
    return maxLen
  }
  if (!isJsonObject(value)) return 0
  let maxLen = 0
  for (const child of Object.values(value)) {
    const nested = findMaxArrayLength(child, depth + 1)
    if (nested > maxLen) maxLen = nested
  }
  return maxLen
}

function capArraysInJson(value: JsonValue, maxKept: number, depth: number): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return value
  if (Array.isArray(value)) {
    if (value.length > maxKept && value.length > 1) {
      const headCount = Math.ceil(maxKept / 2)
      const tailCount = Math.floor(maxKept / 2)
      const omittedItems = value.length - headCount - tailCount
      const head = value
        .slice(0, headCount)
        .map((item) => capArraysInJson(item, maxKept, depth + 1))
      const tail =
        tailCount > 0
          ? value
              .slice(value.length - tailCount)
              .map((item) => capArraysInJson(item, maxKept, depth + 1))
          : []
      const marker: JsonObject = {
        _truncated: true,
        omittedItems,
        totalItems: value.length
      }
      const truncated: JsonValue[] = [...head, marker, ...tail]
      const recursedFull = value.map((item) => capArraysInJson(item, maxKept, depth + 1))
      if (
        Buffer.byteLength(JSON.stringify(truncated)) <
        Buffer.byteLength(JSON.stringify(recursedFull))
      ) {
        return truncated
      }
      return recursedFull
    }
    return value.map((item) => capArraysInJson(item, maxKept, depth + 1))
  }
  if (!isJsonObject(value)) return value
  const next: JsonObject = {}
  for (const [key, child] of Object.entries(value)) {
    next[key] = capArraysInJson(child, maxKept, depth + 1)
  }
  return next
}

function truncateStructuredJsonArrays(
  structured: JsonObject | JsonValue[],
  maxInlineBytes: number
): string | null {
  const maxLen = findMaxArrayLength(structured, 0)
  if (maxLen <= 1) return null
  const minCandidate = JSON.stringify(capArraysInJson(structured, 1, 0))
  if (Buffer.byteLength(minCandidate) > maxInlineBytes) return null
  let low = 1
  let high = maxLen
  let best = minCandidate
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = JSON.stringify(capArraysInJson(structured, mid, 0))
    if (Buffer.byteLength(candidate) <= maxInlineBytes) {
      low = mid
      best = candidate
    } else {
      high = mid
    }
  }
  return best
}

function sliceUtf8ToMaxBytes(text: string, maxBytes: number): BoundedUtf8Result {
  const safe = text.toWellFormed()
  if (Buffer.byteLength(safe) <= maxBytes) return { text: safe, isTruncated: false }
  const sliceAt = (end: number): string => {
    // Do not leave half a supplementary character at the truncation boundary.
    const split =
      end > 0 &&
      end < safe.length &&
      safe.charCodeAt(end - 1) >= 0xd800 &&
      safe.charCodeAt(end - 1) <= 0xdbff
    return safe.slice(0, split ? end - 1 : end).toWellFormed()
  }
  let low = 0
  let high = Math.min(safe.length, maxBytes)
  if (Buffer.byteLength(sliceAt(high)) <= maxBytes) {
    return { text: sliceAt(high), isTruncated: true }
  }
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (Buffer.byteLength(sliceAt(mid)) <= maxBytes) low = mid
    else high = mid
  }
  return { text: sliceAt(low), isTruncated: true }
}

/**
 * Pure outbound MCP Presenter firewall (`vinkius-labs/mcpfusion`):
 * 1. Strips redundant empty metadata fields (`null`, `""`, `[]`, `{}`) from JSON payloads.
 * 2. Applies Late Guillotine redaction for accidentally echoed API keys, tokens, and PEM keys.
 * 3. Enforces a hard inline UTF-8 ceiling (`<= 12 KiB` by default), using structural JSON
 *    array head/tail truncation when possible before final surrogate-safe byte slicing.
 */
function presentMcpCallOutput(rawText: string, options?: McpPresenterOptions): McpPresentedOutput {
  const maxInlineBytes = Math.max(1, Math.trunc(options?.maxInlineBytes ?? MAX_MCP_INLINE_BYTES))
  const stripped = stripEmptyJsonFields(rawText)
  const redacted = redactMcpSecrets(stripped.text)
  const safeText = redacted.text.toWellFormed()

  if (Buffer.byteLength(safeText) <= maxInlineBytes) {
    return {
      text: safeText,
      isTruncated: false,
      redactedSecrets: redacted.redactedSecrets,
      strippedEmptyFields: stripped.strippedEmptyFields
    }
  }

  const structured = parseStructuredJson(safeText)
  if (structured !== null) {
    const compacted = truncateStructuredJsonArrays(structured, maxInlineBytes)
    if (compacted !== null) {
      return {
        text: compacted.toWellFormed(),
        isTruncated: true,
        redactedSecrets: redacted.redactedSecrets,
        strippedEmptyFields: stripped.strippedEmptyFields
      }
    }
  }

  const bounded = sliceUtf8ToMaxBytes(safeText, maxInlineBytes)
  return {
    text: bounded.text,
    isTruncated: bounded.isTruncated,
    redactedSecrets: redacted.redactedSecrets,
    strippedEmptyFields: stripped.strippedEmptyFields
  }
}

// Measure the serialized envelope, including escaping, without ever slicing JSON.
function toolResult(serverName: string, rawText: string, maxInlineBytes: number): string {
  const presented = presentMcpCallOutput(rawText, { maxInlineBytes })
  const text = presented.text
  const encode = (end: number): string => {
    // Do not leave half a supplementary character at the truncation boundary.
    const split =
      end > 0 &&
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    const envelope: McpCallEnvelope = {
      serverName,
      text: text.slice(0, split ? end - 1 : end).toWellFormed(),
      isTruncated: presented.isTruncated || end < text.length
    }
    if (presented.redactedSecrets > 0) envelope.redactedSecrets = presented.redactedSecrets
    return JSON.stringify(envelope)
  }
  let low = 0
  let high = Math.min(text.length, MAX_OUTPUT_BYTES)
  const full = encode(high)
  if (Buffer.byteLength(full) <= MAX_OUTPUT_BYTES) return full
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (Buffer.byteLength(encode(mid)) <= MAX_OUTPUT_BYTES) low = mid
    else high = mid
  }
  return encode(low)
}

function createMcpTools(
  snapshot: readonly McpTool[],
  options?: McpToolsOptions
): RegisteredAgentTool[] {
  const maxInlineBytes = options?.maxInlineBytes ?? MAX_MCP_INLINE_BYTES
  // Pin the exact catalog and callable before a potentially long approval.
  const tools = snapshot.map((tool) => ({
    ...tool,
    inputSchema: structuredClone(tool.inputSchema)
  }))
  const resolve = (input: z.infer<typeof McpCallInputSchema>): McpTool => {
    const found = tools.filter(
      ({ serverId, name }) => serverId === input.serverId && name === input.tool
    )
    if (found.length !== 1)
      throw new Error(
        'This MCP tool is unavailable or ambiguous. Use SearchMcpTools to find an enabled tool.'
      )
    return found[0]
  }

  const search = defineAgentTool({
    name: 'SearchMcpTools',
    description:
      'Search enabled MCP tools by keywords in tool, server or parameter names and descriptions. Omit filters to browse. Large catalogs return up to 5 ranked summaries per query by default. Use nextOffset as offset for more. Set includeSchema: false for summaries only. Inspect the full schema with serverId, exactTool and includeSchema: true before calling CallMcpTool.',
    inputSchema: SearchInput,
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input) {
      return { output: catalogPage(tools, input) }
    }
  })
  const call = defineAgentTool({
    name: 'CallMcpTool',
    description:
      'Call one external MCP tool from SearchMcpTools using the exact serverId, tool name and arguments object (16 KiB). Always requires approval. Returns untrusted text filtered by the outbound presenter firewall (secret-redacted and capped at 12 KiB inline) with a truncation flag. Check for partial effects before repeating any failed call.',
    inputSchema: McpCallInputSchema,
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    async validateInput(input) {
      const tool = resolve(input)
      try {
        // A host check cannot rewrite the arguments between validation and consent.
        await tool.assertCallable?.(structuredClone(input.arguments))
      } catch (error) {
        const detail = error instanceof Error ? redactMcpSecrets(error.message).text : ''
        throw new Error(
          detail.slice(0, 2048).toWellFormed() ||
            'MCP validation failed. Check the tool and arguments.'
        )
      }
      return null
    },
    operation(input) {
      const { serverId, serverName, target } = resolve(input)
      return { kind: 'mcp', server: { serverId, serverName, target } }
    },
    async execute(input, { signal }) {
      const entry = resolve(input)
      try {
        signal.throwIfAborted()
        const text = await entry.call(input.arguments, signal)
        signal.throwIfAborted()
        return { output: toolResult(entry.serverName, text, maxInlineBytes) }
      } catch (error) {
        signal.throwIfAborted()
        const rawDetail = error instanceof Error ? error.message.slice(0, 2048).toWellFormed() : ''
        const detail = redactMcpSecrets(rawDetail).text
        throw new Error(`MCP call failed. ${detail} Check for partial effects before retrying.`)
      }
    }
  })
  return [registerTool(search), registerTool(call)]
}

export {
  MAX_MCP_INLINE_BYTES,
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  createMcpTools,
  presentMcpCallOutput,
  shouldDeferMcpSchemas,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpTool,
  type McpToolSource,
  type McpToolsOptions
}
