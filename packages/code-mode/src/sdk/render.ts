import type { JsonObject } from '@mico/ai-providers'
import type { CodeModeLoadout } from '@mico/protocol'

import { isJsonString, isPlainJsonObject } from '../contracts/limits'
import type {
  CodeModeMcpMethodBinding,
  CodeModeMcpServerBinding,
  CodeModeSdkBindingManifest,
  CodeModeToolMethodBinding
} from '../contracts/manifest'
import {
  type CodeModeAgentOp,
  type CodeModeStoreOp,
  DISCOVERY_OPS,
  STORE_OPS
} from '../contracts/rpc'
import type { CodeModeToolDescriptor } from '../ports/descriptor'
import { jsonSchemaToTypeScript, sanitizeDocText } from '../schema/schema-to-ts'
import {
  type AgentSdkOptions,
  agentDeclaration,
  assignmentField,
  CALL_MCP_TOOL_OUTPUT_SCHEMA,
  isAgentOp,
  isStoreOp,
  MCP_RESULT_DECLARATION,
  resolveAgentOps,
  STORE_COMPACT_SIGNATURES,
  STORE_DECLARATIONS
} from './builtins'
import { bindCodeModeDescriptors, codeModeToolPath } from './descriptors'
import { toServerSlug } from './identifiers'

const MAX_DOC_SUMMARY_CHARS = 200

const CORE_PROMPT_TOOL_ORDER = [
  'Read',
  'Glob',
  'Grep',
  'Edit',
  'Write',
  'Bash',
  'PlanEdits',
  'ApplyEditPlan'
] as const

const COMPACT_MCP_OUTPUT_TYPE = '{ text: string; data?: JsonValue; isTruncated?: boolean }'

type GenerateCodeModeSdkOptions = AgentSdkOptions & {
  readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
  readonly includeStore?: boolean
  readonly includeDiscovery?: boolean
  readonly maxDepth?: number
  readonly maxNodes?: number
}

type GeneratedCodeModeSdk = {
  readonly dts: string
  readonly manifest: CodeModeSdkBindingManifest
}

type RenderCompactSignatureOptions = AgentSdkOptions & {
  readonly maxInputChars?: number
  readonly maxOutputChars?: number
}

type CodeModePromptSummary = {
  /** Compact 1-line TS signatures for core tools + store/agents (used in `code-only`). */
  readonly coreSignatures: string
  /** Compact `mcp.<slug>` namespace inventory (empty when no MCP servers are registered). */
  readonly mcpNamespaces: string
  /** Concise return-value summary for `hybrid` and `code-only` modes. */
  readonly returnValueSummary: string
  /** Combined prompt-ready summary block tailored to the active `loadout`. */
  readonly promptBlock: string
}

type RenderCodeModePromptSummaryOptions = {
  readonly loadout?: CodeModeLoadout
  readonly includeStore?: boolean
  readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
}

function hasRequiredInputProperties(schema: JsonObject): boolean {
  return Array.isArray(schema.required) && schema.required.length > 0
}

function formatAnnotationTags(annotations?: {
  readonly readOnly?: boolean
  readonly idempotent?: boolean
  readonly destructive?: boolean
  readonly openWorld?: boolean
}): string {
  const tags: string[] = []
  if (annotations?.readOnly === true) tags.push('@readOnly')
  if (annotations?.idempotent === true) tags.push('@idempotent')
  if (annotations?.openWorld === true) tags.push('@openWorld')
  if (annotations?.destructive === true) tags.push('@destructive')
  return tags.join(' ')
}

function renderToolBindingDoc(
  indent: string,
  description: string,
  extraTags: readonly string[]
): string[] {
  const summary = sanitizeDocText(description, MAX_DOC_SUMMARY_CHARS)
  const lines = [`${indent}/**`, `${indent} * ${summary}`]
  for (const tag of extraTags) {
    if (tag.length > 0) {
      lines.push(`${indent} * ${tag}`)
    }
  }
  lines.push(`${indent} */`)
  return lines
}

/** Public manifests retain their enumerable type strings without walking unused schemas. */
function withDeclarationTypes<const T extends object>(
  binding: T,
  { inputSchema, outputSchema }: CodeModeToolDescriptor,
  options?: GenerateCodeModeSdkOptions
) {
  let inputTs: string | undefined
  let outputTs: string | undefined
  return {
    ...binding,
    get inputTs() {
      inputTs ??= jsonSchemaToTypeScript(inputSchema, options)
      return inputTs
    },
    get outputTs() {
      if (outputSchema === CALL_MCP_TOOL_OUTPUT_SCHEMA) return 'McpToolResult'
      if (!outputSchema) return 'unknown'
      outputTs ??= jsonSchemaToTypeScript(outputSchema, options)
      return outputTs
    }
  }
}

function buildBindings(
  descriptors: readonly CodeModeToolDescriptor[],
  options?: GenerateCodeModeSdkOptions,
  alreadyBound = false
) {
  const tools: CodeModeToolMethodBinding[] = []
  const groups = new Map<string, CodeModeMcpMethodBinding[]>()
  const bound = alreadyBound ? descriptors : bindCodeModeDescriptors(descriptors)
  for (const descriptor of bound) {
    if (descriptor.namespace === 'store' || descriptor.namespace === 'agents') {
      continue
    }
    const { mcp, method } = descriptor
    const binding = {
      method,
      description: descriptor.description || descriptor.name,
      requiredArgs: hasRequiredInputProperties(descriptor.inputSchema),
      readOnly: descriptor.readOnly,
      openWorld: descriptor.openWorld
    }
    if (!mcp) {
      tools.push(
        withDeclarationTypes(
          { ...binding, namespace: 'tools', toolName: descriptor.name },
          descriptor,
          options
        )
      )
      continue
    }
    const methods = groups.get(mcp.serverId) ?? []
    methods.push(
      withDeclarationTypes(
        {
          ...binding,
          namespace: 'mcp',
          serverSlug: mcp.serverSlug ?? toServerSlug(mcp.serverName),
          serverId: mcp.serverId,
          serverName: mcp.serverName,
          toolName: mcp.toolName,
          callToolName: 'CallMcpTool',
          destructive: descriptor.destructive,
          idempotent: descriptor.idempotent
        },
        descriptor,
        options
      )
    )
    groups.set(mcp.serverId, methods)
  }
  const mcpServers: CodeModeMcpServerBinding[] = [...groups.values()].map((methods) => ({
    serverSlug: methods[0].serverSlug,
    serverId: methods[0].serverId,
    serverName: methods[0].serverName,
    methods
  }))
  return { tools, mcpServers }
}

function renderMethod(binding: CodeModeToolMethodBinding | CodeModeMcpMethodBinding): string {
  const indent = binding.namespace === 'mcp' ? '    ' : '  '
  const tags: string[] = []
  if (binding.namespace === 'mcp') {
    tags.push(`@server ${sanitizeDocText(binding.serverName, 64)} (${binding.serverId})`)
    if (binding.method !== binding.toolName)
      tags.push(`@tool ${sanitizeDocText(binding.toolName, 128)}`)
  }
  tags.push(formatAnnotationTags(binding))
  const optionalMark = binding.requiredArgs ? '' : '?'
  return [
    ...renderToolBindingDoc(indent, binding.description, tags),
    `${indent}function ${binding.method}(args${optionalMark}: ${binding.inputTs}): Promise<${binding.outputTs}>;`
  ].join('\n')
}

function renderTools(tools: readonly CodeModeToolMethodBinding[]): string {
  if (tools.length === 0) return 'declare namespace tools {}'
  return `declare namespace tools {\n${tools.map(renderMethod).join('\n\n')}\n}`
}

function renderMcpServers(servers: readonly CodeModeMcpServerBinding[]): string {
  if (servers.length === 0) return 'declare namespace mcp {}'
  const blocks = servers.map(
    (server) =>
      `  namespace ${server.serverSlug} {\n${server.methods.map(renderMethod).join('\n\n')}\n  }`
  )
  const usesEnvelope = servers.some((server) =>
    server.methods.some((method) => method.outputTs === 'McpToolResult')
  )
  const alias = usesEnvelope ? `${MCP_RESULT_DECLARATION}\n` : ''
  return `${alias}declare namespace mcp {\n${blocks.join('\n\n')}\n}`
}

function formatCompactSchemaType(schema: JsonObject, maxChars: number): string {
  const full = jsonSchemaToTypeScript(schema, { maxDepth: 4, maxNodes: 64 })
  if (full.length <= maxChars) return full
  if (isPlainJsonObject(schema.properties)) {
    const requiredSet = new Set<string>()
    if (Array.isArray(schema.required)) {
      for (const entry of schema.required) {
        if (isJsonString(entry)) requiredSet.add(entry)
      }
    }
    const entries = Object.entries(schema.properties)
    const ordered = [
      ...entries.filter(([key]) => requiredSet.has(key)),
      ...entries.filter(([key]) => !requiredSet.has(key))
    ]
    const parts: string[] = []
    let used = 4
    let included = 0
    for (const [key, propSchema] of ordered) {
      const opt = requiredSet.has(key) ? '' : '?'
      let propType = isPlainJsonObject(propSchema)
        ? jsonSchemaToTypeScript(propSchema, { maxDepth: 2, maxNodes: 20 })
        : 'unknown'
      if (propType.length > 80) {
        if (isPlainJsonObject(propSchema) && propSchema.type === 'array') propType = 'Array<...>'
        else if (isPlainJsonObject(propSchema) && propSchema.type === 'object') propType = '{ ... }'
        else propType = `${propType.slice(0, 77)}...`
      }
      const member = `${key}${opt}: ${propType}`
      const cost = member.length + (parts.length > 0 ? 2 : 0)
      if (!requiredSet.has(key) && parts.length > 0 && used + cost + 16 > maxChars) {
        break
      }
      parts.push(member)
      used += cost
      included += 1
    }
    const omitted = ordered.length - included
    if (omitted > 0) parts.push(`/* +${omitted} more */`)
    return `{ ${parts.join('; ')} }`
  }
  if (schema.type === 'array') return 'Array<...>'
  return `${full.slice(0, Math.max(12, maxChars - 1))}…`
}

function renderCompactAgentSignature(op: CodeModeAgentOp, options: AgentSdkOptions): string {
  if (op === 'spawn') {
    const modes = options.foregroundOnly ? '' : '; background?: boolean; detached?: boolean'
    const tasks =
      options.coordination !== false && !options.foregroundOnly
        ? 'Array<{ role?: string; task: string; key?: string; shareFrom?: string[] }>'
        : 'SpawnTask[]'
    return `agents.spawn(input: { role?: string; task?: string; agents?: ${tasks}${modes} }): Promise<{ runs: Array<{ runId: string; ${assignmentField(options)}role: string; state: string; summary?: string }>; launchErrors?: Array<{ index: number; error: string }> }>`
  }
  return `agents.${agentDeclaration(op, options).signature}`
}

/** Renders a concise 1-line TypeScript call signature (`path(args): Promise<Return>`). */
function renderCompactToolSignature(
  descriptor: CodeModeToolDescriptor,
  options: RenderCompactSignatureOptions = {}
): string {
  if (descriptor.namespace === 'store' && isStoreOp(descriptor.method)) {
    return STORE_COMPACT_SIGNATURES[descriptor.method]
  }
  if (descriptor.namespace === 'agents' && isAgentOp(descriptor.method)) {
    return renderCompactAgentSignature(descriptor.method, options)
  }
  const path = codeModeToolPath(descriptor)
  const optionalMark = hasRequiredInputProperties(descriptor.inputSchema) ? '' : '?'
  const inputTs = formatCompactSchemaType(descriptor.inputSchema, options.maxInputChars ?? 280)
  const outputTs =
    descriptor.mcp !== undefined &&
    (descriptor.outputSchema === undefined ||
      descriptor.outputSchema === CALL_MCP_TOOL_OUTPUT_SCHEMA)
      ? COMPACT_MCP_OUTPUT_TYPE
      : descriptor.outputSchema !== undefined
        ? formatCompactSchemaType(descriptor.outputSchema, options.maxOutputChars ?? 160)
        : 'unknown'
  return `${path}(args${optionalMark}: ${inputTs}): Promise<${outputTs}>`
}

function renderStoreNamespace(ops: readonly CodeModeStoreOp[]): string {
  return ['declare namespace store {', ...ops.map((op) => STORE_DECLARATIONS[op]), '}'].join('\n')
}

function renderAgentNamespace(
  ops: readonly CodeModeAgentOp[],
  options: AgentSdkOptions = {}
): string {
  return [
    'declare namespace agents {',
    ...ops.flatMap((op) => {
      const { types = [], signature } = agentDeclaration(op, options)
      return [...types, `  function ${signature};`]
    }),
    '}'
  ].join('\n')
}

function renderSingleToolDeclaration(
  descriptor: CodeModeToolDescriptor,
  options?: GenerateCodeModeSdkOptions
): string {
  if (descriptor.namespace === 'store' && isStoreOp(descriptor.method)) {
    const doc = renderToolBindingDoc('  ', descriptor.description, [
      formatAnnotationTags(descriptor)
    ])
    return `declare namespace store {\n${doc.join('\n')}\n${STORE_DECLARATIONS[descriptor.method]}\n}`
  }
  if (descriptor.namespace === 'agents' && isAgentOp(descriptor.method)) {
    return renderAgentNamespace([descriptor.method], options)
  }
  const { tools, mcpServers } = buildBindings([descriptor], options)
  return descriptor.mcp ? renderMcpServers(mcpServers) : renderTools(tools)
}

/** Renders only the non-empty namespace declarations matching a selected descriptor subset. */
function renderFilteredSdkDeclarations(
  descriptors: readonly CodeModeToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
): string {
  const sections: string[] = []
  const regularDescriptors = descriptors.filter(
    (item) => item.namespace !== 'store' && item.namespace !== 'agents'
  )
  const { tools, mcpServers } = buildBindings(regularDescriptors, options)
  if (tools.length > 0) sections.push(renderTools(tools))
  if (mcpServers.length > 0) sections.push(renderMcpServers(mcpServers))

  const agentOps: CodeModeAgentOp[] = []
  const storeOps: CodeModeStoreOp[] = []
  for (const descriptor of descriptors) {
    if (descriptor.namespace === 'agents' && isAgentOp(descriptor.method)) {
      if (!agentOps.includes(descriptor.method)) agentOps.push(descriptor.method)
    } else if (descriptor.namespace === 'store' && isStoreOp(descriptor.method)) {
      if (!storeOps.includes(descriptor.method)) storeOps.push(descriptor.method)
    }
  }
  if (agentOps.length > 0) sections.push(renderAgentNamespace(agentOps, options))
  if (storeOps.length > 0) sections.push(renderStoreNamespace(storeOps))

  return sections.join('\n\n')
}

function renderBoundCodeModePromptSummary(
  boundDescriptors: readonly CodeModeToolDescriptor[],
  options: RenderCodeModePromptSummaryOptions = {}
): CodeModePromptSummary {
  const byName = new Map(
    boundDescriptors.map((descriptor) => [descriptor.name, descriptor] as const)
  )
  const coreLines: string[] = []
  for (const coreName of CORE_PROMPT_TOOL_ORDER) {
    const desc = byName.get(coreName)
    if (!desc) continue
    coreLines.push(
      `- ${renderCompactToolSignature(desc, { maxInputChars: 180, maxOutputChars: 120 })}`
    )
  }
  if (options.includeStore !== false) {
    coreLines.push(
      '- store: get(key): Promise<JsonValue | null>; set(key, value): Promise<void>; delete(key): Promise<boolean>; keys(prefix?): Promise<string[]>'
    )
  }
  const agentOps = resolveAgentOps(options.includeAgents)
  if (agentOps.length > 0) {
    coreLines.push(`- agents: ${agentOps.join(', ')} (call api("agents") for full input schemas)`)
  }
  const coreSignatures = coreLines.join('\n')

  const { mcpServers } = buildBindings(boundDescriptors, undefined, true)
  let mcpNamespaces = ''
  if (mcpServers.length > 0) {
    const serverEntries = mcpServers.map((server) => {
      const count = server.methods.length
      if (count <= 4) {
        const names = server.methods.map((method) => method.method).join(', ')
        return `mcp.${server.serverSlug} (${count}: ${names})`
      }
      const preview = server.methods
        .slice(0, 3)
        .map((method) => method.method)
        .join(', ')
      return `mcp.${server.serverSlug} (${count} tools, e.g. ${preview}, ...)`
    })
    mcpNamespaces = `MCP namespaces: ${serverEntries.join('; ')}.`
  }

  const returnParts = [
    'tools.* return structured objects (e.g. tools.read -> { path, content, linesReturned, hasMore }; tools.bash -> { exitCode, stdout, stderr }; tools.planEdits -> { planHash, files })'
  ]
  if (mcpServers.length > 0) {
    returnParts.push('mcp.<server>.* return { text, data?, isTruncated? }')
  }
  const returnValueSummary = `Return values: ${returnParts.join('; ')}. Call api("store" | "mcp.<server>" | "<tool>") or describe([...]) for exact schemas.`

  const blockParts: string[] = []
  if (options.loadout === 'code-only' && coreSignatures) {
    blockParts.push(`Core SDK signatures:\n${coreSignatures}`)
  }
  if (mcpNamespaces) blockParts.push(mcpNamespaces)
  blockParts.push(returnValueSummary)

  return {
    coreSignatures,
    mcpNamespaces,
    returnValueSummary,
    promptBlock: blockParts.join('\n')
  }
}

/**
 * Renders compact prompt-ready Code Mode metadata for Ring 1 system prompt assembly:
 * - `code-only`: core tool 1-line signatures + `mcp.<slug>` namespace list + return-shape summary.
 * - `hybrid`: `mcp.<slug>` namespace list + return-shape summary (core schemas already sit at Token 0).
 */
function renderCodeModePromptSummary(
  descriptors: readonly CodeModeToolDescriptor[],
  options: RenderCodeModePromptSummaryOptions = {}
): CodeModePromptSummary {
  return renderBoundCodeModePromptSummary(bindCodeModeDescriptors(descriptors), options)
}

function renderSdkDeclarations(
  manifest: CodeModeSdkBindingManifest,
  options: AgentSdkOptions
): string {
  const sections: string[] = [
    'type JsonPrimitive = string | number | boolean | null;',
    'type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };'
  ]

  sections.push(renderTools(manifest.tools), renderMcpServers(manifest.mcpServers))

  if (manifest.agents.length > 0) {
    sections.push(renderAgentNamespace(manifest.agents, options))
  }

  if (manifest.store.length > 0) {
    sections.push(renderStoreNamespace(manifest.store))
  }

  if (manifest.discovery.length > 0) {
    sections.push(
      [
        'type ToolSearchOptions = { namespace?: string; serverName?: string; readOnly?: boolean; limit?: number };',
        'type ApiTarget = string | (ToolSearchOptions & { query?: string });',
        'type ToolSearchHit = { name: string; namespace: string; method: string; path: string; signature: string; description: string; readOnly?: boolean; openWorld?: boolean; serverName?: string; requiredParams?: string[] };',
        'type ToolDescribeEntry = { name: string; namespace: string; method: string; path: string; signature?: string; description: string; dts: string; inputSchema?: Record<string, JsonValue>; outputSchema?: Record<string, JsonValue>; kind?: "namespace"; methods?: Array<{ name: string; method: string; path: string; signature: string; description: string }> };',
        'declare function api(): Promise<string>;',
        'declare function api(...targets: Array<ApiTarget | ApiTarget[]>): Promise<string>;',
        'declare function searchTools(query?: string, options?: ToolSearchOptions & { page?: false }): Promise<ToolSearchHit[]>;',
        'declare function searchTools(query: string | undefined, options: ToolSearchOptions & { page: true; offset?: number }): Promise<{ results: ToolSearchHit[]; total: number; nextOffset?: number }>;',
        'declare function searchTools(options: ToolSearchOptions & { query?: string; page?: false }): Promise<ToolSearchHit[]>;',
        'declare function searchTools(options: ToolSearchOptions & { query?: string; page: true; offset?: number }): Promise<{ results: ToolSearchHit[]; total: number; nextOffset?: number }>;',
        'declare function describe(nameOrRef: string): Promise<ToolDescribeEntry | null>;',
        'declare function describe(nameOrRefs: string[]): Promise<Array<ToolDescribeEntry | null>>;'
      ].join('\n')
    )
  }

  return `${sections.join('\n\n')}\n`
}

/** Generates SDK declarations and manifest from already-bound descriptors without re-binding. */
function generateBoundCodeModeSdk(
  boundDescriptors: readonly CodeModeToolDescriptor[],
  options: GenerateCodeModeSdkOptions = {}
): GeneratedCodeModeSdk {
  const agentOps = resolveAgentOps(options.includeAgents)
  const includeStore = options.includeStore !== false
  const includeDiscovery = options.includeDiscovery !== false

  const { tools: toolBindings, mcpServers } = buildBindings(boundDescriptors, options, true)
  const manifest: CodeModeSdkBindingManifest = {
    version: 1,
    tools: toolBindings,
    mcpServers,
    agents: [...agentOps],
    store: includeStore ? [...STORE_OPS] : [],
    discovery: includeDiscovery ? [...DISCOVERY_OPS] : []
  }

  // Most programs never call api(). Keep its rendered catalog local to this invocation.
  let declarations: string | undefined
  return {
    manifest,
    get dts() {
      declarations ??= renderSdkDeclarations(manifest, options)
      return declarations
    }
  }
}

/** Both the SDK declarations and the worker manifest use the same bindings. */
function generateCodeModeSdk(
  descriptors: readonly CodeModeToolDescriptor[],
  options: GenerateCodeModeSdkOptions = {}
): GeneratedCodeModeSdk {
  return generateBoundCodeModeSdk(bindCodeModeDescriptors(descriptors), options)
}

function renderMcpCatalogPage(
  descriptors: readonly CodeModeToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
): string {
  return `${renderMcpServers(buildBindings(descriptors, options).mcpServers)}\n`
}

export {
  buildBindings,
  type CodeModePromptSummary,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk,
  generateBoundCodeModeSdk,
  generateCodeModeSdk,
  type RenderCodeModePromptSummaryOptions,
  type RenderCompactSignatureOptions,
  renderBoundCodeModePromptSummary,
  renderCodeModePromptSummary,
  renderCompactToolSignature,
  renderFilteredSdkDeclarations,
  renderMcpCatalogPage,
  renderSingleToolDeclaration,
  withDeclarationTypes
}
