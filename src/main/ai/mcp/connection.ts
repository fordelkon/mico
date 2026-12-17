import { homedir } from 'node:os'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CallToolResultSchema,
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Result
} from '@modelcontextprotocol/sdk/types.js'
import type { JsonObject } from '@mico/ai-providers'
import type { McpServer } from '@shared/ipc/schemas/mcp'
import * as z from 'zod'
import { parameterHeaders } from './parameter-headers'

const MODERN = '2026-07-28'
const clientInfo = { name: 'Mico', version: '1.0.0' }
const maxBytes = 1024 * 1024
const modernServer = z.object({
  supportedVersions: z.array(z.string()).refine((versions) => versions.includes(MODERN)),
  capabilities: z.object({ tools: z.object({}) }),
  _meta: z.object({
    'io.modelcontextprotocol/serverInfo': z.object({ name: z.string(), version: z.string() })
  })
})
const modernError = z.object({
  error: z.object({ code: z.union([z.literal(-32020), z.literal(-32021), z.literal(-32022)]) })
})
// The 2026 protocol permits any JSON value as structured output.
const modernResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
  structuredContent: z.json().optional()
})
const modernList = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.json())
    })
  ),
  nextCursor: z.string().optional()
})

class McpFailure extends Error {}
class LegacyProbe extends Error {}

function boundedResponse(response: Response): Response {
  if (!response.body) return response
  let bytes = 0
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > maxBytes)
          throw new McpFailure('MCP response exceeded 1 MiB. Narrow the request.')
        controller.enqueue(chunk)
      }
    })
  )
  return new Response(body, { status: response.status, headers: response.headers })
}

// The SDK's session client negotiates through 2025-11-25. Use its transports
// directly to probe the stateless protocol before any side-effecting request.
class Connection {
  readonly #transport: StdioClientTransport | StreamableHTTPClientTransport
  #modern = true
  #started = false
  #openedInfo?: { name: string; version: string }
  #closed = false
  #method = ''
  #tool?: string
  #headers?: Headers
  #id = 0
  #activeOperationSignal?: AbortSignal

  constructor(
    server: McpServer,
    private readonly signal: AbortSignal
  ) {
    this.#transport =
      server.transport === 'stdio'
        ? new StdioClientTransport({
            command: server.command,
            args: server.args,
            cwd: homedir(),
            stderr: 'ignore',
            maxBufferSize: maxBytes
          })
        : new StreamableHTTPClientTransport(new URL(server.url), {
            fetch: async (url, init) => {
              // No unsolicited subscription stream, ambient cookies or redirects.
              if (init?.method === 'GET') return new Response(null, { status: 405 })
              const headers = new Headers(init?.headers)
              if (this.#modern) {
                headers.set('MCP-Protocol-Version', MODERN)
                headers.set('Mcp-Method', this.#method)
                if (this.#tool) headers.set('Mcp-Name', this.#tool)
                this.#headers?.forEach((value, key) => headers.set(key, value))
              }
              const signals: AbortSignal[] = [signal]
              if (this.#activeOperationSignal) signals.push(this.#activeOperationSignal)
              if (init?.signal) signals.push(init.signal)
              const response = boundedResponse(
                await fetch(url, {
                  ...init,
                  headers,
                  redirect: 'error',
                  credentials: 'omit',
                  signal: AbortSignal.any(signals)
                })
              )
              if (this.#method === 'server/discover' && response.status === 400) {
                const error = await response.json().catch(() => undefined)
                if (modernError.safeParse(error).success)
                  throw new McpFailure('Incompatible MCP protocol. Check the server version.')
                throw new LegacyProbe()
              }
              return response
            }
          })
  }

  get isClosed(): boolean {
    return this.#closed || this.signal.aborted
  }

  async open(operationSignal?: AbortSignal) {
    const activeSignal = operationSignal
      ? AbortSignal.any([this.signal, operationSignal])
      : this.signal
    activeSignal.throwIfAborted()
    if (!this.#started) {
      await this.#transport.start()
      this.#started = true
    } else if (!this.#modern && this.#openedInfo) {
      // Stateful MCP sessions (stdio / StreamableHTTP sessionId) forbid duplicate
      // `initialize` handshakes once initialized; reuse negotiated serverInfo.
      return this.#openedInfo
    }
    try {
      const result = modernServer.parse(await this.#request('server/discover', {}, operationSignal))
      const info = result._meta['io.modelcontextprotocol/serverInfo']
      this.#openedInfo = info
      return info
    } catch (error) {
      if (!(error instanceof LegacyProbe) || this.#openedInfo) throw error
    }
    this.#modern = false
    const { protocolVersion, capabilities, serverInfo } = InitializeResultSchema.parse(
      await this.#request(
        'initialize',
        {
          clientInfo,
          capabilities: {},
          protocolVersion: LATEST_PROTOCOL_VERSION
        },
        operationSignal
      )
    )
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion) || !capabilities.tools)
      throw new McpFailure('This MCP server does not support compatible tools. Check its version.')
    if (this.#transport instanceof StreamableHTTPClientTransport)
      this.#transport.setProtocolVersion(protocolVersion)
    await this.#transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    this.#openedInfo = serverInfo
    return serverInfo
  }

  async list(cursor?: string, operationSignal?: AbortSignal) {
    const response = await this.#request('tools/list', cursor ? { cursor } : {}, operationSignal)
    return this.#modern ? modernList.parse(response) : ListToolsResultSchema.parse(response)
  }

  get mirrorsParameters(): boolean {
    return this.#modern && this.#transport instanceof StreamableHTTPClientTransport
  }

  async call(
    name: string,
    args: JsonObject,
    schema: JsonObject,
    operationSignal?: AbortSignal
  ): Promise<string> {
    this.#tool = name
    if (this.mirrorsParameters) {
      const headers = parameterHeaders(schema, args)
      if (!headers) throw new McpFailure('Invalid MCP header parameters. Check the tool arguments.')
      this.#headers = headers
    }
    const response = await this.#request('tools/call', { name, arguments: args }, operationSignal)
    const result = this.#modern
      ? modernResult.parse(response)
      : CallToolResultSchema.parse(response)
    if (result.isError)
      throw new McpFailure('The MCP tool reported an error. Check its arguments and server logs.')
    const text = result.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
    const output =
      text || JSON.stringify(result.structuredContent) || 'The MCP tool returned no text.'
    if (Buffer.byteLength(output) <= 64 * 1024) return output
    return (
      new TextDecoder().decode(Buffer.from(output).subarray(0, 64 * 1024 - 64), { stream: true }) +
      '\n[MCP output shortened.]'
    )
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    if (
      !this.#modern &&
      this.#transport instanceof StreamableHTTPClientTransport &&
      this.#transport.sessionId &&
      !this.signal.aborted
    )
      await this.#transport.terminateSession().catch(() => undefined)
    await this.#transport.close().catch(() => undefined)
  }

  // One operation owns the transport. Only the initial probe may fall back.
  async #request(
    method: string,
    params: JsonObject = {},
    operationSignal?: AbortSignal
  ): Promise<Result> {
    const activeSignal = operationSignal
      ? AbortSignal.any([this.signal, operationSignal])
      : this.signal
    activeSignal.throwIfAborted()
    this.#method = method
    this.#activeOperationSignal = operationSignal
    const id = ++this.#id
    const { promise, resolve, reject } = Promise.withResolvers<Result>()
    const probe = method === 'server/discover' && !this.#openedInfo
    const stdio = this.#transport instanceof StdioClientTransport
    const onAbort = (): void => {
      if (stdio)
        void this.#transport
          .send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } })
          .catch(() => undefined)
      reject(activeSignal.reason)
    }
    activeSignal.addEventListener('abort', onAbort, { once: true })
    const timer = probe && stdio ? setTimeout(() => reject(new LegacyProbe()), 2500) : undefined
    this.#transport.onclose = () => {
      this.#closed = true
      reject(new Error('Connection closed'))
    }
    this.#transport.onerror = reject
    this.#transport.onmessage = (message) => {
      if (!('id' in message) || message.id !== id || 'method' in message) return
      if ('error' in message) {
        if (probe && !modernError.safeParse(message).success) reject(new LegacyProbe())
        else reject(new Error('MCP request rejected'))
      } else if (message.result.resultType && message.result.resultType !== 'complete') {
        reject(new McpFailure('The MCP tool requires additional interaction. Choose another tool.'))
      } else resolve(message.result)
    }
    if (this.#modern)
      params._meta = {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': clientInfo
      }
    try {
      void this.#transport.send({ jsonrpc: '2.0', method, id, params }).catch(reject)
      return await promise
    } finally {
      this.#activeOperationSignal = undefined
      clearTimeout(timer)
      activeSignal.removeEventListener('abort', onAbort)
    }
  }
}

function normalizeMcpError(
  error: Error | null,
  callerSignal: AbortSignal,
  deadline: AbortSignal
): McpFailure {
  if (callerSignal.aborted) return new McpFailure('MCP operation cancelled.')
  if (deadline.aborted)
    return new McpFailure('MCP operation timed out. Check the server before retrying.')
  if (error instanceof McpFailure) return error
  if (error instanceof StreamableHTTPError && [401, 403].includes(error.code ?? 0))
    return new McpFailure('MCP server denied access. Check the endpoint and server authentication.')
  return new McpFailure('MCP connection failed. Check the server and test the connection again.')
}

async function withConnection<T>(
  server: McpServer,
  signal: AbortSignal,
  run: (connection: Connection, operationSignal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = AbortSignal.timeout(30_000)
  const operationSignal = AbortSignal.any([signal, deadline])
  const connection = new Connection(server, operationSignal)
  try {
    return await run(connection, operationSignal)
  } catch (error) {
    throw normalizeMcpError(error instanceof Error ? error : null, signal, deadline)
  } finally {
    await connection.close()
  }
}

export { Connection, McpFailure, normalizeMcpError, withConnection }
