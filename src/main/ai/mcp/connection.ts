import { homedir } from 'node:os'
import type { JsonObject } from '@mico/ai-providers'
import { type McpToolCallResult, redactSecrets } from '@mico/coding-agent/knowledge'
import { truncateUtf8Prefix, utf8ByteLength } from '@mico/protocol'
import {
  getDefaultEnvironment,
  StdioClientTransport
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CallToolResultSchema,
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  type Result,
  SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/sdk/types.js'
import type { McpProtocolMode, McpServer } from '@shared/ipc/schemas/mcp'
import * as z from 'zod'
import {
  boundUtf8Detail,
  clampMcpTimeoutMs,
  classifyMcpToolError,
  formatSerfFailureMessage,
  MAX_ERROR_DETAIL_BYTES,
  McpFailure,
  normalizeMcpError
} from './errors'
import { parameterHeaders } from './parameter-headers'

const MODERN = '2026-07-28'
const MCP_TERMINATE_TIMEOUT_MS = 3_000
const MAX_TOOL_TEXT_BYTES = 64 * 1024
const TOOL_OUTPUT_TRUNCATED_SUFFIX = '\n[MCP output shortened.]'
const clientInfo = { name: 'Mico', version: '1.0.0' }
const maxBytes = 1024 * 1024

const rawAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional()
  })
  .optional()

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
      title: z.string().optional(),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.json()),
      annotations: rawAnnotationsSchema
    })
  ),
  nextCursor: z.string().optional()
})

function safeToolResult(text: string, structuredJson?: string): McpToolCallResult {
  const previewResult = truncateUtf8Prefix(text, MAX_TOOL_TEXT_BYTES, TOOL_OUTPUT_TRUNCATED_SUFFIX)
  // Preserve JSON returned as text before slicing off the closing delimiter.
  const candidate = structuredJson ?? (previewResult.truncated ? text : undefined)
  if (candidate !== undefined && utf8ByteLength(candidate) <= maxBytes) {
    try {
      JSON.parse(candidate)
      return { text: previewResult.text, structuredJson: candidate }
    } catch {
      // Plain text and redaction across JSON syntax can only be shown as text.
    }
  }
  return { text: previewResult.text }
}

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

type PendingRequest = {
  id: number
  probe: boolean
  resolve: (result: Result) => void
  reject: (error: Error) => void
}

type ConnectionOptions = {
  onCatalogDirty?: () => void
  onClose?: () => void
  /** Skip the initial modern `server/discover` probe when legacy mode was already negotiated. */
  initialProtocolMode?: McpProtocolMode
  /** Pre-resolved secret headers for HTTP transport (in-memory only, never persisted). */
  extraHeaders?: Record<string, string>
  /** Pre-resolved secret environment variables for stdio transport (in-memory only, never persisted). */
  extraEnv?: Record<string, string>
  /** Resolved bindings to scrub from successful and failed tool results. */
  secretValues?: readonly string[]
}

// The SDK's session client negotiates through 2025-11-25. Use its transports
// directly to probe the stateless protocol before any side-effecting request.
class Connection {
  readonly #transport: StdioClientTransport | StreamableHTTPClientTransport
  readonly #onCatalogDirty?: () => void
  readonly #onClose?: () => void
  readonly #secretValues: readonly string[]
  #modern: boolean
  #started = false
  #openedInfo?: { name: string; version: string }
  #closed = false
  #closePromise?: Promise<void>
  #catalogDirty = false
  #method = ''
  #tool?: string
  #headers?: Headers
  #id = 0
  #activeOperationSignal?: AbortSignal
  #terminationSignal?: AbortSignal
  #pending?: PendingRequest

  constructor(
    server: McpServer,
    private readonly signal: AbortSignal,
    options?: ConnectionOptions
  ) {
    this.#onCatalogDirty = options?.onCatalogDirty
    this.#onClose = options?.onClose
    this.#secretValues = [
      ...new Set(
        options?.secretValues?.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
      )
    ]
    this.#modern = options?.initialProtocolMode !== 'legacy'
    const extraHeaders = options?.extraHeaders
    const stdioEnv =
      server.transport === 'stdio' && options?.extraEnv && Object.keys(options.extraEnv).length > 0
        ? { ...getDefaultEnvironment(), ...options.extraEnv }
        : undefined
    if (server.transport === 'stdio') {
      const stdioOptions: ConstructorParameters<typeof StdioClientTransport>[0] = {
        command: server.command,
        args: server.args,
        cwd: homedir(),
        stderr: 'ignore',
        maxBufferSize: maxBytes
      }
      if (stdioEnv) stdioOptions.env = stdioEnv
      this.#transport = new StdioClientTransport(stdioOptions)
    } else {
      this.#transport = new StreamableHTTPClientTransport(new URL(server.url), {
        fetch: async (url, init) => {
          // No unsolicited subscription stream, ambient cookies or redirects.
          if (init?.method === 'GET') return new Response(null, { status: 405 })
          const headers = new Headers(init?.headers)
          if (extraHeaders) {
            for (const [key, value] of Object.entries(extraHeaders)) {
              headers.set(key, value)
            }
          }
          if (this.#modern) {
            headers.set('MCP-Protocol-Version', MODERN)
            headers.set('Mcp-Method', this.#method)
            if (this.#method === 'tools/call') {
              if (this.#tool) headers.set('Mcp-Name', this.#tool)
              this.#headers?.forEach((value, key) => headers.set(key, value))
            }
          }
          const terminationSignal = init?.method === 'DELETE' ? this.#terminationSignal : undefined
          const signals: AbortSignal[] = terminationSignal ? [terminationSignal] : [signal]
          if (!terminationSignal && this.#activeOperationSignal)
            signals.push(this.#activeOperationSignal)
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

    this.#transport.onclose = () => {
      this.#closed = true
      this.#rejectPending(new Error('Connection closed'))
      this.#onClose?.()
    }
    this.#transport.onerror = (error) => {
      this.#rejectPending(error)
    }
    this.#transport.onmessage = (message) => {
      if ('method' in message && !('id' in message)) {
        if (message.method === 'notifications/tools/list_changed') {
          this.#catalogDirty = true
          this.#onCatalogDirty?.()
        }
        return
      }
      const pending = this.#pending
      if (!pending || !('id' in message) || message.id !== pending.id || 'method' in message) return
      this.#pending = undefined
      if ('error' in message) {
        if (pending.probe && !modernError.safeParse(message).success) {
          pending.reject(new LegacyProbe())
        } else {
          pending.reject(new Error('MCP request rejected'))
        }
      } else if (message.result.resultType && message.result.resultType !== 'complete') {
        pending.reject(
          new McpFailure('The MCP tool requires additional interaction. Choose another tool.')
        )
      } else {
        pending.resolve(message.result)
      }
    }
  }

  get isClosed(): boolean {
    return this.#closed || this.signal.aborted
  }

  get isOpened(): boolean {
    return this.#openedInfo !== undefined
  }

  get serverInfo(): { name: string; version: string } | undefined {
    return this.#openedInfo
  }

  get protocolMode(): McpProtocolMode | undefined {
    if (!this.#openedInfo) return undefined
    return this.#modern ? 'modern' : 'legacy'
  }

  get catalogDirty(): boolean {
    return this.#catalogDirty
  }

  clearCatalogDirty(): void {
    this.#catalogDirty = false
  }

  #rejectPending(error: Error): void {
    const pending = this.#pending
    if (!pending) return
    this.#pending = undefined
    pending.reject(error)
  }

  async open(operationSignal?: AbortSignal) {
    const activeSignal = operationSignal
      ? AbortSignal.any([this.signal, operationSignal])
      : this.signal
    activeSignal.throwIfAborted()
    if (this.#closed) throw new Error('Connection closed')
    if (!this.#started) {
      await this.#transport.start()
      this.#started = true
      activeSignal.throwIfAborted()
    } else if (!this.#modern && this.#openedInfo) {
      // Stateful MCP sessions (stdio / StreamableHTTP sessionId) forbid duplicate
      // `initialize` handshakes once initialized; reuse negotiated serverInfo.
      return this.#openedInfo
    }
    if (this.#modern) {
      try {
        const result = modernServer.parse(
          await this.#request('server/discover', {}, operationSignal)
        )
        const info = result._meta['io.modelcontextprotocol/serverInfo']
        this.#openedInfo = info
        return info
      } catch (error) {
        if (!(error instanceof LegacyProbe) || this.#openedInfo) throw error
      }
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
    this.#method = 'notifications/initialized'
    this.#activeOperationSignal = operationSignal
    try {
      await this.#sendNotification('notifications/initialized', activeSignal)
    } finally {
      this.#activeOperationSignal = undefined
      this.#method = ''
    }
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
  ): Promise<McpToolCallResult> {
    let headers: Headers | undefined
    if (this.mirrorsParameters) {
      const mirrored = parameterHeaders(schema, args)
      if (!mirrored)
        throw new McpFailure('Invalid MCP header parameters. Check the tool arguments.')
      headers = mirrored
    }
    this.#tool = name
    this.#headers = headers
    let response: Result
    try {
      response = await this.#request('tools/call', { name, arguments: args }, operationSignal)
    } finally {
      this.#tool = undefined
      this.#headers = undefined
    }
    const result = this.#modern
      ? modernResult.parse(response)
      : CallToolResultSchema.parse(response)
    const text = result.content
      .flatMap((part) => (part.type === 'text' && part.text !== undefined ? [part.text] : []))
      .join('\n')
    // Only the host knows the configured bindings. Scrub each representation before slicing.
    const structuredJson =
      result.structuredContent === undefined
        ? undefined
        : redactSecrets(JSON.stringify(result.structuredContent), this.#secretValues).text
    const safe = text ? redactSecrets(text, this.#secretValues).text : (structuredJson ?? '')

    if (result.isError) {
      const redactedDetail = boundUtf8Detail(safe, MAX_ERROR_DETAIL_BYTES)
      const envelope = classifyMcpToolError(redactedDetail)
      throw new McpFailure(formatSerfFailureMessage(envelope), {
        envelope,
        isToolError: true
      })
    }

    return safeToolResult(safe || 'The MCP tool returned no text.', structuredJson)
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise
    this.#closed = true
    this.#rejectPending(new Error('Connection closed'))
    this.#closePromise = this.#closeTransport()
    return this.#closePromise
  }

  async #closeTransport(): Promise<void> {
    if (
      !this.#modern &&
      this.#transport instanceof StreamableHTTPClientTransport &&
      this.#transport.sessionId
    ) {
      // Use a dedicated bounded signal so session termination sends HTTP DELETE
      // even after the pool or shutdown signal has already aborted active calls.
      this.#terminationSignal = AbortSignal.timeout(MCP_TERMINATE_TIMEOUT_MS)
      try {
        await this.#transport.terminateSession().catch(() => undefined)
      } finally {
        this.#terminationSignal = undefined
      }
    }
    await this.#transport.close().catch(() => undefined)
  }

  async #sendNotification(method: string, activeSignal: AbortSignal): Promise<void> {
    activeSignal.throwIfAborted()
    if (this.#closed) throw new Error('Connection closed')
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const onAbort = (): void => {
      const reason = activeSignal.reason
      reject(reason instanceof Error ? reason : new Error('MCP operation cancelled.'))
    }
    activeSignal.addEventListener('abort', onAbort, { once: true })
    try {
      void this.#transport.send({ jsonrpc: '2.0', method }).then(resolve, (error) => {
        reject(error instanceof Error ? error : new Error('MCP notification failed'))
      })
      await promise
    } finally {
      activeSignal.removeEventListener('abort', onAbort)
    }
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
    if (this.#closed) throw new Error('Connection closed')
    this.#method = method
    this.#activeOperationSignal = operationSignal
    const id = ++this.#id
    const { promise, resolve, reject } = Promise.withResolvers<Result>()
    const probe = method === 'server/discover' && !this.#openedInfo
    const stdio = this.#transport instanceof StdioClientTransport
    this.#pending = { id, probe, resolve, reject }
    const onAbort = (): void => {
      if (stdio)
        void this.#transport
          .send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } })
          .catch(() => undefined)
      if (this.#pending?.id === id) this.#pending = undefined
      const reason = activeSignal.reason
      reject(reason instanceof Error ? reason : new Error('MCP operation cancelled.'))
    }
    activeSignal.addEventListener('abort', onAbort, { once: true })
    const timer =
      probe && stdio
        ? setTimeout(() => {
            if (this.#pending?.id === id) this.#pending = undefined
            reject(new LegacyProbe())
          }, 2500)
        : undefined
    if (this.#modern)
      params._meta = {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': clientInfo
      }
    try {
      void this.#transport.send({ jsonrpc: '2.0', method, id, params }).catch((error) => {
        if (this.#pending?.id === id) this.#pending = undefined
        reject(error instanceof Error ? error : new Error('MCP request failed'))
      })
      return await promise
    } finally {
      if (this.#pending?.id === id) this.#pending = undefined
      this.#activeOperationSignal = undefined
      this.#method = ''
      clearTimeout(timer)
      activeSignal.removeEventListener('abort', onAbort)
    }
  }
}

type WithConnectionOptions = {
  readonly timeoutMs?: number
  readonly initialProtocolMode?: McpProtocolMode
  readonly extraHeaders?: Record<string, string>
  readonly extraEnv?: Record<string, string>
  readonly secretValues?: readonly string[]
}

async function withConnection<T>(
  server: McpServer,
  signal: AbortSignal,
  run: (connection: Connection, operationSignal: AbortSignal) => Promise<T>,
  options: WithConnectionOptions = {}
): Promise<T> {
  const effectiveTimeoutMs = clampMcpTimeoutMs(options.timeoutMs ?? server.timeoutMs)
  const deadline = AbortSignal.timeout(effectiveTimeoutMs)
  const operationSignal = AbortSignal.any([signal, deadline])
  const connection = new Connection(server, operationSignal, {
    initialProtocolMode: options.initialProtocolMode,
    extraHeaders: options.extraHeaders,
    extraEnv: options.extraEnv,
    secretValues: options.secretValues
  })
  try {
    return await run(connection, operationSignal)
  } catch (error) {
    throw normalizeMcpError(error instanceof Error ? error : null, signal, deadline)
  } finally {
    await connection.close()
  }
}

export type { ConnectionOptions, WithConnectionOptions }
export { Connection, withConnection }
