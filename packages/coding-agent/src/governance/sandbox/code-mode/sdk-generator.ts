import type { JsonObject } from '@mico/ai-providers'
import {
  ManagedSpawnAgentSpecSchema,
  ManagedSendAgentInputSchema,
  ManagedWaitAgentsInputSchema,
  McpCallResultSchema,
  SendAgentInputSchema,
  SpawnAgentSpecSchema,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { CodeModeToolDescriptor } from '../../../ports/code-mode'
import {
  jsonSchemaToTypeScript,
  toToolOutputJsonSchema,
  type McpStubToolDescriptor
} from './schema-to-ts'
import type {
  CodeModeAgentOp,
  CodeModeDiscoverOp,
  CodeModeMcpMethodBinding,
  CodeModeMcpServerBinding,
  CodeModeSdkBindingManifest,
  CodeModeStoreOp,
  CodeModeToolMethodBinding
} from './types'

const MAX_DOC_SUMMARY_CHARS = 200

// The SDK receives the same envelope as CallMcpTool, plus optional structured data.
const CallMcpToolOutputSchema = McpCallResultSchema.extend({ data: z.json().optional() })
const MCP_OUTPUT_SCHEMA = toToolOutputJsonSchema(CallMcpToolOutputSchema)
const MCP_RESULT_DECLARATION = `type McpToolResult = ${jsonSchemaToTypeScript(MCP_OUTPUT_SCHEMA)};`

const RESERVED_TS_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'let',
  'static',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
  'await'
])

const AGENT_OPS: readonly CodeModeAgentOp[] = ['spawn', 'send', 'wait', 'stop', 'list']

function agentInput(schema: z.ZodType): string {
  const input = z.toJSONSchema(schema, { io: 'input' })
  return jsonSchemaToTypeScript(z.record(z.string(), z.json()).parse(input))
}

// The protocol owns task fields. The bridge adds the legacy background alias and
// represents the single-task/batch refinement that JSON Schema cannot express here.
function spawnDeclaration(managed: boolean) {
  const taskSchema = managed ? ManagedSpawnAgentSpecSchema : SpawnAgentSpecSchema
  const permissions = '"sandboxMode" | "approvalMode"'
  const shared = managed ? permissions : permissions + ' | "maxSteps" | "timeoutMs"'
  const modes = managed ? '' : 'background?: boolean; runInBackground?: boolean; '
  return [
    `  type SpawnTask = ${agentInput(taskSchema)};`,
    `  type SpawnBatch = Pick<SpawnTask, ${shared}> & { agents: SpawnTask[]; task?: never };`,
    `  type SpawnInput = ((SpawnTask & { agents?: never }) | SpawnBatch) & { ${modes}detached?: boolean };`,
    '  function spawn(input: SpawnInput): Promise<{ runs: Array<{ runId: string; workerId: string; role: string; state: string; status: string; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string }>; launchErrors?: Array<{ index: number; role: string; title?: string; error: string }> }>;'
  ].join('\n')
}

function agentDeclaration(op: CodeModeAgentOp, managed: boolean): string {
  const declarations = {
    get spawn() {
      return spawnDeclaration(managed)
    },
    get send() {
      return `  function send(input: ${agentInput(managed ? ManagedSendAgentInputSchema : SendAgentInputSchema)}): Promise<{ runId: string; workerId: string; state: string; delivery: string; summary?: string; error?: string }>;`
    },
    get wait() {
      return [
        '  type WaitResult = { runId: string; workerId: string; role: string; state: string; stepsUsed: number; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string };',
        `  function wait(input: ${agentInput(managed ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema)}): Promise<{ completed: WaitResult[]; pending: WaitResult[]; messages?: Array<{ runId: string; message: string; messageId?: string; waitForReply?: boolean }>; interrupted?: boolean; timedOut: boolean }>;`
      ].join('\n')
    },
    get stop() {
      return `  function stop(input: ${agentInput(StopAgentInputSchema)} & { mode?: "wrap_up" | "abort" }): Promise<{ runId: string; workerId: string; state: string; summary?: string }>;`
    },
    list: '  function list(filter?: { state?: string; role?: string }): Promise<Array<{ runId: string; workerId: string; role: string; state: string }>>;'
  } satisfies Record<CodeModeAgentOp, string>
  return declarations[op]
}
const STORE_OPS: readonly CodeModeStoreOp[] = ['get', 'set', 'delete', 'keys']
const DISCOVERY_OPS: readonly CodeModeDiscoverOp[] = ['api', 'searchTools', 'describe']

type GenerateCodeModeSdkOptions = {
  readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
  readonly managedDelegation?: boolean
  readonly includeStore?: boolean
  readonly includeDiscovery?: boolean
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly includePropertyDescriptions?: boolean
}

type GeneratedCodeModeSdk = {
  readonly dts: string
  readonly manifest: CodeModeSdkBindingManifest
}

function sanitizeDocText(raw: string, maxChars: number): string {
  const collapsed = raw.replaceAll('*/', '*\\/').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function sanitizeIdentifier(raw: string, fallback = 'fn'): string {
  let candidate = raw.trim().replace(/[^A-Za-z0-9_$]+/g, '_')
  candidate = candidate.replace(/^_+|_+$/g, '') || fallback
  if (/^[0-9]/.test(candidate)) {
    candidate = `_${candidate}`
  }
  if (RESERVED_TS_KEYWORDS.has(candidate)) {
    candidate = `${candidate}_`
  }
  return candidate
}

function toCamelCaseMethodName(toolName: string): string {
  const parts = toolName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
  if (parts.length === 0) return 'tool'
  const [first, ...rest] = parts
  const combined =
    first.toLowerCase() +
    rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join('')
  return sanitizeIdentifier(combined, 'tool')
}

function toServerSlug(serverName: string): string {
  const lowered = serverName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return sanitizeIdentifier(lowered || 'server', 'server')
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

function uniqueIdentifier(base: string, used: Set<string>): string {
  let name = base
  for (let suffix = 2; used.has(name); suffix++) name = `${base}_${suffix}`
  used.add(name)
  return name
}

/** Resolve collisions across the full catalog before ranking, filtering or paging. */
function bindCodeModeDescriptors(
  descriptors: readonly CodeModeToolDescriptor[]
): CodeModeToolDescriptor[] {
  const usedToolMethods = new Set<string>()
  const usedSlugs = new Set<string>()
  const servers = new Map<string, { slug: string; methods: Set<string> }>()
  return descriptors
    .filter((item) => !item.hidden)
    .map((descriptor) => {
      const { mcp } = descriptor
      if (!mcp) {
        const base = sanitizeIdentifier(
          descriptor.method || toCamelCaseMethodName(descriptor.name),
          'tool'
        )
        return { ...descriptor, method: uniqueIdentifier(base, usedToolMethods) }
      }
      let server = servers.get(mcp.serverId)
      if (!server) {
        const base = sanitizeIdentifier(mcp.serverSlug ?? toServerSlug(mcp.serverName), 'server')
        server = { slug: uniqueIdentifier(base, usedSlugs), methods: new Set() }
        servers.set(mcp.serverId, server)
      }
      const base = sanitizeIdentifier(descriptor.method || mcp.toolName, 'call')
      return {
        ...descriptor,
        method: uniqueIdentifier(base, server.methods),
        mcp: { ...mcp, serverSlug: server.slug },
        outputSchema: descriptor.outputSchema ?? MCP_OUTPUT_SCHEMA
      }
    })
}

function codeModeToolPath(descriptor: CodeModeToolDescriptor): string {
  return descriptor.mcp
    ? `mcp.${descriptor.mcp.serverSlug ?? toServerSlug(descriptor.mcp.serverName)}.${descriptor.method}`
    : `tools.${descriptor.method}`
}

function mcpToolDescriptor(tool: McpStubToolDescriptor): CodeModeToolDescriptor {
  return {
    name: `${tool.serverName}:${tool.name}`,
    namespace: 'mcp',
    method: tool.name,
    description: tool.description || tool.title || tool.name,
    inputSchema: tool.inputSchema,
    readOnly: tool.annotations?.readOnlyHint,
    destructive: tool.annotations?.destructiveHint ?? true,
    idempotent: tool.annotations?.idempotentHint,
    openWorld: tool.annotations?.openWorldHint ?? true,
    mcp: {
      serverId: tool.serverId,
      serverName: tool.serverName,
      toolName: tool.name,
      schemaDigest: tool.schemaDigest
    }
  }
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
      if (outputSchema === MCP_OUTPUT_SCHEMA) return 'McpToolResult'
      if (!outputSchema) return 'unknown'
      outputTs ??= jsonSchemaToTypeScript(outputSchema, options)
      return outputTs
    }
  }
}

function buildBindings(
  descriptors: readonly CodeModeToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
) {
  const tools: CodeModeToolMethodBinding[] = []
  const groups = new Map<string, CodeModeMcpMethodBinding[]>()
  for (const descriptor of bindCodeModeDescriptors(descriptors)) {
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

function renderSingleToolDeclaration(
  descriptor: CodeModeToolDescriptor,
  options?: GenerateCodeModeSdkOptions
): string {
  const { tools, mcpServers } = buildBindings([descriptor], options)
  return descriptor.mcp ? renderMcpServers(mcpServers) : renderTools(tools)
}

/** Both the SDK declarations and the worker manifest use the same bindings. */
function generateCodeModeSdk(
  descriptors: readonly CodeModeToolDescriptor[],
  options: GenerateCodeModeSdkOptions = {}
): GeneratedCodeModeSdk {
  const includeAgents = options.includeAgents ?? false
  const agentOps = includeAgents === true ? AGENT_OPS : includeAgents || []
  const includeStore = options.includeStore !== false
  const includeDiscovery = options.includeDiscovery !== false

  const { tools: toolBindings, mcpServers } = buildBindings(descriptors, options)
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
      declarations ??= renderSdkDeclarations(manifest, options.managedDelegation ?? false)
      return declarations
    }
  }
}

function renderSdkDeclarations(
  manifest: CodeModeSdkBindingManifest,
  managedDelegation: boolean
): string {
  const sections: string[] = [
    'type JsonPrimitive = string | number | boolean | null;',
    'type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };'
  ]

  sections.push(renderTools(manifest.tools), renderMcpServers(manifest.mcpServers))

  if (manifest.agents.length > 0) {
    sections.push(
      [
        'declare namespace agents {',
        ...manifest.agents.map((op) => agentDeclaration(op, managedDelegation)),
        '}'
      ].join('\n')
    )
  }

  if (manifest.store.length > 0) {
    sections.push(
      [
        'declare namespace store {',
        '  function get(key: string): Promise<JsonValue | null>;',
        '  function set(key: string, value: JsonValue): Promise<void>;',
        '  function delete(key: string): Promise<boolean>;',
        '  function keys(prefix?: string): Promise<string[]>;',
        '}'
      ].join('\n')
    )
  }

  if (manifest.discovery.length > 0) {
    sections.push(
      [
        'declare function api(): Promise<string>;',
        'type ToolSearchOptions = { namespace?: string; serverName?: string; readOnly?: boolean; limit?: number };',
        'type ToolSearchHit = { name: string; namespace: string; method: string; path: string; description: string; readOnly?: boolean; openWorld?: boolean; serverName?: string; requiredParams?: string[] };',
        'declare function searchTools(query?: string, options?: ToolSearchOptions & { page?: false }): Promise<ToolSearchHit[]>;',
        'declare function searchTools(query: string | undefined, options: ToolSearchOptions & { page: true; offset?: number }): Promise<{ results: ToolSearchHit[]; total: number; nextOffset?: number }>;',
        'declare function describe(nameOrRef: string): Promise<{ name: string; namespace: string; method: string; path: string; description: string; dts: string; inputSchema: Record<string, JsonValue>; outputSchema?: Record<string, JsonValue> } | null>;'
      ].join('\n')
    )
  }

  return `${sections.join('\n\n')}\n`
}

/**
 * Renders compact `declare namespace mcp { ... }` `.d.ts` stubs for on-demand
 * `SearchMcpTools({ format: "ts_stub" })` discovery using the shared SDK generator rules.
 */
function renderMcpStubDeclarations(
  tools: readonly McpStubToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
): string {
  return renderMcpCatalogPage(tools.map(mcpToolDescriptor), options)
}

function renderMcpCatalogPage(
  descriptors: readonly CodeModeToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
): string {
  return `${renderMcpServers(buildBindings(descriptors, options).mcpServers)}\n`
}

export {
  bindCodeModeDescriptors,
  CallMcpToolOutputSchema,
  codeModeToolPath,
  generateCodeModeSdk,
  mcpToolDescriptor,
  renderMcpCatalogPage,
  renderMcpStubDeclarations,
  renderSingleToolDeclaration,
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toServerSlug,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk
}
