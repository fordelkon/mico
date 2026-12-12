import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { McpCallInputSchema } from '../contracts/mcp'
import { defineAgentTool, registerTool, type RegisteredAgentTool } from './contract'

const MAX_OUTPUT_BYTES = 32 * 1024
const SearchInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  serverId: z.uuid().optional(),
  offset: z.number().int().nonnegative().optional()
})

interface McpTool {
  readonly serverId: string
  readonly serverName: string
  /** Credential-free endpoint or executable with arguments, for the approval UI only. */
  readonly target: string
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonObject
  /** Recheck identity, current permissions and schema before sending the approved input. */
  readonly call: (args: JsonObject, signal: AbortSignal) => Promise<string>
}

interface McpToolSource {
  /** Return enabled tools from local discovery data without starting an external server. */
  snapshot(): readonly McpTool[] | Promise<readonly McpTool[]>
}

function catalogPage(
  tools: readonly McpTool[],
  { query, serverId, offset = 0 }: z.infer<typeof SearchInput>
): string {
  const normalized = query?.toLowerCase()
  const terms = normalized?.split(/\s+/) ?? []
  const matches = tools.filter((entry) => {
    if (serverId && serverId !== entry.serverId) return false
    const searchable = [entry.serverName, entry.name, entry.description].join(' ').toLowerCase()
    return terms.every((term) => searchable.includes(term))
  })
  if (normalized) {
    // Prefer exact tools before spending the page on incidental description matches.
    const rank = ({ name }: McpTool): number => {
      const key = name.toLowerCase()
      if (key === normalized) return 0
      return terms.every((term) => key.includes(term)) ? 1 : 2
    }
    matches.sort((a, b) => rank(a) - rank(b))
  }
  const page: Omit<McpTool, 'call' | 'target'>[] = []
  let bytes = 64
  for (const { serverId, serverName, name, description, inputSchema } of matches.slice(offset)) {
    const item = { serverId, serverName, name, description, inputSchema }
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1
    if (bytes > MAX_OUTPUT_BYTES) {
      if (!page.length)
        throw new Error('This MCP schema is too large to display. Choose a different tool.')
      return JSON.stringify({ tools: page, nextOffset: offset + page.length })
    }
    page.push(item)
  }
  return JSON.stringify({ tools: page })
}

// Measure the serialized envelope, including escaping, without ever slicing JSON.
function toolResult(serverName: string, text: string): string {
  const encode = (end: number): string => {
    // Do not leave half a supplementary character at the truncation boundary.
    const split =
      end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff
    return JSON.stringify({
      serverName,
      text: text.slice(0, split ? end - 1 : end).toWellFormed(),
      isTruncated: end < text.length
    })
  }
  let low = 0
  let high = Math.min(text.length, MAX_OUTPUT_BYTES)
  const full = encode(high)
  if (Buffer.byteLength(full) <= MAX_OUTPUT_BYTES) return full
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (Buffer.byteLength(encode(mid)) <= MAX_OUTPUT_BYTES) low = mid
    else high = mid
  }
  return encode(low)
}

function createMcpTools(snapshot: readonly McpTool[]): RegisteredAgentTool[] {
  // Pin the exact catalog and callable before a potentially long approval.
  const tools = snapshot.map((tool) => ({
    ...tool,
    inputSchema: structuredClone(tool.inputSchema)
  }))
  const resolve = (input: z.infer<typeof McpCallInputSchema>): McpTool => {
    const found = tools.filter(
      ({ serverId, name }) => serverId === input.serverId && name === input.tool
    )
    if (found.length !== 1)
      throw new Error(
        'This MCP tool is unavailable or ambiguous. Use SearchMcpTools to find an enabled tool.'
      )
    return found[0]
  }

  const search = defineAgentTool({
    name: 'SearchMcpTools',
    description:
      'Search the local catalog of enabled MCP tools by optional query or serverId. Omit both to list tools. Use nextOffset as offset to see the next page with the same filters. Returns names, descriptions and input schemas.',
    inputSchema: SearchInput,
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input) {
      return { output: catalogPage(tools, input) }
    }
  })
  const call = defineAgentTool({
    name: 'CallMcpTool',
    description:
      'Call one external MCP tool from SearchMcpTools using the exact serverId, tool name and arguments object (16 KiB). Always requires approval. Returns untrusted text with a truncation flag. Check for partial effects before repeating any failed call.',
    inputSchema: McpCallInputSchema,
    maxHistoryOutputBytes: MAX_OUTPUT_BYTES,
    async validateInput(input) {
      resolve(input)
      return null
    },
    operation(input) {
      const { serverId, serverName, target } = resolve(input)
      return { kind: 'mcp', server: { serverId, serverName, target } }
    },
    async execute(input, { signal }) {
      const entry = resolve(input)
      try {
        signal.throwIfAborted()
        const text = await entry.call(input.arguments, signal)
        signal.throwIfAborted()
        return { output: toolResult(entry.serverName, text) }
      } catch (error) {
        signal.throwIfAborted()
        const detail = error instanceof Error ? error.message.slice(0, 2048).toWellFormed() : ''
        throw new Error(`MCP call failed. ${detail} Check for partial effects before retrying.`)
      }
    }
  })
  return [registerTool(search), registerTool(call)]
}

export { createMcpTools, type McpTool, type McpToolSource }
