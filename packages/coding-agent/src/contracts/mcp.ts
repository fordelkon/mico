import * as z from 'zod'

const serverName = z.string().min(1).max(128)
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const jsonObject = z.record(z.string(), z.json())
const encoder = new TextEncoder()

const serverId = z.uuid()
const args = jsonObject.refine(
  (value) => encoder.encode(JSON.stringify(value)).length <= 16 * 1024,
  'MCP arguments must fit in 16 KiB.'
)
const McpCallInputSchema = z.strictObject({ serverId, tool: toolName, arguments: args })
const mcpTraceFields = {
  serverId: serverId.optional(),
  tool: toolName.optional(),
  arguments: args.optional()
}

const McpCallResultSchema = z.object({
  serverName,
  text: z.string(),
  isTruncated: z.boolean(),
  redactedSecrets: z.number().int().nonnegative().optional()
})

const McpSearchResultsSchema = z.object({
  tools: z.array(
    z.object({
      serverId: z.uuid(),
      serverName,
      name: toolName,
      description: z.string().max(2048),
      inputSchema: jsonObject,
      schemaDeferred: z.boolean().optional(),
      requiredParams: z.array(z.string()).optional()
    })
  ),
  nextOffset: z.number().int().positive().optional(),
  schemaDeferred: z.boolean().optional(),
  schemaHint: z.string().optional()
})

export { McpCallInputSchema, McpCallResultSchema, McpSearchResultsSchema, mcpTraceFields }
