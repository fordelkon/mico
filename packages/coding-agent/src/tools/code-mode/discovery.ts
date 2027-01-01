import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  type CodeModeToolDescriptor,
  type CodeModeUnifiedRpcRequest,
  codeModeToolPath,
  normalizeLooseIdentifier,
  type PreparedCodeModeCatalog,
  renderFilteredSdkDeclarations,
  renderSingleToolDeclaration
} from '@mico/code-mode'
import type { CodeModeNamespace } from '@mico/protocol'
import * as z from 'zod'
import type { NestedToolCallRunner } from '../execution/nested-runner'
import { isJsonObject } from '../output/structured-json'

const NonEmptyStringSchema = z.string().min(1)
const OptionalBooleanSchema = z.boolean().optional()
const OptionalPositiveIntSchema = z.number().int().positive().optional()
const SearchPageSchema = z.object({
  offset: z.number().int().nonnegative().optional(),
  limit: OptionalPositiveIntSchema
})
const DEFAULT_SEARCH_PAGE_SIZE = 5
const MAX_SEARCH_PAGE_SIZE = 50
const NamespaceSchema = z
  .enum(['tools', 'ws', 'obs', 'mem', 'skills', 'mcp', 'agents', 'tasks', 'store'])
  .optional()

const StringArraySchema = z.array(NonEmptyStringSchema)

function toolIdentity(item: CodeModeToolDescriptor, catalog: PreparedCodeModeCatalog): JsonObject {
  return {
    name: item.name,
    namespace: item.namespace,
    method: item.method,
    path: codeModeToolPath(item),
    signature: catalog.getCompactSignature(item),
    description: item.description
  }
}

function summarizeTool(
  item: CodeModeToolDescriptor,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  const entry = toolIdentity(item, preparedCatalog)
  if (item.readOnly !== undefined) entry.readOnly = item.readOnly
  if (item.openWorld !== undefined) entry.openWorld = item.openWorld
  if (item.mcp?.serverName !== undefined) entry.serverName = item.mcp.serverName
  const required = StringArraySchema.safeParse(item.inputSchema.required)
  if (required.success && required.data.length) entry.requiredParams = required.data
  return entry
}

function searchCatalog(
  runner: NestedToolCallRunner,
  catalog: PreparedCodeModeCatalog,
  args: JsonObject,
  paged = false
) {
  // Paged requests need every match to compute totals before slicing.
  return runner.searchTools(
    NonEmptyStringSchema.safeParse(args.query).data,
    {
      namespace: NamespaceSchema.safeParse(args.namespace).data,
      serverName: NonEmptyStringSchema.safeParse(args.serverName).data,
      readOnly: OptionalBooleanSchema.safeParse(args.readOnly).data,
      limit: paged ? undefined : OptionalPositiveIntSchema.safeParse(args.limit).data
    },
    catalog.discoveryCatalog
  )
}

async function searchSdkTools(
  runner: NestedToolCallRunner,
  preparedCatalog: PreparedCodeModeCatalog,
  args: JsonObject
): Promise<JsonValue> {
  const page = args.page === true ? SearchPageSchema.safeParse(args) : undefined
  if (page && !page.success) {
    throw new Error(
      'searchTools page requires a nonnegative integer offset and positive integer limit.'
    )
  }
  const matches = await searchCatalog(runner, preparedCatalog, args, page !== undefined)
  if (!page) return matches.map((item) => summarizeTool(item, preparedCatalog))
  const offset = page.data.offset ?? 0
  const size = Math.min(page.data.limit ?? DEFAULT_SEARCH_PAGE_SIZE, MAX_SEARCH_PAGE_SIZE)
  const results = matches
    .slice(offset, offset + size)
    .map((item) => summarizeTool(item, preparedCatalog))
  const response: JsonObject = { results, total: matches.length }
  if (offset + results.length < matches.length) response.nextOffset = offset + results.length
  return response
}

type NamespaceMatch = {
  readonly path: string
  readonly namespace: CodeModeNamespace
  readonly members: readonly CodeModeToolDescriptor[]
}

function matchNamespaceLookup(
  rawRef: string,
  catalog: readonly CodeModeToolDescriptor[]
): NamespaceMatch | undefined {
  const trimmed = rawRef.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'tools' || lower === 'store' || lower === 'agents' || lower === 'mcp') {
    const members = catalog.filter((item) =>
      lower === 'tools'
        ? item.mcp === undefined && item.namespace !== 'store' && item.namespace !== 'agents'
        : lower === 'mcp'
          ? item.mcp !== undefined
          : item.namespace === lower
    )
    if (members.length === 0) return undefined
    return { path: lower, namespace: lower, members }
  }
  const mcpPrefix = /^mcp[.:]([^.:]+)$/i.exec(trimmed)
  if (mcpPrefix) {
    const targetSlug = normalizeLooseIdentifier(mcpPrefix[1])
    const members = catalog.filter(
      (item) =>
        item.mcp !== undefined &&
        (normalizeLooseIdentifier(item.mcp.serverSlug ?? item.mcp.serverName) === targetSlug ||
          normalizeLooseIdentifier(item.mcp.serverName) === targetSlug)
    )
    if (members.length === 0) return undefined
    const canonicalSlug = members[0].mcp?.serverSlug ?? mcpPrefix[1]
    return { path: `mcp.${canonicalSlug}`, namespace: 'mcp', members }
  }
  return undefined
}

function formatDescribeToolEntry(
  found: CodeModeToolDescriptor,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  const described: JsonObject = {
    ...toolIdentity(found, preparedCatalog),
    dts: renderSingleToolDeclaration(found, preparedCatalog.agentOptions),
    inputSchema: found.inputSchema
  }
  if (found.outputSchema !== undefined) described.outputSchema = found.outputSchema
  return described
}

function formatDescribeNamespaceEntry(
  match: NamespaceMatch,
  preparedCatalog: PreparedCodeModeCatalog
): JsonObject {
  return {
    name: match.path,
    namespace: match.namespace,
    method: match.path,
    path: match.path,
    kind: 'namespace',
    description: `Namespace ${match.path} (${match.members.length} callable method(s)).`,
    dts: renderFilteredSdkDeclarations(match.members, preparedCatalog.agentOptions),
    methods: match.members.map((member) => ({
      name: member.name,
      method: member.method,
      path: codeModeToolPath(member),
      signature: preparedCatalog.getCompactSignature(member),
      description: member.description
    }))
  }
}

async function describeSingleRef(
  ref: string,
  runner: NestedToolCallRunner,
  preparedCatalog: PreparedCodeModeCatalog
): Promise<JsonObject | null> {
  const catalog = preparedCatalog.discoveryCatalog
  const trimmed = ref.trim()
  if (!trimmed) return null
  const nsMatch = matchNamespaceLookup(trimmed, catalog)
  if (nsMatch !== undefined) {
    return formatDescribeNamespaceEntry(nsMatch, preparedCatalog)
  }
  const found = await runner.describeTool(trimmed, catalog)
  if (found === undefined) return null
  return formatDescribeToolEntry(found, preparedCatalog)
}

async function resolveApiTargets(
  rawTargets: readonly JsonValue[],
  runner: NestedToolCallRunner,
  preparedCatalog: PreparedCodeModeCatalog
): Promise<string> {
  const catalog = preparedCatalog.discoveryCatalog
  const selected = new Map<string, CodeModeToolDescriptor>()
  const addDescriptor = (descriptor: CodeModeToolDescriptor): void => {
    const path = codeModeToolPath(descriptor)
    if (!selected.has(path)) selected.set(path, descriptor)
  }

  for (const target of rawTargets.flat()) {
    const ref = NonEmptyStringSchema.safeParse(target)
    if (ref.success) {
      const trimmed = ref.data.trim()
      if (!trimmed) continue
      const nsMatch = matchNamespaceLookup(trimmed, catalog)
      if (nsMatch !== undefined) {
        for (const member of nsMatch.members) addDescriptor(member)
        continue
      }
      const exactOrLoose = await runner.describeTool(trimmed, catalog)
      if (exactOrLoose !== undefined) {
        addDescriptor(exactOrLoose)
        continue
      }
      const searched = await runner.searchTools(trimmed, { limit: 5 }, catalog)
      for (const hit of searched) addDescriptor(hit)
      continue
    }
    if (isJsonObject(target)) {
      const searched = await searchCatalog(runner, preparedCatalog, target)
      for (const hit of searched) addDescriptor(hit)
    }
  }

  if (selected.size === 0) {
    return '// No matching SDK declarations found. Call searchTools() or api() for the full SDK.'
  }
  return renderFilteredSdkDeclarations([...selected.values()], preparedCatalog.agentOptions)
}

export async function discoverSdk(
  request: Extract<CodeModeUnifiedRpcRequest, { kind: 'discover' }>,
  runner: NestedToolCallRunner,
  catalog: PreparedCodeModeCatalog
): Promise<JsonValue> {
  const { op, args } = request
  if (op === 'api') {
    return Array.isArray(args.targets) && args.targets.length
      ? resolveApiTargets(args.targets, runner, catalog)
      : catalog.sdk.dts
  }
  if (op === 'searchTools') return searchSdkTools(runner, catalog, args)

  const names = StringArraySchema.safeParse(args.names)
  if (names.success) {
    const entries: Array<JsonObject | null> = []
    for (const ref of names.data) entries.push(await describeSingleRef(ref, runner, catalog))
    return entries
  }
  const name = NonEmptyStringSchema.safeParse(args.name)
  if (!name.success) {
    throw new Error('describe(nameOrRefs) requires a non-empty tool name, namespace, or string[].')
  }
  return describeSingleRef(name.data, runner, catalog)
}
