import { createHash } from 'node:crypto'

import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import { McpCallInputSchema, type McpToolAnnotations } from '@mico/protocol/schemas'
import { canonicalizeJson } from '../governance/policy/approval-format'
import {
  bindCodeModeDescriptors,
  CallMcpToolOutputSchema,
  mcpToolDescriptor,
  renderMcpCatalogPage
} from '../governance/sandbox/code-mode/sdk-generator'
import type { CodeModeToolDescriptor } from '../ports/code-mode'
import {
  createHybridBm25Index,
  type PreparedBm25Index,
  searchHybridBm25
} from '../search/hybrid-bm25'
import { defineAgentTool, registerTool, type RegisteredAgentTool } from './contract'
import { applyJsonFieldProjection, parseStructuredJson } from './projection'
import { redactSecrets } from '../governance/sandbox/secret-redactor'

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
const MCP_INLINE_SCHEMA_PAGE_BYTES = 4 * 1024
const MCP_EXACT_TOOLS_MAX = 8
const MCP_DISAMBIGUATION_MAX = 3
// Preserve the page size when expanding a ranked search to full schemas.
// Keep small related tool sets together for multi-step workflows.
const MCP_SEARCH_PAGE_SIZE = 5
const MCP_DEFERRED_SCHEMA_HINT =
  'Inspect full schemas in one call using includeSchema: true (up to 5 matches), exactTools: [...], or format: "ts_stub" before calling CallMcpTool.'
const MCP_SPILL_HINT =
  'Full redacted output stored; call ReadToolResult with this handle to inspect omitted sections.'
const DEFAULT_MCP_L0_MAX_BYTES = 1_536
const MCP_RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|retry\s+after/i
const EMPTY_EXACT_KEYS: ReadonlySet<string> = new Set()

/**
 * Outbound MCP Presenter firewall inline ceiling modeled on `vinkius-labs/mcpfusion`
 * (Presenter payload shaping + Late Guillotine PII/secret redaction). Keeps
 * untrusted external tool output bounded well below the 32 KiB envelope cap.
 */
const MAX_MCP_INLINE_BYTES = 12 * 1024
const MAX_MCP_STRUCTURED_DATA_BYTES = 1024 * 1024
const MAX_JSON_TRAVERSAL_DEPTH = 32
const HANDLE_PATTERN = /^[a-f0-9]{24}$/

const JsonValueSchema = z.json()
const RequiredParamsSchema = z.array(z.string().min(1))

const SearchMcpToolsOutputSchema = z.union([
  z.object({
    tools: z.array(
      z.object({
        serverId: z.string(),
        serverName: z.string(),
        name: z.string(),
        title: z.string().optional(),
        namespace: z.string().optional(),
        description: z.string(),
        inputSchema: z.record(z.string(), z.json()),
        schemaDigest: z.string().optional(),
        schemaDeferred: z.boolean().optional(),
        schemaBytes: z.number().int().optional(),
        requiredParams: z.array(z.string()).optional(),
        annotations: z.json().optional()
      })
    ),
    nextOffset: z.number().int().optional(),
    schemaDeferred: z.boolean().optional(),
    schemaHint: z.string().optional(),
    abstained: z.boolean().optional(),
    corpusMissing: z.boolean().optional(),
    unmatchedTerms: z.array(z.string()).optional(),
    disambiguationHints: z.array(z.string()).optional()
  }),
  z.object({
    format: z.literal('ts_stub'),
    stubs: z.string(),
    toolCount: z.number().int(),
    nextOffset: z.number().int().optional(),
    abstained: z.boolean().optional(),
    corpusMissing: z.boolean().optional(),
    unmatchedTerms: z.array(z.string()).optional(),
    disambiguationHints: z.array(z.string()).optional()
  })
])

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
  exactTools: z.array(z.string().trim().min(1).max(128)).min(1).max(MCP_EXACT_TOOLS_MAX).optional(),
  includeSchema: z.boolean().optional(),
  format: z.enum(['json_schema', 'ts_stub']).optional()
})

interface McpToolCallResult {
  /** Bounded text for the model-facing presenter. */
  readonly text: string
  /** Complete JSON after host binding redaction, independent of the text preview. */
  readonly structuredJson?: string
}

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
  readonly schemaDigest?: string
  readonly schemaBytes?: number
  readonly annotations?: McpToolAnnotations
  readonly timeoutMs?: number
  /** Optional local check before prompting. Must not contact a server or grant approval. */
  readonly assertCallable?: (args: JsonObject) => void | Promise<void>
  /** Recheck identity, current permissions and schema before sending the approved input. */
  readonly call: (args: JsonObject, signal: AbortSignal) => Promise<string>
  /** Same checks and single dispatch as call, with an optional machine-readable result. */
  readonly callWithData?: (args: JsonObject, signal: AbortSignal) => Promise<McpToolCallResult>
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
  schemaDigest?: string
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

type McpStubSearchResultPage = {
  format: 'ts_stub'
  stubs: string
  toolCount: number
  nextOffset?: number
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
  readonly sdkDescriptor: CodeModeToolDescriptor
  readonly computedSchemaBytes: number
  readonly computedSchemaDigest: string
  readonly computedNamespace: string
  readonly topLevelParams: readonly string[]
}

type EmptyFieldStripResult = {
  readonly text: string
  readonly strippedEmptyFields: number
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

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function computeMcpToolSchemaDigest(
  tool: Pick<McpTool, 'schemaDigest' | 'inputSchema' | 'annotations'>
): string {
  const preSupplied = tool.schemaDigest?.trim()
  if (preSupplied) return preSupplied
  const ann = effectiveAnnotations(tool)
  const annotationsPayload: JsonObject = {
    readOnlyHint: ann.readOnlyHint,
    destructiveHint: ann.destructiveHint,
    idempotentHint: ann.idempotentHint,
    openWorldHint: ann.openWorldHint
  }
  if (ann.title !== undefined) annotationsPayload.title = ann.title
  const payload: JsonObject = {
    inputSchema: tool.inputSchema,
    annotations: annotationsPayload
  }
  return createHash('sha256').update(canonicalizeJson(payload)).digest('hex')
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
  if (SHA256_HEX_RE.test(tool.computedSchemaDigest)) entry.schemaDigest = tool.computedSchemaDigest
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

function buildSearchPageObject(
  tools: McpSearchResultEntry[],
  deferSchemas: boolean,
  nextOffset?: number,
  meta?: SearchEnvelopeMeta
): McpSearchResultPage {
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
  return page
}

function serializeSearchPage(
  tools: McpSearchResultEntry[],
  deferSchemas: boolean,
  nextOffset?: number,
  meta?: SearchEnvelopeMeta
): string {
  return JSON.stringify(buildSearchPageObject(tools, deferSchemas, nextOffset, meta))
}

function matchesSearchFacets(
  tool: IndexedMcpTool,
  input: z.infer<typeof SearchInput>,
  exactKeys: ReadonlySet<string>
): boolean {
  if (input.serverId && input.serverId !== tool.serverId) return false
  if (input.serverName && tool.serverName.toLowerCase() !== input.serverName.toLowerCase()) {
    return false
  }
  if (input.namespace && tool.computedNamespace !== input.namespace.toLowerCase()) {
    return false
  }
  if (exactKeys.size > 0 && !exactKeys.has(tool.name.toLowerCase())) return false
  const ann = effectiveAnnotations(tool)
  if (input.readOnly !== undefined && ann.readOnlyHint !== input.readOnly) return false
  if (input.excludeDestructive === true && ann.destructiveHint !== false) return false
  if (input.openWorld !== undefined && ann.openWorldHint !== input.openWorld) return false
  return true
}

type RequestedExactNames = {
  readonly names: readonly string[]
  readonly keys: ReadonlySet<string>
}

type MutableSearchEnvelopeMeta = {
  abstained?: boolean
  corpusMissing?: boolean
  unmatchedTerms?: string[]
  disambiguationHints?: string[]
}

function collectRequestedExactNames(input: z.infer<typeof SearchInput>): RequestedExactNames {
  const names: string[] = []
  const keys = new Set<string>()
  const add = (raw: string | undefined): void => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (keys.has(key)) return
    keys.add(key)
    names.push(trimmed)
  }
  add(input.exactTool)
  if (input.exactTools) {
    for (const item of input.exactTools) add(item)
  }
  return { names, keys }
}

function toBm25Document(tool: IndexedMcpTool) {
  return {
    item: tool,
    id: `${tool.serverId}:${tool.name}`,
    name: tool.name,
    // Index server name, namespace, title, and top-level parameter names (never schema prose).
    identifiers: [tool.serverName, tool.namespace, tool.title, ...tool.topLevelParams],
    description: tool.description
  }
}

function suggestFuzzyToolNames(
  pool: readonly IndexedMcpTool[],
  missedTerms: readonly string[],
  maxSuggestions = MCP_DISAMBIGUATION_MAX,
  prebuiltIndex?: PreparedBm25Index<IndexedMcpTool>
): string[] {
  if (pool.length === 0 || missedTerms.length === 0) return []
  const index = prebuiltIndex ?? createHybridBm25Index(pool.map(toBm25Document))
  const seen = new Set<string>()
  const suggestions: string[] = []
  const collectFrom = (queryText: string): void => {
    const result = index.search(queryText)
    for (const hit of result.ranked) {
      const key = hit.item.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      suggestions.push(hit.item.name)
      if (suggestions.length >= maxSuggestions) return
    }
  }
  for (const term of missedTerms) {
    collectFrom(term)
    if (suggestions.length >= maxSuggestions) return suggestions
  }
  if (missedTerms.length > 1) {
    collectFrom(missedTerms.join(' '))
  }
  return suggestions
}

function mergeSearchMeta(
  base: SearchEnvelopeMeta | undefined,
  patch: SearchEnvelopeMeta
): SearchEnvelopeMeta {
  const unmatchedSet = new Set<string>(base?.unmatchedTerms ?? [])
  for (const term of patch.unmatchedTerms ?? []) unmatchedSet.add(term)
  const hintSet = new Set<string>(base?.disambiguationHints ?? [])
  for (const hint of patch.disambiguationHints ?? []) hintSet.add(hint)
  const merged: MutableSearchEnvelopeMeta = {}
  const abstained = patch.abstained ?? base?.abstained
  if (abstained !== undefined) {
    merged.abstained = abstained
    merged.corpusMissing = patch.corpusMissing ?? base?.corpusMissing ?? false
  }
  if (unmatchedSet.size > 0) merged.unmatchedTerms = [...unmatchedSet]
  if (hintSet.size > 0) merged.disambiguationHints = [...hintSet]
  return merged
}

/** Reserve names against the entire snapshot, including entries hidden by a child profile. */
function buildMcpCodeModeDescriptors(
  tools: readonly McpTool[] = [],
  allow?: (serverId: string, toolName: string) => boolean
): CodeModeToolDescriptor[] {
  const descriptors = bindCodeModeDescriptors(
    tools.map((tool) =>
      mcpToolDescriptor({ ...tool, schemaDigest: computeMcpToolSchemaDigest(tool) })
    )
  )
  return allow
    ? descriptors.filter((entry) => entry.mcp && allow(entry.mcp.serverId, entry.mcp.toolName))
    : descriptors
}

function buildStubSearchPageObject(
  tools: readonly IndexedMcpTool[],
  nextOffset?: number,
  meta?: SearchEnvelopeMeta
): McpStubSearchResultPage {
  const page: McpStubSearchResultPage = {
    format: 'ts_stub',
    stubs: renderMcpCatalogPage(tools.map((tool) => tool.sdkDescriptor)),
    toolCount: tools.length
  }
  if (nextOffset !== undefined) page.nextOffset = nextOffset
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
  return page
}

function serializeStubSearchPage(
  tools: readonly IndexedMcpTool[],
  nextOffset?: number,
  meta?: SearchEnvelopeMeta
): string {
  return JSON.stringify(buildStubSearchPageObject(tools, nextOffset, meta))
}

type CatalogStubPageResult = {
  readonly output: string
  readonly structuredContent: McpStubSearchResultPage
}

type CatalogPageResult = {
  readonly output: string
  readonly structuredContent: McpSearchResultPage | McpStubSearchResultPage
}

function catalogStubPage(
  matches: readonly IndexedMcpTool[],
  allTools: readonly IndexedMcpTool[],
  input: z.infer<typeof SearchInput>,
  hasExactLookup: boolean,
  meta?: SearchEnvelopeMeta
): CatalogStubPageResult {
  const { query, offset = 0, limit } = input
  const normalized = query?.trim()
  const pageSize =
    limit ??
    (normalized && !hasExactLookup && matches.length > 1 && shouldDeferMcpSchemas(allTools)
      ? MCP_SEARCH_PAGE_SIZE
      : undefined)
  const remaining = matches.slice(offset)
  const selected: IndexedMcpTool[] = []

  for (const tool of remaining) {
    if (pageSize !== undefined && selected.length >= pageSize) {
      const pageObj = buildStubSearchPageObject(selected, offset + selected.length, meta)
      return { output: JSON.stringify(pageObj), structuredContent: pageObj }
    }
    const candidate = [...selected, tool]
    const hasMore = offset + candidate.length < matches.length
    const serialized = serializeStubSearchPage(
      candidate,
      hasMore ? offset + candidate.length : undefined,
      meta
    )
    if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTPUT_BYTES) {
      if (selected.length === 0) {
        throw new Error('This MCP stub is too large to display. Choose a different tool.')
      }
      const pageObj = buildStubSearchPageObject(selected, offset + selected.length, meta)
      return { output: JSON.stringify(pageObj), structuredContent: pageObj }
    }
    selected.push(tool)
  }

  const pageObj = buildStubSearchPageObject(selected, undefined, meta)
  return { output: JSON.stringify(pageObj), structuredContent: pageObj }
}

function catalogPage(
  tools: readonly IndexedMcpTool[],
  input: z.infer<typeof SearchInput>,
  fullBm25Index?: PreparedBm25Index<IndexedMcpTool>
): CatalogPageResult {
  const { query, offset = 0, limit, includeSchema, format } = input
  const normalized = query?.trim()
  const { names: requestedExactNames, keys: exactKeys } = collectRequestedExactNames(input)
  const hasExactLookup = exactKeys.size > 0
  const hasExactBatch = Boolean(input.exactTools?.length)
  const filtered = tools.filter((tool) => matchesSearchFacets(tool, input, exactKeys))

  let matches: IndexedMcpTool[]
  let meta: SearchEnvelopeMeta | undefined

  if (normalized) {
    const result =
      filtered.length === tools.length && fullBm25Index !== undefined
        ? fullBm25Index.search(normalized)
        : searchHybridBm25(filtered.map(toBm25Document), normalized)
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

  if (hasExactLookup) {
    const matchedNamesLower = new Set(matches.map((tool) => tool.name.toLowerCase()))
    const missedExactNames = requestedExactNames.filter(
      (name) => !matchedNamesLower.has(name.toLowerCase())
    )
    if (missedExactNames.length > 0) {
      const facetPool = tools.filter((tool) => matchesSearchFacets(tool, input, EMPTY_EXACT_KEYS))
      const suggestionPool = facetPool.length > 0 ? facetPool : tools
      const suggestions = suggestFuzzyToolNames(
        suggestionPool,
        missedExactNames,
        MCP_DISAMBIGUATION_MAX,
        suggestionPool.length === tools.length ? fullBm25Index : undefined
      )
      const fallbackHints =
        suggestions.length > 0
          ? suggestions
          : tools.length === 0
            ? ['No enabled MCP tools are connected.']
            : [
                'No matching MCP tool found; omit exactTool/exactTools or broaden filters to browse available tools.'
              ]
      const missPatch: MutableSearchEnvelopeMeta = {
        unmatchedTerms: missedExactNames,
        disambiguationHints: fallbackHints
      }
      if (matches.length === 0) {
        missPatch.abstained = true
        missPatch.corpusMissing = suggestions.length === 0
      }
      meta = mergeSearchMeta(meta, missPatch)
    }
  }

  if (matches.length === 0) {
    if (!meta?.abstained) {
      const facetHints: string[] = []
      if (tools.length === 0) {
        facetHints.push('No enabled MCP tools are connected.')
      } else {
        const hintQuery = [input.serverName, input.namespace].filter((term): term is string =>
          Boolean(term?.trim())
        )
        const fuzzy = suggestFuzzyToolNames(tools, hintQuery, MCP_DISAMBIGUATION_MAX, fullBm25Index)
        if (fuzzy.length > 0) {
          facetHints.push(...fuzzy)
        } else {
          facetHints.push(
            `No tools matched the active filters (${tools.length} connected); relax filters to browse available tools.`
          )
        }
      }
      meta = mergeSearchMeta(meta, {
        abstained: true,
        corpusMissing: tools.length === 0,
        disambiguationHints: facetHints
      })
    } else if (!meta.disambiguationHints?.length && tools.length > 0 && filtered.length === 0) {
      meta = mergeSearchMeta(meta, {
        disambiguationHints: [
          `No tools matched the active filters (${tools.length} connected); relax filters to search all tools.`
        ]
      })
    }
  } else if (offset >= matches.length) {
    meta = mergeSearchMeta(meta, {
      abstained: true,
      corpusMissing: false,
      disambiguationHints: [
        `Offset ${offset} is out of range for ${matches.length} matching ${matches.length === 1 ? 'tool' : 'tools'}; retry with offset: 0.`
      ]
    })
  }

  if (format === 'ts_stub') {
    return catalogStubPage(matches, tools, input, hasExactLookup, meta)
  }

  const remaining = matches.slice(offset)
  const narrowSmallCatalogInline =
    includeSchema === undefined &&
    Boolean(normalized) &&
    !shouldDeferMcpSchemas(tools) &&
    matches.length > 0 &&
    matches.length <= MCP_SEARCH_PAGE_SIZE &&
    matches.reduce((sum, tool) => sum + tool.computedSchemaBytes, 0) <= MCP_INLINE_SCHEMA_PAGE_BYTES
  const multiResultSearch = !hasExactLookup && matches.length > 1
  const deferSchemas =
    remaining.length > 0 &&
    (includeSchema === false ||
      (includeSchema === undefined && multiResultSearch && !narrowSmallCatalogInline))
  const cappedExplicitInclude = includeSchema === true && !hasExactLookup
  const pageSize = cappedExplicitInclude
    ? Math.min(limit ?? MCP_SEARCH_PAGE_SIZE, MCP_SEARCH_PAGE_SIZE)
    : hasExactBatch && !deferSchemas
      ? Math.min(limit ?? MCP_EXACT_TOOLS_MAX, MCP_EXACT_TOOLS_MAX)
      : (limit ??
        (normalized && (multiResultSearch || deferSchemas) ? MCP_SEARCH_PAGE_SIZE : undefined))
  const page: McpSearchResultEntry[] = []
  // Reserve space for the serialized envelope, optional schemaHint/abstention metadata, and ,"nextOffset":<digits>.
  let bytes = Buffer.byteLength(serializeSearchPage([], deferSchemas, undefined, meta)) + 32
  for (const tool of remaining) {
    if (pageSize !== undefined && page.length >= pageSize) {
      const pageObj = buildSearchPageObject(page, deferSchemas, offset + page.length, meta)
      return { output: JSON.stringify(pageObj), structuredContent: pageObj }
    }
    const item = toSearchResultEntry(tool, deferSchemas)
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + (page.length > 0 ? 1 : 0)
    if (bytes + itemBytes > MAX_OUTPUT_BYTES) {
      if (!page.length)
        throw new Error('This MCP schema is too large to display. Choose a different tool.')
      const pageObj = buildSearchPageObject(page, deferSchemas, offset + page.length, meta)
      return { output: JSON.stringify(pageObj), structuredContent: pageObj }
    }
    bytes += itemBytes
    page.push(item)
  }
  const pageObj = buildSearchPageObject(page, deferSchemas, undefined, meta)
  return { output: JSON.stringify(pageObj), structuredContent: pageObj }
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

/**
 * Late Guillotine secret redaction (`vinkius-labs/mcpfusion` + decoded-view redaction):
 * deterministically scrubs raw and single-layer obfuscated credentials before external
 * MCP text enters context.
 */
function redactMcpSecrets(text: string): SecretRedactionResult {
  const result = redactSecrets(text)
  return { text: result.text, redactedSecrets: result.redactedCount }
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
    // Both size candidates share the same compacted children. Rewalking the
    // retained ends at each level multiplies work for deeply nested arrays.
    const compacted = value.map((item) => capArraysInJson(item, maxKept, depth + 1))
    if (value.length > maxKept && value.length > 1) {
      const headCount = Math.ceil(maxKept / 2)
      const tailCount = Math.floor(maxKept / 2)
      const omittedItems = value.length - headCount - tailCount
      const marker: JsonObject = {
        _truncated: true,
        omittedItems,
        totalItems: value.length
      }
      const truncated: JsonValue[] = [
        ...compacted.slice(0, headCount),
        marker,
        ...compacted.slice(compacted.length - tailCount)
      ]
      if (
        Buffer.byteLength(JSON.stringify(truncated)) < Buffer.byteLength(JSON.stringify(compacted))
      ) {
        return truncated
      }
    }
    return compacted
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

type McpStructuredCallResult = {
  readonly output: string
  readonly structuredContent: JsonObject
}

// Measure the serialized envelope, including escaping, without ever slicing JSON.
function readMcpData(
  result: McpToolCallResult,
  projectedText: string,
  extract?: readonly string[]
): JsonValue | undefined {
  const { structuredJson } = result
  // Text-only tools historically expose objects and arrays. Never infer data from a
  // compacted preview or promote a plain text response like "123" to a number.
  if (structuredJson === undefined) {
    if (Buffer.byteLength(projectedText) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
    return parseStructuredJson(projectedText) ?? undefined
  }
  if (Buffer.byteLength(structuredJson) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
  let json = projectedText
  if (structuredJson !== result.text) {
    const safeJson = redactMcpSecrets(structuredJson).text
    json = extract?.length ? applyJsonFieldProjection(safeJson, extract).text : safeJson
  }
  if (Buffer.byteLength(json) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
  try {
    // Explicit MCP structured output can be any JSON value, including null.
    const parsed = JsonValueSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function toolResult(
  serverName: string,
  toolName: string,
  result: McpToolCallResult,
  maxInlineBytes: number,
  extract?: readonly string[],
  onSpillObservation?: McpSpillObservationHook
): McpStructuredCallResult {
  // Always redact secrets BEFORE field projection or spilling so leaked tokens never leave the firewall.
  const preRedacted = redactMcpSecrets(result.text)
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

  const redactedStructuredData = readMcpData(result, projected.text, extract)

  const buildEnvelope = (end: number): McpCallEnvelope => {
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
    return envelope
  }

  const toStructured = (envelope: McpCallEnvelope): JsonObject => {
    const structured: JsonObject = {
      serverName: envelope.serverName,
      text: envelope.text,
      isTruncated: envelope.isTruncated
    }
    if (envelope.redactedSecrets !== undefined)
      structured.redactedSecrets = envelope.redactedSecrets
    if (envelope.handle !== undefined) structured.handle = envelope.handle
    if (envelope.spillHint !== undefined) structured.spillHint = envelope.spillHint
    if (envelope.extractedPaths !== undefined) structured.extractedPaths = envelope.extractedPaths
    if (redactedStructuredData !== undefined) structured.data = redactedStructuredData
    return structured
  }

  let low = 0
  let high = Math.min(text.length, MAX_OUTPUT_BYTES)
  const fullEnvelope = buildEnvelope(high)
  const full = JSON.stringify(fullEnvelope)
  if (Buffer.byteLength(full) <= MAX_OUTPUT_BYTES) {
    return { output: full, structuredContent: toStructured(fullEnvelope) }
  }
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
    if (Buffer.byteLength(JSON.stringify(buildEnvelope(mid))) <= MAX_OUTPUT_BYTES) low = mid
    else high = mid
  }
  const boundedEnvelope = buildEnvelope(low)
  return {
    output: JSON.stringify(boundedEnvelope),
    structuredContent: toStructured(boundedEnvelope)
  }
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
  const budget = Math.max(128, Math.trunc(maxBytes) || 0)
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

  // Reserve complete headers and the discovery hint before sharing the sample budget.
  const active: typeof grouped = []
  const allocations: number[] = []
  let pool = budget + 1 // Last line has no trailing newline.
  for (const entry of grouped) {
    const compactBytes = Buffer.byteLength(headerPrefix(entry), 'utf8') + 1
    if (compactBytes > pool) continue
    active.push(entry)
    allocations.push(compactBytes)
    pool -= compactBytes
  }
  let footer = ''
  while (active.length < grouped.length) {
    const omitted = grouped.length - active.length
    footer = `[+${omitted} more MCP ${omitted === 1 ? 'server' : 'servers'}; use SearchMcpTools]`
    const footerBytes = Buffer.byteLength(footer) + 1
    if (footerBytes <= pool) {
      pool -= footerBytes
      break
    }
    active.pop()
    pool += allocations.pop()!
  }

  const fullNeeds = active.map((entry) => {
    const full = `${headerPrefix(entry)} — ${entry.tools.map((t) => t.name).join(', ')}`
    return Buffer.byteLength(full, 'utf8') + 1
  })

  // Water-filling allocation across active servers.
  const unsettled = new Set<number>(active.map((_, idx) => idx))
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
    lines.push(line)
    digests.push({
      serverId: entry.serverId,
      serverName: entry.serverName,
      totalTools: entry.tools.length,
      readOnlyCount: entry.readOnlyCount,
      writeCount: entry.writeCount,
      sampleTools
    })
  }

  if (footer) lines.push(footer)
  return {
    text: lines.join('\n'),
    totalServers: grouped.length,
    totalTools: tools.length,
    omittedServers: grouped.length - active.length,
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
  const descriptors = bindCodeModeDescriptors(snapshot.map(mcpToolDescriptor))
  const tools: IndexedMcpTool[] = snapshot.map((tool, index) => {
    const clonedSchema = structuredClone(tool.inputSchema)
    const properties = clonedSchema.properties
    const topLevelParams = isJsonObject(properties) ? Object.keys(properties) : []
    return {
      ...tool,
      sdkDescriptor: { ...descriptors[index], inputSchema: clonedSchema },
      inputSchema: clonedSchema,
      computedSchemaBytes: computeSchemaBytes({
        schemaBytes: tool.schemaBytes,
        inputSchema: clonedSchema
      }),
      computedSchemaDigest: computeMcpToolSchemaDigest({
        schemaDigest: tool.schemaDigest,
        inputSchema: clonedSchema,
        annotations: tool.annotations
      }),
      computedNamespace: inferToolNamespace(tool),
      topLevelParams
    }
  })
  const fullBm25Index = createHybridBm25Index(tools.map(toBm25Document))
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
      'Search enabled MCP tools by keywords in tool, server, namespace or parameter names and descriptions, or filter by facets (serverId, serverName, namespace, readOnly, excludeDestructive, openWorld). Omit filters to browse. Large or broad multi-result searches defer bulky input schemas; inspect full schemas in one call using includeSchema: true (up to 5 matches per page), exactTool, exactTools (up to 8 tools), or format: "ts_stub" for compact TypeScript stubs. Inspect the full schema or stub before calling CallMcpTool.',
    inputSchema: SearchInput,
    outputSchema: SearchMcpToolsOutputSchema,
    codeMode: { namespace: 'tools', method: 'searchMcpTools', readOnly: true },
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input) {
      const page = catalogPage(tools, input, fullBm25Index)
      return {
        output: page.output,
        structuredContent: JsonValueSchema.parse(page.structuredContent)
      }
    }
  })
  const call = defineAgentTool({
    name: 'CallMcpTool',
    description:
      'Call one external MCP tool from SearchMcpTools using the exact serverId, tool name, arguments object (16 KiB), and optional extract JSON paths. Always requires approval. Returns untrusted text filtered by the outbound presenter firewall (secret-redacted and capped at 12 KiB inline, with an optional ReadToolResult handle when truncated). Check for partial effects before repeating any failed call.',
    inputSchema: McpCallInputSchema,
    outputSchema: CallMcpToolOutputSchema,
    codeMode: { namespace: 'tools', method: 'callMcpTool' },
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
      const { serverId, serverName, target, computedSchemaDigest } = resolve(input)
      return {
        kind: 'mcp',
        server: { serverId, serverName, target, schemaDigest: computedSchemaDigest },
        schemaDigest: computedSchemaDigest
      }
    },
    async execute(input, { signal }) {
      const entry = resolve(input)
      try {
        signal.throwIfAborted()
        const result = entry.callWithData
          ? await entry.callWithData(input.arguments, signal)
          : { text: await entry.call(input.arguments, signal) }
        signal.throwIfAborted()
        const presented = toolResult(
          entry.serverName,
          entry.name,
          result,
          maxInlineBytes,
          input.extract,
          onSpillObservation
        )
        return {
          output: presented.output,
          structuredContent: presented.structuredContent
        }
      } catch (error) {
        signal.throwIfAborted()
        const detail =
          error instanceof Error
            ? redactMcpSecrets(error.message).text.slice(0, 2048).toWellFormed()
            : ''
        if (MCP_RATE_LIMIT_RE.test(detail)) {
          throw new Error(
            `MCP call rate-limited (not executed). ${detail} Retry the same call after the suggested wait without duplicating prior steps.`
          )
        }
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
  MCP_EXACT_TOOLS_MAX,
  MCP_INLINE_SCHEMA_PAGE_BYTES,
  buildL0McpServerMap,
  buildMcpCodeModeDescriptors,
  computeMcpToolSchemaDigest,
  createMcpTools,
  presentMcpCallOutput,
  shouldDeferMcpSchemas,
  type McpL0ServerDigest,
  type McpL0ServerMap,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook,
  type McpTool,
  type McpToolCallResult,
  type McpToolSource,
  type McpToolsOptions
}
