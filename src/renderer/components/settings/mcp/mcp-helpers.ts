import type { McpDiscovery, McpSavedServer, McpServer } from '@shared/ipc/schemas/mcp'

type ExportedHttpServer = {
  url: string
  headers?: Record<string, string>
}

type ExportedStdioServer = {
  command: string
  args?: string[]
  env?: Record<string, string>
}

/** Builds a sanitized Claude Desktop-compatible `mcpServers` JSON export with secret placeholders. */
function buildSanitizedServerJson(server: McpSavedServer): string {
  if (server.transport === 'http') {
    const headers: Record<string, string> = server.headers ? { ...server.headers } : {}
    for (const item of server.secretHeaders ?? []) {
      const placeholderName = item.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
      headers[item.name] = `${item.prefix}\${${placeholderName}}`
    }
    const entry: ExportedHttpServer = { url: server.url }
    if (Object.keys(headers).length > 0) entry.headers = headers
    return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2)
  }

  const env: Record<string, string> = server.env ? { ...server.env } : {}
  for (const item of server.secretEnv ?? []) {
    env[item.envVar] = `\${${item.envVar}}`
  }
  const entry: ExportedStdioServer = { command: server.command }
  if (server.args.length > 0) entry.args = [...server.args]
  if (Object.keys(env).length > 0) entry.env = env
  return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2)
}

function isUnchangedMcpTool(
  previous: McpDiscovery['tools'][number],
  next: McpDiscovery['tools'][number]
): boolean {
  return (
    previous.description === next.description &&
    previous.title === next.title &&
    previous.annotations?.title === next.annotations?.title &&
    previous.annotations?.readOnlyHint === next.annotations?.readOnlyHint &&
    previous.annotations?.destructiveHint === next.annotations?.destructiveHint &&
    previous.annotations?.idempotentHint === next.annotations?.idempotentHint &&
    previous.annotations?.openWorldHint === next.annotations?.openWorldHint
  )
}

function blankServer(): McpServer {
  return {
    id: crypto.randomUUID(),
    name: '',
    enabled: false,
    allowedTools: [],
    transport: 'http',
    url: ''
  }
}

function countSelectedTools(servers: readonly McpSavedServer[], excludeId?: string): number {
  let count = 0
  for (const server of servers) {
    if (server.id === excludeId) continue
    count += server.allowedTools.length
  }
  return count
}

export { blankServer, buildSanitizedServerJson, countSelectedTools, isUnchangedMcpTool }
