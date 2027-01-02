import { createHash } from 'node:crypto'
import type { JsonObject } from '@mico/ai-providers'
import { canonicalizeJson, type McpToolAnnotations } from '@mico/protocol'

import type { CodeModeToolDescriptor, McpStubToolDescriptor } from '../ports/descriptor'
import { CALL_MCP_TOOL_OUTPUT_SCHEMA } from './builtins'
import {
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toServerSlug,
  uniqueIdentifier
} from './identifiers'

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
        outputSchema: descriptor.outputSchema ?? CALL_MCP_TOOL_OUTPUT_SCHEMA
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

function computeMcpCodeModeSchemaDigest(tool: McpStubToolDescriptor): string {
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
  tools: readonly McpStubToolDescriptor[] = [],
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

export {
  bindCodeModeDescriptors,
  buildMcpCodeModeDescriptors,
  codeModeToolPath,
  computeMcpCodeModeSchemaDigest,
  mcpToolDescriptor
}
