import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import { McpCallInputSchema, type McpToolAnnotations } from '../contracts/mcp'
import { searchHybridBm25 } from '../search/hybrid-bm25'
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
const MCP_SPILL_HINT =
  'Full redacted output stored; call ReadToolResult with this handle to inspect omitted sections.'
const DEFAULT_MCP_L0_MAX_BYTES = 1_536

/**
 * Outbound MCP Presenter firewall inline ceiling modeled on `vinkius-labs/mcpfusion`
 * (Presenter payload shaping + Late Guillotine PII/secret redaction). Keeps
 * untrusted external tool output bounded well below the 32 KiB envelope cap.
 */
const MAX_MCP_INLINE_BYTES = 12 * 1024
const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'
const MAX_JSON_TRAVERSAL_DEPTH = 32
const HANDLE_PATTERN = /^[a-f0-9]{24}$/

const JsonValueSchema = z.json()
const RequiredParamsSchema = z.array(z.string().min(1))

const PEM_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const PEM_END_PATTERN = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const INLINE_SECRET_PATTERN =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

const SearchInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  serverId: z.uuid().optional(),
  serverName: z.string().trim().min(1).max(128).optional(),
  namespace: z.string().trim().min(1).max(128).optional(),
  readOnly: z.boolean().optional(),
  excludeDestructive: z.boolean().optional(),
  openWorld: z.boolean().optional(),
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
  readonly title?: string
  readonly namespace?: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly schemaBytes?: number
  readonly annotations?: McpToolAnnotations
  readonly timeoutMs?: number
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

type McpSpillObservationHook = (
  text: string,
  meta: { readonly toolName: string; readonly serverName: string }
) => string | undefined

type McpToolsOptions = {
  readonly maxInlineBytes?: number
  /** Optional spill hook receiving post-redaction full output when truncated; returns a 24-hex handle for ReadToolResult. */
  readonly onSpillObservation?: McpSpillObservationHook
}

type McpSearchResultEntry = {
  serverId: string
  serverName: string
  name: string
  title?: string
  namespace?: string
  description: string
  inputSchema: JsonObject
  schemaDeferred?: boolean
  schemaBytes?: number
  requiredParams?: string[]
  annotations?: McpToolAnnotations
}

type McpSearchResultPage = {
  tools: McpSearchResultEntry[]
  nextOffset?: number
  schemaDeferred?: boolean
  schemaHint?: string
  abstained?: boolean
  corpusMissing?: boolean
  unmatchedTerms?: string[]
  disambiguationHints?: string[]
}

type McpCallEnvelope = {
  serverName: string
  text: string
  isTruncated: boolean
  redactedSecrets?: number
  handle?: string
  spillHint?: string
  extractedPaths?: string[]
}

interface McpL0ServerDigest {
  readonly serverId: string
  readonly serverName: string
  readonly totalTools: number
  readonly readOnlyCount: number
  readonly writeCount: number
  readonly sampleTools: readonly string[]
}

interface McpL0ServerMap {
  readonly text: string
  readonly totalServers: number
  readonly totalTools: number
  readonly omittedServers: number
  readonly servers: readonly McpL0ServerDigest[]
}

type IndexedMcpTool = McpTool & {
  readonly computedSchemaBytes: number
  readonly computedNamespace: string
  readonly topLevelParams: readonly string[]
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

function effectiveAnnotations(tool: Pick<McpTool, 'annotations'>): McpToolAnnotations {
  return (
    tool.annotations ?? {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  )
}

function inferToolNamespace(tool: Pick<McpTool, 'namespace' | 'name' | 'serverName'>): string {
  if (tool.namespace?.trim()) return tool.namespace.trim().toLowerCase()
  const dotted = /^([a-z0-9-]+)[./:]/i.exec(tool.name)
  if (dotted) return dotted[1].toLowerCase()
  return tool.serverName.trim().toLowerCase().replace(/\s+/g, '-')
}

function computeSchemaBytes(tool: Pick<McpTool, 'schemaBytes' | 'inputSchema'>): number {
  if (
    tool.schemaBytes !== undefined &&
    Number.isFinite(tool.schemaBytes) &&
    tool.schemaBytes >= 0
  ) {
    return Math.trunc(tool.schemaBytes)
  }
  return Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8')
}

/**
 * Determine whether the connected MCP catalog is large enough to defer bulky
 * `inputSchema` bodies during multi-tool discovery (`defer_loading` threshold).
 */
function shouldDeferMcpSchemas(tools: readonly McpTool[]): boolean {
  if (tools.length > MCP_DEFERRED_TOOL_COUNT_THRESHOLD) return true
  let totalSchemaBytes = 0
  for (const tool of tools) {
    totalSchemaBytes += computeSchemaBytes(tool)
    if (totalSchemaBytes > MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD) return true
  }
  return false
}

function extractRequiredParams(inputSchema: JsonObject): string[] | undefined {
  const parsed = RequiredParamsSchema.safeParse(inputSchema.required)
  if (!parsed.success || parsed.data.length === 0) return undefined
  return parsed.data
}

function toSearchResultEntry(tool: IndexedMcpTool, deferSchemas: boolean): McpSearchResultEntry {
  const { serverId, serverName, name, description, inputSchema } = tool
  const entry: McpSearchResultEntry = deferSchemas
    ? {
        serverId,
        serverName,
        name,
        description,
        inputSchema: { deferred: true },
        schemaDeferred: true,
        schemaBytes: tool.computedSchemaBytes
      }
    : {
        serverId,
        serverName,
        name,
        description,
        inputSchema,
        schemaBytes: tool.computedSchemaBytes
      }
  if (tool.title !== undefined) entry.title = tool.title
  if (tool.namespace !== undefined) entry.namespace = tool.namespace
  if (tool.annotations !== undefined) entry.annotations = tool.annotations
  if (deferSchemas) {
    const requiredParams = extractRequiredParams(inputSchema)
    if (requiredParams) entry.requiredParams = requiredParams
  }
  return entry
}

type SearchEnvelopeMeta = {
  readonly abstained?: boolean
  readonly corpusMissing?: boolean
  readonly unmatchedTerms?: readonly string[]
  readonly disambiguationHints?: readonly string[]
}

function serializeSearchPage(
  tools: McpSearchResultEntry[],
  deferSchemas: boolean,
  nextOffset?: number,
  meta?: SearchEnvelopeMeta
): string {
  const page: McpSearchResultPage = { tools }
  if (nextOffset !== undefined) page.nextOffset = nextOffset
  if (deferSchemas) {
    page.schemaDeferred = true
    page.schemaHint = MCP_DEFERRED_SCHEMA_HINT
  }
  if (meta?.abstained) {
    page.abstained = true
    page.corpusMissing = meta.corpusMissing ?? false
  }
  if (meta?.unmatchedTerms && meta.unmatchedTerms.length > 0) {
    page.unmatchedTerms = [...meta.unmatchedTerms]
  }
  if (meta?.disambiguationHints && meta.disambiguationHints.length > 0) {
    page.disambiguationHints = [...meta.disambiguationHints]
  }
  return JSON.stringify(page)
}

function matchesSearchFacets(
  tool: IndexedMcpTool,
  input: z.infer<typeof SearchInput>,
  exactKey: string | undefined
): boolean {
  if (input.serverId && input.serverId !== tool.serverId) return false
  if (input.serverName && tool.serverName.toLowerCase() !== input.serverName.toLowerCase()) {
    return false
  }
  if (input.namespace && tool.computedNamespace !== input.namespace.toLowerCase()) {
    return false
  }
  if (exactKey && tool.name.toLowerCase() !== exactKey) return false
  const ann = effectiveAnnotations(tool)
  if (input.readOnly !== undefined && ann.readOnlyHint !== input.readOnly) return false
  if (input.excludeDestructive === true && ann.destructiveHint !== false) return false
  if (input.openWorld !== undefined && ann.openWorldHint !== input.openWorld) return false
  return true
}

function catalogPage(tools: readonly IndexedMcpTool[], input: z.infer<typeof SearchInput>): string {
  const { query, offset = 0, limit, exactTool, includeSchema } = input
  const normalized = query?.trim()
  const exactKey = exactTool?.toLowerCase()
  const filtered = tools.filter((tool) => matchesSearchFacets(tool, input, exactKey))

  let matches: IndexedMcpTool[]
  let meta: SearchEnvelopeMeta | undefined

  if (normalized) {
    const result = searchHybridBm25(
      filtered.map((tool) => ({
        item: tool,
        id: `${tool.serverId}:${tool.name}`,
        name: tool.name,
        // Index server name, namespace, title, and top-level parameter names (never schema prose).
        identifiers: [tool.serverName, tool.namespace, tool.title, ...tool.topLevelParams],
        description: tool.description
      })),
      normalized
    )
    matches = result.ranked.map((hit) => hit.item)
    if (
      result.abstained ||
      result.unmatchedTerms.length > 0 ||
      result.disambiguationHints.length > 0
    ) {
      meta = {
        abstained: result.abstained,
        corpusMissing: result.corpusMissing,
        unmatchedTerms: result.unmatchedTerms,
        disambiguationHints: result.disambiguationHints
      }
    }
  } else {
    matches = filtered
  }

  const deferSchemas =
    matches.length > 0 &&
    (includeSchema === false ||
      (includeSchema === undefined &&
        !exactKey &&
        matches.length > 1 &&
        shouldDeferMcpSchemas(tools)))
  const pageSize = limit ?? (normalized && deferSchemas ? MCP_SEARCH_PAGE_SIZE : undefined)
  const page: McpSearchResultEntry[] = []
  // Reserve space for the serialized envelope, optional schemaHint/abstention metadata, and ,"nextOffset":<digits>.
  let bytes = Buffer.byteLength(serializeSearchPage([], deferSchemas, undefined, meta)) + 32
  const remaining = matches.slice(offset)
  for (const tool of remaining) {
    if (pageSize !== undefined && page.length >= pageSize) {
      return serializeSearchPage(page, deferSchemas, offset + page.length, meta)
    }
    const item = toSearchResultEntry(tool, deferSchemas)
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + (page.length > 0 ? 1 : 0)
    if (bytes + itemBytes > MAX_OUTPUT_BYTES) {
      if (!page.length)
        throw new Error('This MCP schema is too large to display. Choose a different tool.')
      return serializeSearchPage(page, deferSchemas, offset + page.length, meta)
    }
    bytes += itemBytes
    page.push(item)
  }
  return serializeSearchPage(page, deferSchemas, undefined, meta)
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

function parseExtractPathSegments(rawPath: string): string[] {
  return rawPath
    .trim()
    .replaceAll('[]', '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean)
}

function projectSinglePath(
  source: JsonValue,
  segments: readonly string[],
  index: number,
  depth: number
): JsonValue | undefined {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return undefined
  if (index >= segments.length) return source
  const segment = segments[index]
  if (Array.isArray(source)) {
    if (/^\d+$/.test(segment)) {
      const idx = Number.parseInt(segment, 10)
      if (idx < 0 || idx >= source.length) return undefined
      return projectSinglePath(source[idx], segments, index + 1, depth + 1)
    }
    const projectedItems: JsonValue[] = []
    for (const item of source) {
      const projected = projectSinglePath(item, segments, index, depth + 1)
      if (projected !== undefined) projectedItems.push(projected)
    }
    return projectedItems.length > 0 ? projectedItems : undefined
  }
  if (!isJsonObject(source) || !Object.hasOwn(source, segment)) return undefined
  const child = projectSinglePath(source[segment], segments, index + 1, depth + 1)
  if (child === undefined) return undefined
  return { [segment]: child }
}

function mergeProjectedJson(target: JsonValue, addition: JsonValue, depth: number): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return addition
  if (Array.isArray(target) && Array.isArray(addition) && target.length === addition.length) {
    return target.map((item, idx) => mergeProjectedJson(item, addition[idx], depth + 1))
  }
  if (isJsonObject(target) && isJsonObject(addition)) {
    const merged: JsonObject = { ...target }
    for (const [key, val] of Object.entries(addition)) {
      merged[key] = Object.hasOwn(merged, key)
        ? mergeProjectedJson(merged[key], val, depth + 1)
        : val
    }
    return merged
  }
  return addition
}

type FieldProjectionResult = {
  readonly text: string
  readonly extractedPaths: string[]
}

/**
 * Field projection (`vurb.ts` pattern) extracting selected JSON paths before inline truncation.
 * Supports dotted paths (`user.name`), array traversal (`items.id` / `items[].id`), and indices (`items[0].id`).
 */
function applyJsonFieldProjection(
  redactedText: string,
  paths: readonly string[]
): FieldProjectionResult {
  const structured = parseStructuredJson(redactedText)
  if (structured === null) return { text: redactedText, extractedPaths: [] }
  let combined: JsonValue | undefined
  const extractedPaths: string[] = []
  for (const path of paths) {
    const segments = parseExtractPathSegments(path)
    if (segments.length === 0) continue
    const projected = projectSinglePath(structured, segments, 0, 0)
    if (projected === undefined) continue
    extractedPaths.push(path)
    combined = combined === undefined ? projected : mergeProjectedJson(combined, projected, 0)
  }
  if (combined === undefined) {
    return { text: redactedText, extractedPaths: [] }
  }
  return { text: JSON.stringify(combined), extractedPaths }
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
function toolResult(
  serverName: string,
  toolName: string,
  rawText: string,
  maxInlineBytes: number,
  extract?: readonly string[],
  onSpillObservation?: McpSpillObservationHook
): string {
  // Always redact secrets BEFORE field projection or spilling so leaked tokens never leave the firewall.
  const preRedacted = redactMcpSecrets(rawText)
  const projected =
    extract && extract.length > 0
      ? applyJsonFieldProjection(preRedacted.text, extract)
      : { text: preRedacted.text, extractedPaths: [] }
  const presented = presentMcpCallOutput(projected.text, { maxInlineBytes })
  const totalRedactedSecrets = preRedacted.redactedSecrets + presented.redactedSecrets
  const text = presented.text

  let spillHandle: string | undefined
  if (presented.isTruncated && onSpillObservation) {
    // Spill the full post-redaction payload (never raw unredacted text!) for ReadToolResult recovery.
    const candidateHandle = onSpillObservation(preRedacted.text.toWellFormed(), {
      toolName,
      serverName
    })
    if (candidateHandle && HANDLE_PATTERN.test(candidateHandle)) {
      spillHandle = candidateHandle
    }
  }

  const encode = (end: number): string => {
    // Do not leave half a supplementary character at the truncation boundary.
    const split =
      end > 0 &&
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    const isTruncated = presented.isTruncated || end < text.length
    const envelope: McpCallEnvelope = {
      serverName,
      text: text.slice(0, split ? end - 1 : end).toWellFormed(),
      isTruncated
    }
    if (totalRedactedSecrets > 0) envelope.redactedSecrets = totalRedactedSecrets
    if (projected.extractedPaths.length > 0) envelope.extractedPaths = projected.extractedPaths
    if (isTruncated && spillHandle) {
      envelope.handle = spillHandle
      envelope.spillHint = MCP_SPILL_HINT
    }
    return JSON.stringify(envelope)
  }
  let low = 0
  let high = Math.min(text.length, MAX_OUTPUT_BYTES)
  const full = encode(high)
  if (Buffer.byteLength(full) <= MAX_OUTPUT_BYTES) return full
  // If envelope slicing truncated an output that wasn't already spilled, trigger spill now.
  if (!spillHandle && onSpillObservation) {
    const candidateHandle = onSpillObservation(preRedacted.text.toWellFormed(), {
      toolName,
      serverName
    })
    if (candidateHandle && HANDLE_PATTERN.test(candidateHandle)) {
      spillHandle = candidateHandle
    }
  }
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (Buffer.byteLength(encode(mid)) <= MAX_OUTPUT_BYTES) low = mid
    else high = mid
  }
  return encode(low)
}

/**
 * Pure fair water-filling L0 MCP server capability digest (`<= 1.5 KiB` default)
 * suitable for Ring-1 prompt injection, e.g.:
 * `github [24 tools: 18R/6W] — get_issue, list_prs, search_code (+21)`
 */
function buildL0McpServerMap(
  tools: readonly McpTool[],
  maxBytes = DEFAULT_MCP_L0_MAX_BYTES
): McpL0ServerMap {
  const budget = Math.max(128, Math.trunc(maxBytes))
  if (tools.length === 0) {
    return { text: '', totalServers: 0, totalTools: 0, omittedServers: 0, servers: [] }
  }

  const byServer = new Map<string, { serverId: string; serverName: string; tools: McpTool[] }>()
  for (const tool of tools) {
    const existing = byServer.get(tool.serverId)
    if (existing) {
      existing.tools.push(tool)
    } else {
      byServer.set(tool.serverId, {
        serverId: tool.serverId,
        serverName: tool.serverName,
        tools: [tool]
      })
    }
  }

  const grouped = [...byServer.values()]
    .map((group) => {
      const sortedTools = [...group.tools].sort((a, b) => a.name.localeCompare(b.name, 'en'))
      let readOnlyCount = 0
      for (const tool of sortedTools) {
        if (tool.annotations?.readOnlyHint === true) readOnlyCount += 1
      }
      return {
        serverId: group.serverId,
        serverName: group.serverName,
        tools: sortedTools,
        readOnlyCount,
        writeCount: sortedTools.length - readOnlyCount
      }
    })
    .sort(
      (a, b) =>
        a.serverName.localeCompare(b.serverName, 'en') || a.serverId.localeCompare(b.serverId)
    )

  const headerPrefix = (entry: (typeof grouped)[number]): string =>
    `${entry.serverName} [${entry.tools.length} ${entry.tools.length === 1 ? 'tool' : 'tools'}: ${entry.readOnlyCount}R/${entry.writeCount}W]`

  // Determine how many servers fit within budget.
  const active: typeof grouped = []
  let minBytes = 0
  for (const entry of grouped) {
    const compactBytes = Buffer.byteLength(headerPrefix(entry), 'utf8') + 1
    if (minBytes + compactBytes > budget) break
    active.push(entry)
    minBytes += compactBytes
  }
  const omittedServers = grouped.length - active.length
  const omittedFooter =
    omittedServers > 0
      ? `[+${omittedServers} more MCP ${omittedServers === 1 ? 'server' : 'servers'}; use SearchMcpTools]`
      : ''
  const footerBytes = omittedFooter ? Buffer.byteLength(omittedFooter, 'utf8') + 1 : 0
  const usableBudget = Math.max(0, budget - footerBytes)

  // Re-trim active list if footer pushed minBytes over budget.
  while (active.length > 0) {
    const required = active.reduce(
      (sum, entry) => sum + Buffer.byteLength(headerPrefix(entry), 'utf8') + 1,
      0
    )
    if (required <= usableBudget) break
    active.pop()
  }

  const fullNeeds = active.map((entry) => {
    const full = `${headerPrefix(entry)} — ${entry.tools.map((t) => t.name).join(', ')}`
    return Buffer.byteLength(full, 'utf8') + 1
  })

  // Water-filling allocation across active servers.
  const allocations = Array.from({ length: active.length }, () => 0)
  const unsettled = new Set<number>(active.map((_, idx) => idx))
  let pool = usableBudget
  while (unsettled.size > 0 && pool > 0) {
    const share = Math.floor(pool / unsettled.size)
    if (share <= 0) break
    let settledAny = false
    for (const idx of unsettled) {
      const needed = fullNeeds[idx] - allocations[idx]
      if (needed <= share) {
        allocations[idx] += needed
        pool -= needed
        unsettled.delete(idx)
        settledAny = true
      }
    }
    if (!settledAny) {
      for (const idx of unsettled) {
        allocations[idx] += share
        pool -= share
      }
      for (const idx of unsettled) {
        if (pool <= 0) break
        allocations[idx] += 1
        pool -= 1
      }
      break
    }
  }

  const lines: string[] = []
  const digests: McpL0ServerDigest[] = []
  for (let i = 0; i < active.length; i++) {
    const entry = active[i]
    const lineBudget = Math.max(0, allocations[i] - 1)
    const prefix = headerPrefix(entry)
    const sampleTools: string[] = []
    let line = prefix
    const sepPrefix = `${prefix} — `
    if (Buffer.byteLength(sepPrefix, 'utf8') + 4 <= lineBudget) {
      let current = sepPrefix
      for (let t = 0; t < entry.tools.length; t++) {
        const name = entry.tools[t].name
        const more = entry.tools.length - (t + 1)
        const suffix = more > 0 ? ` (+${more})` : ''
        const sep = sampleTools.length > 0 ? ', ' : ''
        const candidate = `${current}${sep}${name}${suffix}`
        if (Buffer.byteLength(candidate, 'utf8') > lineBudget) break
        current = `${current}${sep}${name}`
        sampleTools.push(name)
      }
      if (sampleTools.length > 0) {
        const remaining = entry.tools.length - sampleTools.length
        line = remaining > 0 ? `${current} (+${remaining})` : current
      }
    }
    lines.push(sliceUtf8ToMaxBytes(line, lineBudget).text)
    digests.push({
      serverId: entry.serverId,
      serverName: entry.serverName,
      totalTools: entry.tools.length,
      readOnlyCount: entry.readOnlyCount,
      writeCount: entry.writeCount,
      sampleTools
    })
  }

  const finalOmitted = grouped.length - active.length
  if (finalOmitted > 0) {
    lines.push(
      `[+${finalOmitted} more MCP ${finalOmitted === 1 ? 'server' : 'servers'}; use SearchMcpTools]`
    )
  }

  const joined = sliceUtf8ToMaxBytes(lines.join('\n'), budget).text
  return {
    text: joined,
    totalServers: grouped.length,
    totalTools: tools.length,
    omittedServers: finalOmitted,
    servers: digests
  }
}

function createMcpTools(
  snapshot: readonly McpTool[],
  options?: McpToolsOptions
): RegisteredAgentTool[] {
  const maxInlineBytes = options?.maxInlineBytes ?? MAX_MCP_INLINE_BYTES
  const onSpillObservation = options?.onSpillObservation
  // Pin the exact catalog, precompute schema sizes, and clone schemas before a potentially long approval.
  const tools: IndexedMcpTool[] = snapshot.map((tool) => {
    const clonedSchema = structuredClone(tool.inputSchema)
    const properties = clonedSchema.properties
    const topLevelParams = isJsonObject(properties) ? Object.keys(properties) : []
    return {
      ...tool,
      inputSchema: clonedSchema,
      computedSchemaBytes: computeSchemaBytes({
        schemaBytes: tool.schemaBytes,
        inputSchema: clonedSchema
      }),
      computedNamespace: inferToolNamespace(tool),
      topLevelParams
    }
  })
  const resolve = (input: z.infer<typeof McpCallInputSchema>): IndexedMcpTool => {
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
      'Search enabled MCP tools by keywords in tool, server, namespace or parameter names and descriptions, or filter by facets (serverId, serverName, namespace, readOnly, excludeDestructive, openWorld). Omit filters to browse. Large catalogs return up to 5 ranked summaries per query by default. Use nextOffset as offset for more. Set includeSchema: false for summaries only. Inspect the full schema with serverId, exactTool and includeSchema: true before calling CallMcpTool.',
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
      'Call one external MCP tool from SearchMcpTools using the exact serverId, tool name, arguments object (16 KiB), and optional extract JSON paths. Always requires approval. Returns untrusted text filtered by the outbound presenter firewall (secret-redacted and capped at 12 KiB inline, with an optional ReadToolResult handle when truncated). Check for partial effects before repeating any failed call.',
    inputSchema: McpCallInputSchema,
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    isConcurrencySafe(input) {
      const found = tools.filter(
        ({ serverId, name }) => serverId === input.serverId && name === input.tool
      )
      if (found.length !== 1) return false
      const annotations = found[0].annotations
      return annotations?.readOnlyHint === true && annotations?.idempotentHint === true
    },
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
        return {
          output: toolResult(
            entry.serverName,
            entry.name,
            text,
            maxInlineBytes,
            input.extract,
            onSpillObservation
          )
        }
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
  DEFAULT_MCP_L0_MAX_BYTES,
  MAX_MCP_INLINE_BYTES,
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  buildL0McpServerMap,
  createMcpTools,
  presentMcpCallOutput,
  shouldDeferMcpSchemas,
  type McpL0ServerDigest,
  type McpL0ServerMap,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook,
  type McpTool,
  type McpToolSource,
  type McpToolsOptions
}
