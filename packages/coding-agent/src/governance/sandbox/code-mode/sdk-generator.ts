import type { JsonObject } from '@mico/ai-providers'
import type { McpToolAnnotations } from '@mico/protocol'

import type { CodeModeToolDescriptor } from '../../../ports/code-mode'
import {
  jsonSchemaToTypeScript,
  type JsonSchemaToTsOptions,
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
const AGENT_DECLARATIONS = {
  spawn:
    '  function spawn(input: { role: string; task: string; background?: boolean; runInBackground?: boolean; ownedPaths?: string[] }): Promise<{ runs: Array<{ runId: string; workerId: string; role: string; state: string; status: string; summary?: string; error?: string }> }>;',
  send: '  function send(input: { runId: string; message: string }): Promise<{ runId: string; workerId: string; state: string; delivery: string; summary?: string; error?: string }>;',
  wait: '  function wait(input: { runIds: string[]; timeoutMs?: number }): Promise<{ completed: unknown[]; pending: unknown[]; timedOut: boolean }>;',
  stop: '  function stop(input: { runId: string; mode?: "wrap_up" | "abort"; reason?: string }): Promise<{ runId: string; workerId: string; state: string; summary?: string }>;',
  list: '  function list(filter?: { state?: string; role?: string }): Promise<Array<{ runId: string; workerId: string; role: string; state: string }>>;'
} satisfies Record<CodeModeAgentOp, string>
const STORE_OPS: readonly CodeModeStoreOp[] = ['get', 'set', 'delete', 'keys']
const DISCOVERY_OPS: readonly CodeModeDiscoverOp[] = ['api', 'searchTools', 'describe']

type GenerateCodeModeSdkOptions = {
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
  if (annotations?.destructive === true) tags.push('@destructive')
  if (annotations?.openWorld === true) tags.push('@openWorld')
  return tags.join(' ')
}

function formatMcpAnnotationTags(annotations?: McpToolAnnotations): string {
  if (annotations === undefined) {
    return '@openWorld @destructive'
  }
  return formatAnnotationTags({
    readOnly: annotations.readOnlyHint,
    idempotent: annotations.idempotentHint,
    destructive: annotations.destructiveHint,
    openWorld: annotations.openWorldHint
  })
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

type MutableJsonSchemaToTsOptions = {
  maxDepth?: number
  maxNodes?: number
  includePropertyDescriptions?: boolean
}

type MutableCodeModeMcpMethodBinding = {
  namespace: 'mcp'
  serverSlug: string
  serverId: string
  serverName: string
  method: string
  toolName: string
  callToolName: string
  description: string
  inputTs: string
  outputTs: string
  requiredArgs: boolean
  readOnly?: boolean
  destructive?: boolean
  idempotent?: boolean
  openWorld?: boolean
}

type MutableCodeModeToolMethodBinding = {
  namespace: 'tools'
  method: string
  toolName: string
  description: string
  inputTs: string
  outputTs: string
  requiredArgs: boolean
  readOnly?: boolean
  openWorld?: boolean
}

function buildSchemaOptions(options?: GenerateCodeModeSdkOptions): JsonSchemaToTsOptions {
  const result: MutableJsonSchemaToTsOptions = {}
  if (options?.maxDepth !== undefined) result.maxDepth = options.maxDepth
  if (options?.maxNodes !== undefined) result.maxNodes = options.maxNodes
  if (options?.includePropertyDescriptions !== undefined) {
    result.includePropertyDescriptions = options.includePropertyDescriptions
  }
  return result
}

function renderSingleToolDeclaration(
  descriptor: CodeModeToolDescriptor,
  options?: GenerateCodeModeSdkOptions
): string {
  const schemaOptions = buildSchemaOptions(options)
  const inputTs = jsonSchemaToTypeScript(descriptor.inputSchema, schemaOptions)
  const outputTs =
    descriptor.outputSchema !== undefined
      ? jsonSchemaToTypeScript(descriptor.outputSchema, schemaOptions)
      : 'unknown'
  const optionalMark = hasRequiredInputProperties(descriptor.inputSchema) ? '' : '?'
  const annotationLine = formatAnnotationTags(descriptor)
  if (descriptor.mcp !== undefined) {
    const slug = sanitizeIdentifier(
      descriptor.mcp.serverSlug ?? toServerSlug(descriptor.mcp.serverName),
      'server'
    )
    const ident = sanitizeIdentifier(descriptor.mcp.toolName, 'call')
    const extraTags = [
      `@server ${sanitizeDocText(descriptor.mcp.serverName, 64)} (${descriptor.mcp.serverId})`,
      ...(ident !== descriptor.mcp.toolName
        ? [`@tool ${sanitizeDocText(descriptor.mcp.toolName, 128)}`]
        : []),
      ...(annotationLine.length > 0 ? [annotationLine] : [])
    ]
    const doc = renderToolBindingDoc('    ', descriptor.description || descriptor.name, extraTags)
    return [
      'declare namespace mcp {',
      `  namespace ${slug} {`,
      ...doc,
      `    function ${ident}(args${optionalMark}: ${inputTs}): Promise<${outputTs}>;`,
      '  }',
      '}'
    ].join('\n')
  }
  const method = sanitizeIdentifier(
    descriptor.method || toCamelCaseMethodName(descriptor.name),
    'tool'
  )
  const extraTags = annotationLine.length > 0 ? [annotationLine] : []
  const doc = renderToolBindingDoc('  ', descriptor.description || descriptor.name, extraTags)
  return [
    'declare namespace tools {',
    ...doc,
    `  function ${method}(args${optionalMark}: ${inputTs}): Promise<${outputTs}>;`,
    '}'
  ].join('\n')
}

/**
 * Single source of truth generating BOTH compact `.d.ts` SDK declarations AND the
 * matching 1:1 `CodeModeSdkBindingManifest` used by QuickJS Worker runtime bindings.
 * Every function declared in `.d.ts` is guaranteed to exist 1:1 in `manifest` (zero drift).
 */
function generateCodeModeSdk(
  descriptors: readonly CodeModeToolDescriptor[],
  options: GenerateCodeModeSdkOptions = {}
): GeneratedCodeModeSdk {
  const schemaOptions = buildSchemaOptions(options)
  const includeAgents = options.includeAgents ?? false
  const agentOps = includeAgents === true ? AGENT_OPS : includeAgents || []
  const includeStore = options.includeStore !== false
  const includeDiscovery = options.includeDiscovery !== false

  const visible = descriptors.filter((descriptor) => descriptor.hidden !== true)

  const usedToolMethods = new Set<string>()
  const toolBindings: CodeModeToolMethodBinding[] = []

  const serverSlugById = new Map<string, string>()
  const usedServerSlugs = new Set<string>()
  const serverGroups = new Map<
    string,
    {
      readonly serverSlug: string
      readonly serverId: string
      readonly serverName: string
      readonly usedMethods: Set<string>
      readonly methods: CodeModeMcpMethodBinding[]
    }
  >()

  for (const descriptor of visible) {
    const inputTs = jsonSchemaToTypeScript(descriptor.inputSchema, schemaOptions)
    const outputTs =
      descriptor.outputSchema !== undefined
        ? jsonSchemaToTypeScript(descriptor.outputSchema, schemaOptions)
        : 'unknown'
    const requiredArgs = hasRequiredInputProperties(descriptor.inputSchema)

    if (descriptor.mcp !== undefined) {
      const { serverId, serverName, toolName } = descriptor.mcp
      let serverSlug = serverSlugById.get(serverId)
      if (serverSlug === undefined) {
        const baseSlug = sanitizeIdentifier(
          descriptor.mcp.serverSlug ?? toServerSlug(serverName),
          'server'
        )
        serverSlug = baseSlug
        let slugSuffix = 2
        while (usedServerSlugs.has(serverSlug)) {
          serverSlug = `${baseSlug}_${slugSuffix}`
          slugSuffix += 1
        }
        usedServerSlugs.add(serverSlug)
        serverSlugById.set(serverId, serverSlug)
      }

      let group = serverGroups.get(serverId)
      if (group === undefined) {
        group = {
          serverSlug,
          serverId,
          serverName,
          usedMethods: new Set<string>(),
          methods: []
        }
        serverGroups.set(serverId, group)
      }

      const baseIdent = sanitizeIdentifier(toolName, 'call')
      let method = baseIdent
      let methodSuffix = 2
      while (group.usedMethods.has(method)) {
        method = `${baseIdent}_${methodSuffix}`
        methodSuffix += 1
      }
      group.usedMethods.add(method)

      const hydrated: MutableCodeModeMcpMethodBinding = {
        namespace: 'mcp',
        serverSlug,
        serverId,
        serverName,
        method,
        toolName,
        callToolName: 'CallMcpTool',
        description: descriptor.description || toolName,
        inputTs,
        outputTs,
        requiredArgs
      }
      if (descriptor.readOnly !== undefined) hydrated.readOnly = descriptor.readOnly
      if (descriptor.destructive !== undefined) hydrated.destructive = descriptor.destructive
      if (descriptor.idempotent !== undefined) hydrated.idempotent = descriptor.idempotent
      if (descriptor.openWorld !== undefined) hydrated.openWorld = descriptor.openWorld
      group.methods.push(hydrated)
      continue
    }

    const baseMethod = sanitizeIdentifier(
      descriptor.method || toCamelCaseMethodName(descriptor.name),
      'tool'
    )
    let method = baseMethod
    let suffix = 2
    while (usedToolMethods.has(method)) {
      method = `${baseMethod}_${suffix}`
      suffix += 1
    }
    usedToolMethods.add(method)

    const binding: MutableCodeModeToolMethodBinding = {
      namespace: 'tools',
      method,
      toolName: descriptor.name,
      description: descriptor.description || descriptor.name,
      inputTs,
      outputTs,
      requiredArgs
    }
    if (descriptor.readOnly !== undefined) binding.readOnly = descriptor.readOnly
    if (descriptor.openWorld !== undefined) binding.openWorld = descriptor.openWorld
    toolBindings.push(binding)
  }

  const mcpServers: CodeModeMcpServerBinding[] = [...serverGroups.values()].map((group) => ({
    serverSlug: group.serverSlug,
    serverId: group.serverId,
    serverName: group.serverName,
    methods: group.methods
  }))

  const manifest: CodeModeSdkBindingManifest = {
    version: 1,
    tools: toolBindings,
    mcpServers,
    agents: [...agentOps],
    store: includeStore ? [...STORE_OPS] : [],
    discovery: includeDiscovery ? [...DISCOVERY_OPS] : []
  }

  const sections: string[] = [
    'type JsonPrimitive = string | number | boolean | null;',
    'type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };'
  ]

  if (toolBindings.length > 0) {
    const memberDecls = toolBindings.map((binding) => {
      const optionalMark = binding.requiredArgs ? '' : '?'
      const tags = formatAnnotationTags(binding)
      const doc = renderToolBindingDoc('  ', binding.description, tags.length > 0 ? [tags] : [])
      return [
        ...doc,
        `  function ${binding.method}(args${optionalMark}: ${binding.inputTs}): Promise<${binding.outputTs}>;`
      ].join('\n')
    })
    sections.push(`declare namespace tools {\n${memberDecls.join('\n\n')}\n}`)
  } else {
    sections.push('declare namespace tools {}')
  }

  if (mcpServers.length > 0) {
    const serverBlocks = mcpServers.map((server) => {
      const methodBlocks = server.methods.map((method) => {
        const optionalMark = method.requiredArgs ? '' : '?'
        const tags = formatAnnotationTags(method)
        const extraTags = [
          `@server ${sanitizeDocText(method.serverName, 64)} (${method.serverId})`,
          ...(method.method !== method.toolName
            ? [`@tool ${sanitizeDocText(method.toolName, 128)}`]
            : []),
          ...(tags.length > 0 ? [tags] : [])
        ]
        const doc = renderToolBindingDoc('    ', method.description, extraTags)
        return [
          ...doc,
          `    function ${method.method}(args${optionalMark}: ${method.inputTs}): Promise<${method.outputTs}>;`
        ].join('\n')
      })
      return `  namespace ${server.serverSlug} {\n${methodBlocks.join('\n\n')}\n  }`
    })
    sections.push(`declare namespace mcp {\n${serverBlocks.join('\n\n')}\n}`)
  } else {
    sections.push('declare namespace mcp {}')
  }

  if (agentOps.length > 0) {
    sections.push(
      ['declare namespace agents {', ...agentOps.map((op) => AGENT_DECLARATIONS[op]), '}'].join(
        '\n'
      )
    )
  }

  if (includeStore) {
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

  if (includeDiscovery) {
    sections.push(
      [
        'declare function api(): Promise<string>;',
        'declare function searchTools(query?: string, options?: { namespace?: string; serverName?: string; readOnly?: boolean; limit?: number }): Promise<Array<{ name: string; namespace: string; method: string; description: string; readOnly?: boolean; openWorld?: boolean; serverName?: string; requiredParams?: string[] }>>;',
        'declare function describe(nameOrRef: string): Promise<{ name: string; namespace: string; method: string; description: string; dts: string; inputSchema: Record<string, JsonValue>; outputSchema?: Record<string, JsonValue> } | null>;'
      ].join('\n')
    )
  }

  return {
    dts: `${sections.join('\n\n')}\n`,
    manifest
  }
}

/**
 * Renders compact `declare namespace mcp { ... }` `.d.ts` stubs for on-demand
 * `SearchMcpTools({ format: "ts_stub" })` discovery using the shared SDK generator rules.
 */
function renderMcpStubDeclarations(
  tools: readonly McpStubToolDescriptor[],
  options?: GenerateCodeModeSdkOptions
): string {
  if (tools.length === 0) return 'declare namespace mcp {}\n'
  const schemaOptions = buildSchemaOptions(options)

  const serverSlugById = new Map<string, string>()
  const usedServerSlugs = new Set<string>()
  const groups = new Map<
    string,
    {
      readonly slug: string
      readonly usedMethods: Set<string>
      readonly declarations: string[]
    }
  >()

  for (const tool of tools) {
    let slug = serverSlugById.get(tool.serverId)
    if (slug === undefined) {
      const baseSlug = toServerSlug(tool.serverName)
      slug = baseSlug
      let suffix = 2
      while (usedServerSlugs.has(slug)) {
        slug = `${baseSlug}_${suffix}`
        suffix += 1
      }
      usedServerSlugs.add(slug)
      serverSlugById.set(tool.serverId, slug)
    }

    let group = groups.get(tool.serverId)
    if (group === undefined) {
      group = { slug, usedMethods: new Set<string>(), declarations: [] }
      groups.set(tool.serverId, group)
    }

    const baseIdent = sanitizeIdentifier(tool.name, 'call')
    let ident = baseIdent
    let suffix = 2
    while (group.usedMethods.has(ident)) {
      ident = `${baseIdent}_${suffix}`
      suffix += 1
    }
    group.usedMethods.add(ident)

    const summary = sanitizeDocText(
      tool.description || tool.title || tool.name,
      MAX_DOC_SUMMARY_CHARS
    )
    const serverLabel = sanitizeDocText(tool.serverName, 64)
    const annotationLine = formatMcpAnnotationTags(tool.annotations)
    const argsType = jsonSchemaToTypeScript(tool.inputSchema, schemaOptions)

    const docLines = [
      '    /**',
      `     * ${summary}`,
      `     * @server ${serverLabel} (${tool.serverId})`
    ]
    if (ident !== tool.name) {
      docLines.push(`     * @tool ${sanitizeDocText(tool.name, 128)}`)
    }
    if (annotationLine.length > 0) {
      docLines.push(`     * ${annotationLine}`)
    }
    docLines.push('     */')
    docLines.push(`    function ${ident}(args: ${argsType}): Promise<string>;`)
    group.declarations.push(docLines.join('\n'))
  }

  const serverBlocks = [...groups.values()].map(
    (group) => `  namespace ${group.slug} {\n${group.declarations.join('\n\n')}\n  }`
  )
  return `declare namespace mcp {\n${serverBlocks.join('\n\n')}\n}\n`
}

export {
  generateCodeModeSdk,
  renderMcpStubDeclarations,
  renderSingleToolDeclaration,
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toServerSlug,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk
}
