import * as z from 'zod'

const serverName = z.string().min(1).max(128)
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const jsonObject = z.record(z.string(), z.json())
const encoder = new TextEncoder()

const McpToolAnnotationsSchema = z.object({
  title: z.string().max(256).optional(),
  readOnlyHint: z.boolean(),
  destructiveHint: z.boolean(),
  idempotentHint: z.boolean(),
  openWorldHint: z.boolean()
})

const McpErrorClassSchema = z.enum([
  'validation',
  'auth',
  'rate_limit',
  'timeout',
  'transport',
  'tool_error',
  'schema_drift',
  'not_found',
  'unknown'
])

const McpErrorEnvelopeSchema = z.object({
  errorClass: McpErrorClassSchema,
  retryable: z.boolean(),
  suggestedAction: z.string().min(1).max(512),
  detail: z.string().max(2048)
})

const serverId = z.uuid()
const args = jsonObject.refine(
  (value) => encoder.encode(JSON.stringify(value)).length <= 16 * 1024,
  'MCP arguments must fit in 16 KiB.'
)
const extract = z.array(z.string().trim().min(1).max(128)).min(1).max(32).optional()
const McpCallInputSchema = z.strictObject({ serverId, tool: toolName, arguments: args, extract })
const mcpTraceFields = {
  serverId: serverId.optional(),
  tool: toolName.optional(),
  arguments: args.optional(),
  extract
}

const McpCallResultSchema = z.object({
  serverName,
  text: z.string(),
  isTruncated: z.boolean(),
  redactedSecrets: z.number().int().nonnegative().optional(),
  handle: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
  spillHint: z.string().optional(),
  extractedPaths: z.array(z.string()).optional()
})

const McpSearchResultsSchema = z.object({
  tools: z.array(
    z.object({
      serverId: z.uuid(),
      serverName,
      name: toolName,
      title: z.string().max(256).optional(),
      namespace: z.string().max(128).optional(),
      description: z.string().max(2048),
      inputSchema: jsonObject,
      schemaDeferred: z.boolean().optional(),
      schemaBytes: z.number().int().nonnegative().optional(),
      requiredParams: z.array(z.string()).optional(),
      annotations: McpToolAnnotationsSchema.optional()
    })
  ),
  nextOffset: z.number().int().positive().optional(),
  schemaDeferred: z.boolean().optional(),
  schemaHint: z.string().optional(),
  abstained: z.boolean().optional(),
  corpusMissing: z.boolean().optional(),
  unmatchedTerms: z.array(z.string()).optional(),
  disambiguationHints: z.array(z.string()).optional()
})

type McpToolAnnotations = z.infer<typeof McpToolAnnotationsSchema>
type McpErrorClass = z.infer<typeof McpErrorClassSchema>
type McpErrorEnvelope = z.infer<typeof McpErrorEnvelopeSchema>

export {
  McpCallInputSchema,
  McpCallResultSchema,
  McpErrorClassSchema,
  McpErrorEnvelopeSchema,
  McpSearchResultsSchema,
  McpToolAnnotationsSchema,
  mcpTraceFields
}
export type { McpErrorClass, McpErrorEnvelope, McpToolAnnotations }
