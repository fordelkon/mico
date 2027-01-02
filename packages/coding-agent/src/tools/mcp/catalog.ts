import { createHash } from 'node:crypto'
import type { JsonObject } from '@mico/ai-providers'
import {
  bindCodeModeDescriptors,
  type CodeModeToolDescriptor,
  mcpToolDescriptor,
  renderMcpCatalogPage
} from '@mico/code-mode'
import {
  canonicalizeJson,
  type McpCallInput,
  type McpSearchResults,
  type McpSearchTool,
  type McpToolAnnotations
} from '@mico/protocol'
import * as z from 'zod'
import type { McpTool } from '../../ports/mcp'
import {
  createHybridBm25Index,
  type PreparedBm25Index,
  searchHybridBm25
} from '../../knowledge/search/hybrid-bm25'
import { isJsonObject } from '../output/structured-json'
import { MAX_MCP_OUTPUT_BYTES } from './presenter'

// Keep the model's tool declarations stable while disclosing large schemas on demand.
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
const EMPTY_EXACT_KEYS: ReadonlySet<string> = new Set()
const RequiredParamsSchema = z.array(z.string().min(1))

const searchHints = {
  abstained: z.boolean().optional(),
  corpusMissing: z.boolean().optional(),
  unmatchedTerms: z.array(z.string()).optional(),
  disambiguationHints: z.array(z.string()).optional()
}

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
    ...searchHints
  }),
  z.object({
    format: z.literal('ts_stub'),
    stubs: z.string(),
    toolCount: z.number().int(),
    nextOffset: z.number().int().optional(),
    ...searchHints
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

type SearchQuery = z.infer<typeof SearchInput>
type SearchHints = Pick<McpSearchResults, keyof typeof searchHints>
type SearchPage = z.infer<typeof SearchMcpToolsOutputSchema>

type IndexedMcpTool = McpTool & {
  readonly stubDescriptor: CodeModeToolDescriptor
  readonly schemaBytes: number
  readonly schemaDigest: string
  readonly computedNamespace: string
  readonly topLevelParams: readonly string[]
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

function toSearchResultEntry(tool: IndexedMcpTool, deferSchemas: boolean): McpSearchTool {
  const { serverId, serverName, name, description, inputSchema } = tool
  const entry: McpSearchTool = {
    serverId,
    serverName,
    name,
    description,
    inputSchema: deferSchemas ? { deferred: true } : inputSchema
  }
  if (deferSchemas) entry.schemaDeferred = true
  entry.schemaBytes = tool.schemaBytes
  if (tool.title !== undefined) entry.title = tool.title
  if (tool.namespace !== undefined) entry.namespace = tool.namespace
  if (SHA256_HEX_RE.test(tool.schemaDigest)) entry.schemaDigest = tool.schemaDigest
  if (tool.annotations !== undefined) entry.annotations = tool.annotations
  if (deferSchemas) {
    const requiredParams = extractRequiredParams(inputSchema)
    if (requiredParams) entry.requiredParams = requiredParams
  }
  return entry
}

function matchesSearchFacets(
  tool: IndexedMcpTool,
  input: SearchQuery,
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

function collectRequestedExactNames(input: SearchQuery) {
  const names: string[] = []
  const keys = new Set<string>()
  for (const name of [input.exactTool, ...(input.exactTools ?? [])]) {
    if (!name) continue
    const key = name.toLowerCase()
    if (keys.has(key)) continue
    keys.add(key)
    names.push(name)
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
  prebuiltIndex?: PreparedBm25Index<IndexedMcpTool>
): string[] {
  if (pool.length === 0 || missedTerms.length === 0) return []
  const index = prebuiltIndex ?? createHybridBm25Index(pool.map(toBm25Document))
  const suggestions = new Map<string, string>()
  const queries = missedTerms.length > 1 ? [...missedTerms, missedTerms.join(' ')] : missedTerms
  for (const query of queries) {
    for (const hit of index.search(query).ranked) {
      const key = hit.item.name.toLowerCase()
      if (!suggestions.has(key)) suggestions.set(key, hit.item.name)
      if (suggestions.size === MCP_DISAMBIGUATION_MAX) return [...suggestions.values()]
    }
  }
  return [...suggestions.values()]
}

function mergeSearchHints(base: SearchHints, patch: SearchHints): SearchHints {
  const merged: SearchHints = {}
  if (patch.abstained ?? base.abstained) {
    merged.abstained = true
    merged.corpusMissing = patch.corpusMissing ?? base.corpusMissing ?? false
  }
  for (const key of ['unmatchedTerms', 'disambiguationHints'] as const) {
    const terms = [...new Set([...(base[key] ?? []), ...(patch[key] ?? [])])]
    if (terms.length > 0) merged[key] = terms
  }
  return merged
}

function matchTools(
  tools: readonly IndexedMcpTool[],
  input: SearchQuery,
  fullBm25Index: PreparedBm25Index<IndexedMcpTool>
) {
  const { query, offset = 0 } = input
  const { names: requestedExactNames, keys: exactKeys } = collectRequestedExactNames(input)
  const hasExactLookup = exactKeys.size > 0
  const filtered = tools.filter((tool) => matchesSearchFacets(tool, input, exactKeys))

  let matches: IndexedMcpTool[]
  let meta: SearchHints = {}

  if (query) {
    const result =
      filtered.length === tools.length
        ? fullBm25Index.search(query)
        : searchHybridBm25(filtered.map(toBm25Document), query)
    matches = result.ranked.map((hit) => hit.item)
    if (result.abstained) {
      meta.abstained = true
      meta.corpusMissing = result.corpusMissing
    }
    if (result.unmatchedTerms.length) meta.unmatchedTerms = [...result.unmatchedTerms]
    if (result.disambiguationHints.length)
      meta.disambiguationHints = [...result.disambiguationHints]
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
      const missPatch: SearchHints = {
        unmatchedTerms: missedExactNames,
        disambiguationHints: fallbackHints
      }
      if (matches.length === 0) {
        missPatch.abstained = true
        missPatch.corpusMissing = suggestions.length === 0
      }
      meta = mergeSearchHints(meta, missPatch)
    }
  }

  if (matches.length === 0) {
    if (!meta.abstained) {
      const terms = [input.serverName, input.namespace].filter((term) => term !== undefined)
      const facetHints = suggestFuzzyToolNames(tools, terms, fullBm25Index)
      if (facetHints.length === 0) {
        facetHints.push(
          tools.length === 0
            ? 'No enabled MCP tools are connected.'
            : `No tools matched the active filters (${tools.length} connected); relax filters to browse available tools.`
        )
      }
      meta = mergeSearchHints(meta, {
        abstained: true,
        corpusMissing: tools.length === 0,
        disambiguationHints: facetHints
      })
    } else if (!meta.disambiguationHints?.length && tools.length > 0 && filtered.length === 0) {
      meta = mergeSearchHints(meta, {
        disambiguationHints: [
          `No tools matched the active filters (${tools.length} connected); relax filters to search all tools.`
        ]
      })
    }
  } else if (offset >= matches.length) {
    meta = mergeSearchHints(meta, {
      abstained: true,
      corpusMissing: false,
      disambiguationHints: [
        `Offset ${offset} is out of range for ${matches.length} matching ${matches.length === 1 ? 'tool' : 'tools'}; retry with offset: 0.`
      ]
    })
  }
  return { matches, meta, hasExactLookup }
}

function catalogPage(
  tools: readonly IndexedMcpTool[],
  input: SearchQuery,
  index: PreparedBm25Index<IndexedMcpTool>,
  largeCatalog: boolean
): SearchPage {
  const { matches, meta, hasExactLookup } = matchTools(tools, input, index)
  const { query, offset = 0, limit, includeSchema } = input
  const multiResultSearch = !hasExactLookup && matches.length > 1
  const continuation = (count: number) =>
    offset + count < matches.length ? { nextOffset: offset + count } : {}

  if (input.format === 'ts_stub') {
    // Stub identifiers were bound over the entire catalog. Only render the requested page.
    const pageSize =
      limit ?? (query && multiResultSearch && largeCatalog ? MCP_SEARCH_PAGE_SIZE : matches.length)
    const selected: CodeModeToolDescriptor[] = []
    const render = () => ({
      format: 'ts_stub' as const,
      stubs: renderMcpCatalogPage(selected),
      toolCount: selected.length,
      ...continuation(selected.length),
      ...meta
    })
    let page = render()
    for (let i = offset; i < matches.length && selected.length < pageSize; i++) {
      selected.push(matches[i].stubDescriptor)
      const candidate = render()
      if (Buffer.byteLength(JSON.stringify(candidate)) > MAX_MCP_OUTPUT_BYTES) {
        if (!page.toolCount)
          throw new Error('This MCP stub is too large to display. Choose a different tool.')
        break
      }
      page = candidate
    }
    return page
  }

  const hasExactBatch = Boolean(input.exactTools?.length)
  const narrowSmallCatalogInline =
    includeSchema === undefined &&
    Boolean(query) &&
    !largeCatalog &&
    matches.length > 0 &&
    matches.length <= MCP_SEARCH_PAGE_SIZE &&
    matches.reduce((sum, tool) => sum + tool.schemaBytes, 0) <= MCP_INLINE_SCHEMA_PAGE_BYTES
  const deferSchemas =
    offset < matches.length &&
    (includeSchema === false ||
      (includeSchema === undefined && multiResultSearch && !narrowSmallCatalogInline))
  const cappedExplicitInclude = includeSchema === true && !hasExactLookup
  const pageSize = cappedExplicitInclude
    ? Math.min(limit ?? MCP_SEARCH_PAGE_SIZE, MCP_SEARCH_PAGE_SIZE)
    : hasExactBatch && !deferSchemas
      ? Math.min(limit ?? MCP_EXACT_TOOLS_MAX, MCP_EXACT_TOOLS_MAX)
      : (limit ?? (query && (multiResultSearch || deferSchemas) ? MCP_SEARCH_PAGE_SIZE : undefined))
  const page: McpSearchTool[] = []
  const hints = deferSchemas
    ? { schemaDeferred: true, schemaHint: MCP_DEFERRED_SCHEMA_HINT, ...meta }
    : meta
  // Reserve space for nextOffset and its digits as each entry is added.
  let bytes = Buffer.byteLength(JSON.stringify({ tools: [], ...hints })) + 32
  for (let i = offset; i < matches.length && page.length < (pageSize ?? matches.length); i++) {
    const item = toSearchResultEntry(matches[i], deferSchemas)
    bytes += Buffer.byteLength(JSON.stringify(item)) + (page.length > 0 ? 1 : 0)
    if (bytes > MAX_MCP_OUTPUT_BYTES) {
      if (!page.length)
        throw new Error('This MCP schema is too large to display. Choose a different tool.')
      break
    }
    page.push(item)
  }
  return { tools: page, ...continuation(page.length), ...hints }
}

function createMcpCatalog(snapshot: readonly McpTool[]) {
  // Pin the exact catalog, precompute schema sizes, and clone schemas before a potentially long approval.
  const descriptors = bindCodeModeDescriptors(snapshot.map(mcpToolDescriptor))
  const tools: IndexedMcpTool[] = snapshot.map((tool, index) => {
    const clonedSchema = structuredClone(tool.inputSchema)
    const pinned = { ...tool, inputSchema: clonedSchema }
    const properties = clonedSchema.properties
    const topLevelParams = isJsonObject(properties) ? Object.keys(properties) : []
    return {
      ...pinned,
      stubDescriptor: { ...descriptors[index], inputSchema: clonedSchema },
      schemaBytes: computeSchemaBytes(pinned),
      schemaDigest: computeMcpToolSchemaDigest(pinned),
      computedNamespace: inferToolNamespace(tool),
      topLevelParams
    }
  })
  const fullBm25Index = createHybridBm25Index(tools.map(toBm25Document))
  const largeCatalog = shouldDeferMcpSchemas(tools)
  // The same server/tool pair must resolve unambiguously for scheduling, approval and dispatch.
  const byTarget = new Map<string, IndexedMcpTool | undefined>()
  for (const tool of tools) {
    const key = `${tool.serverId}:${tool.name}`
    byTarget.set(key, byTarget.has(key) ? undefined : tool)
  }
  function lookup(input: McpCallInput) {
    return byTarget.get(`${input.serverId}:${input.tool}`)
  }
  return {
    lookup,
    resolve(input: McpCallInput) {
      const tool = lookup(input)
      if (!tool) {
        throw new Error(
          'This MCP tool is unavailable or ambiguous. Use SearchMcpTools to find an enabled tool.'
        )
      }
      return tool
    },
    search(input: SearchQuery) {
      return catalogPage(tools, input, fullBm25Index, largeCatalog)
    }
  }
}

export {
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  MCP_EXACT_TOOLS_MAX,
  MCP_INLINE_SCHEMA_PAGE_BYTES,
  SearchInput,
  SearchMcpToolsOutputSchema,
  computeMcpToolSchemaDigest,
  createMcpCatalog,
  shouldDeferMcpSchemas
}
