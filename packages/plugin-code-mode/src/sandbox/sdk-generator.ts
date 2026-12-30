import { createHash } from 'node:crypto'
import {
  jsonSchemaToTypeScript,
  type McpStubToolDescriptor,
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toToolOutputJsonSchema
} from '@mico/coding-agent/primitives'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  type CodeModeLoadout,
  canonicalizeJson,
  type McpToolAnnotations,
  SUBAGENT_MESSAGE_KINDS
} from '@mico/protocol'
import {
  CallMcpToolOutputSchema,
  getSendAgentDeclarationSchema,
  getSpawnAgentSpecDeclarationSchema,
  ManagedWaitAgentsInputSchema,
  type SpawnAgentDeclarationOptions,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { CodeModeToolDescriptor } from '../ports/dispatch'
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
const MCP_OUTPUT_SCHEMA = toToolOutputJsonSchema(CallMcpToolOutputSchema)
const MCP_RESULT_DECLARATION = `type McpToolResult = ${jsonSchemaToTypeScript(MCP_OUTPUT_SCHEMA)};`

const AGENT_OPS: readonly CodeModeAgentOp[] = ['spawn', 'send', 'wait', 'stop', 'list']

type AgentSdkOptions = Pick<
  SpawnAgentDeclarationOptions,
  'managedDelegation' | 'foregroundOnly' | 'coordination'
>

function agentOptionsKey(options: AgentSdkOptions): string {
  return [
    options.managedDelegation === true,
    options.foregroundOnly === true,
    options.coordination !== false
  ].join(':')
}

type AgentDeclaration = { types?: string[]; signature: string }

const agentInputTsCache = new WeakMap<z.ZodType, string>()
const agentInputSchemaCache = new WeakMap<z.ZodType, JsonObject>()
const agentDeclarationCache = new Map<string, AgentDeclaration>()
const agentDescriptorCache = new Map<string, CodeModeToolDescriptor>()

function agentInput(schema: z.ZodType): string {
  const cached = agentInputTsCache.get(schema)
  if (cached !== undefined) return cached
  const rendered = jsonSchemaToTypeScript(toJsonInputSchema(schema))
  agentInputTsCache.set(schema, rendered)
  return rendered
}

// The protocol owns task fields. The bridge adds the legacy background alias and
// represents the single-task/batch refinement that JSON Schema cannot express here.
function spawnDeclaration(options: AgentSdkOptions): AgentDeclaration {
  const taskSchema = getSpawnAgentSpecDeclarationSchema(options)
  const permissions = '"sandboxMode" | "approvalMode"'
  const shared = options.managedDelegation
    ? permissions
    : permissions + ' | "maxSteps" | "timeoutMs"'
  const alias = options.managedDelegation ? '' : 'runInBackground?: boolean; '
  const modes = options.foregroundOnly
    ? ''
    : ` & { background?: boolean; ${alias}detached?: boolean }`
  const key = options.coordination !== false && !options.foregroundOnly ? 'key?: string; ' : ''
  return {
    types: [
      `  type SpawnTask = ${agentInput(taskSchema)};`,
      `  type SpawnBatch = Pick<SpawnTask, ${shared}> & { agents: SpawnTask[]; task?: never };`,
      `  type SpawnInput = ((SpawnTask & { agents?: never }) | SpawnBatch)${modes};`
    ],
    signature: `spawn(input: SpawnInput): Promise<{ runs: Array<{ runId: string; ${assignmentField(options)}${key}workerId: string; role: string; state: string; status: string; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string }>; launchErrors?: Array<{ index: number; role: string; title?: string; error: string }> }>`
  }
}

function assignmentField(options: AgentSdkOptions): string {
  return options.coordination === false ? '' : 'assignmentId?: string; '
}

function agentDeclaration(op: CodeModeAgentOp, options: AgentSdkOptions): AgentDeclaration {
  const cacheKey = `${op}:${agentOptionsKey(options)}`
  const cached = agentDeclarationCache.get(cacheKey)
  if (cached !== undefined) return cached
  const assignment = assignmentField(options)
  const declarations = {
    get spawn() {
      return spawnDeclaration(options)
    },
    get send() {
      const id =
        options.coordination !== false && !options.foregroundOnly ? 'messageId?: string; ' : ''
      return {
        signature: `send(input: ${agentInput(getSendAgentDeclarationSchema(options))}): Promise<{ runId: string; ${assignment}${id}workerId: string; role: string; state: string; delivery: string; summary?: string; error?: string }>`
      }
    },
    get wait() {
      const input = options.managedDelegation ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema
      const fields =
        options.coordination === false
          ? ''
          : `kind?: ${SUBAGENT_MESSAGE_KINDS.map((kind) => JSON.stringify(kind)).join(' | ')}; replyTo?: string; references?: string[]; `
      return {
        types: [
          `  type WaitResult = { runId: string; ${assignment}workerId: string; role: string; state: string; stepsUsed: number; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string };`,
          `  type WorkerMessage = { runId: string; ${assignment}message: string; messageId?: string; ${fields}waitForReply?: boolean };`
        ],
        signature: `wait(input: ${agentInput(input)}): Promise<{ completed: WaitResult[]; pending: WaitResult[]; messages?: WorkerMessage[]; interrupted?: boolean; timedOut: boolean }>`
      }
    },
    get stop() {
      return {
        signature: `stop(input: ${agentInput(StopAgentInputSchema)} & { mode?: "wrap_up" | "abort" }): Promise<{ runId: string; workerId: string; state: string; summary?: string }>`
      }
    },
    list: {
      signature: `list(filter?: { state?: string; role?: string }): Promise<Array<{ runId: string; ${assignment}workerId: string; role: string; state: string }>>`
    }
  } satisfies Record<CodeModeAgentOp, AgentDeclaration>
  const computed = declarations[op]
  agentDeclarationCache.set(cacheKey, computed)
  return computed
}
const STORE_OPS: readonly CodeModeStoreOp[] = ['get', 'set', 'delete', 'keys']
const DISCOVERY_OPS: readonly CodeModeDiscoverOp[] = ['api', 'searchTools', 'describe']

const STORE_DECLARATIONS = {
  get: '  function get(key: string): Promise<JsonValue | null>;',
  set: '  function set(key: string, value: JsonValue): Promise<void>;',
  delete: '  function delete(key: string): Promise<boolean>;',
  keys: '  function keys(prefix?: string): Promise<string[]>;'
} satisfies Record<CodeModeStoreOp, string>

const STORE_COMPACT_SIGNATURES = {
  get: 'store.get(key: string): Promise<JsonValue | null>',
  set: 'store.set(key: string, value: JsonValue): Promise<void>',
  delete: 'store.delete(key: string): Promise<boolean>',
  keys: 'store.keys(prefix?: string): Promise<string[]>'
} satisfies Record<CodeModeStoreOp, string>

const STORE_DESCRIPTORS = {
  get: {
    name: 'store.get',
    namespace: 'store',
    method: 'get',
    description:
      'Get a persisted JSON value by key from the branch-scoped Code Mode store (returns null if unset).',
    readOnly: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Store key name.' } },
      required: ['key']
    },
    outputSchema: {
      description: 'Stored JSON value, or null if the key is unset.'
    }
  },
  set: {
    name: 'store.set',
    namespace: 'store',
    method: 'set',
    description:
      'Stage a JSON value under key in the branch-scoped Code Mode store (commits atomically on RunCode success).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Store key name.' },
        value: { description: 'JSON-serializable value to store.' }
      },
      required: ['key', 'value']
    },
    outputSchema: { type: 'null' }
  },
  delete: {
    name: 'store.delete',
    namespace: 'store',
    method: 'delete',
    description:
      'Stage removal of a key from the branch-scoped Code Mode store (returns true if the key existed).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Store key name.' } },
      required: ['key']
    },
    outputSchema: { type: 'boolean' }
  },
  keys: {
    name: 'store.keys',
    namespace: 'store',
    method: 'keys',
    description:
      'List keys in the branch-scoped Code Mode store, optionally filtered by key prefix.',
    readOnly: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { prefix: { type: 'string', description: 'Optional key prefix filter.' } }
    },
    outputSchema: { type: 'array', items: { type: 'string' } }
  }
} satisfies Record<CodeModeStoreOp, CodeModeToolDescriptor>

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

type McpCodeModeToolInput = {
  readonly serverId: string
  readonly serverName: string
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly schemaDigest?: string
  readonly annotations?: McpToolAnnotations
}

function isJsonStringValue(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isPlainJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value
}

function isStoreOp(method: string): method is CodeModeStoreOp {
  return method === 'get' || method === 'set' || method === 'delete' || method === 'keys'
}

function isAgentOp(method: string): method is CodeModeAgentOp {
  return (
    method === 'spawn' ||
    method === 'send' ||
    method === 'wait' ||
    method === 'stop' ||
    method === 'list'
  )
}

/** Normalizes identifiers for case- and punctuation-insensitive lookup (`plan_edits` === `planEdits`). */
function normalizeLooseIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function toJsonInputSchema(schema: z.ZodType): JsonObject {
  const cached = agentInputSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const { $schema: _omitted, ...raw } = z.toJSONSchema(schema, { io: 'input' })
  const validated = z.record(z.string(), z.json()).parse(raw)
  agentInputSchemaCache.set(schema, validated)
  return validated
}

function buildAgentDescriptor(
  op: CodeModeAgentOp,
  options: AgentSdkOptions
): CodeModeToolDescriptor {
  const cacheKey = `${op}:${agentOptionsKey(options)}`
  const cached = agentDescriptorCache.get(cacheKey)
  if (cached !== undefined) return cached

  let computed: CodeModeToolDescriptor
  const live = options.coordination !== false && !options.foregroundOnly
  if (op === 'list') {
    computed = {
      name: 'agents.list',
      namespace: 'agents',
      method: 'list',
      description: 'List subagent runs in this session, optionally filtered by state or role.',
      readOnly: true,
      idempotent: true,
      inputSchema: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          role: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            runId: { type: 'string' },
            ...(options.coordination !== false && { assignmentId: { type: 'string' } }),
            workerId: { type: 'string' },
            role: { type: 'string' },
            state: { type: 'string' }
          },
          required: ['runId', 'workerId', 'role', 'state']
        }
      }
    }
  } else if (op === 'spawn') {
    computed = {
      name: 'agents.spawn',
      namespace: 'agents',
      method: 'spawn',
      description: live
        ? 'Spawn a batch. Set shareFrom on each recipient to receive findings from named keys in the same batch.'
        : 'Spawn one subagent or a parallel batch via agents: [...].',
      readOnly: false,
      inputSchema: toJsonInputSchema(getSpawnAgentSpecDeclarationSchema(options))
    }
  } else if (op === 'send') {
    computed = {
      name: 'agents.send',
      namespace: 'agents',
      method: 'send',
      description: options.foregroundOnly
        ? 'Resume a settled worker with its persisted history.'
        : live
          ? 'Inform, steer or ask a live worker. Use followUp with ask to track its response. Reply with replyTo set to the question messageId. Resume settled work explicitly.'
          : 'Send a steering message, reply, or resume prompt to a subagent run.',
      readOnly: false,
      inputSchema: toJsonInputSchema(getSendAgentDeclarationSchema(options))
    }
  } else if (op === 'wait') {
    computed = {
      name: 'agents.wait',
      namespace: 'agents',
      method: 'wait',
      description: 'Wait for background subagent runs to settle or deliver messages.',
      readOnly: true,
      inputSchema: toJsonInputSchema(
        options.managedDelegation ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema
      )
    }
  } else {
    computed = {
      name: 'agents.stop',
      namespace: 'agents',
      method: 'stop',
      description: 'Stop a running subagent immediately (abort) or request a wrap-up summary.',
      readOnly: false,
      inputSchema: toJsonInputSchema(StopAgentInputSchema)
    }
  }
  agentDescriptorCache.set(cacheKey, computed)
  return computed
}

/**
 * Builds synthetic discovery descriptors for built-in Code Mode namespaces (`store.*`, `agents.*`)
 * so `searchTools()`, `describe()`, and `api(...)` return exact typed declarations for them.
 */
function buildSyntheticSdkDescriptors(
  options: AgentSdkOptions & {
    readonly includeStore?: boolean
    readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
  }
): CodeModeToolDescriptor[] {
  const synthetic: CodeModeToolDescriptor[] = []
  if (options.includeStore) {
    for (const op of STORE_OPS) {
      synthetic.push(STORE_DESCRIPTORS[op])
    }
  }
  const agentOps = options.includeAgents === true ? AGENT_OPS : options.includeAgents || []
  for (const op of agentOps) {
    synthetic.push(buildAgentDescriptor(op, options))
  }
  return synthetic
}

type GenerateCodeModeSdkOptions = AgentSdkOptions & {
  readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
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
      if (descriptor.namespace === 'store' || descriptor.namespace === 'agents') {
        return descriptor
      }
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
  if (descriptor.mcp) {
    return `mcp.${descriptor.mcp.serverSlug ?? toServerSlug(descriptor.mcp.serverName)}.${descriptor.method}`
  }
  if (descriptor.namespace === 'store') return `store.${descriptor.method}`
  if (descriptor.namespace === 'agents') return `agents.${descriptor.method}`
  return `tools.${descriptor.method}`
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

function computeMcpCodeModeSchemaDigest(tool: McpCodeModeToolInput): string {
  const preSupplied = tool.schemaDigest?.trim()
  if (preSupplied) return preSupplied
  const ann: McpToolAnnotations = tool.annotations ?? {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }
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

/** Reserve names against the entire snapshot, including entries hidden by a child profile. */
function buildMcpCodeModeDescriptors(
  tools: readonly McpCodeModeToolInput[] = [],
  allow?: (serverId: string, toolName: string) => boolean
): CodeModeToolDescriptor[] {
  const descriptors = bindCodeModeDescriptors(
    tools.map((tool) =>
      mcpToolDescriptor({ ...tool, schemaDigest: computeMcpCodeModeSchemaDigest(tool) })
    )
  )
  return allow
    ? descriptors.filter((entry) => entry.mcp && allow(entry.mcp.serverId, entry.mcp.toolName))
    : descriptors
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
        if (isJsonStringValue(entry)) requiredSet.add(entry)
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
    return `agents.spawn(input: { role?: string; task?: string; agents?: ${tasks}${modes} }): Promise<{ runs: Array<{ runId: string; ${assignmentField(options)}workerId: string; role: string; state: string; summary?: string }>; launchErrors?: Array<{ index: number; error: string }> }>`
  }
  return `agents.${agentDeclaration(op, options).signature}`
}

type RenderCompactSignatureOptions = AgentSdkOptions & {
  readonly maxInputChars?: number
  readonly maxOutputChars?: number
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
    (descriptor.outputSchema === undefined || descriptor.outputSchema === MCP_OUTPUT_SCHEMA)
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
  readonly managedDelegation?: boolean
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
  const bound = bindCodeModeDescriptors(descriptors)
  const byName = new Map(bound.map((descriptor) => [descriptor.name, descriptor] as const))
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
  const agentOps = options.includeAgents === true ? AGENT_OPS : options.includeAgents || []
  if (agentOps.length > 0) {
    coreLines.push(`- agents: ${agentOps.join(', ')} (call api("agents") for full input schemas)`)
  }
  const coreSignatures = coreLines.join('\n')

  const { mcpServers } = buildBindings(bound)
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
      declarations ??= renderSdkDeclarations(manifest, options)
      return declarations
    }
  }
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
  type AgentSdkOptions,
  agentOptionsKey,
  bindCodeModeDescriptors,
  buildMcpCodeModeDescriptors,
  buildSyntheticSdkDescriptors,
  CallMcpToolOutputSchema,
  type CodeModePromptSummary,
  codeModeToolPath,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk,
  generateCodeModeSdk,
  type McpCodeModeToolInput,
  mcpToolDescriptor,
  normalizeLooseIdentifier,
  type RenderCodeModePromptSummaryOptions,
  type RenderCompactSignatureOptions,
  renderCodeModePromptSummary,
  renderCompactToolSignature,
  renderFilteredSdkDeclarations,
  renderMcpCatalogPage,
  renderMcpStubDeclarations,
  renderSingleToolDeclaration,
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toServerSlug
}
