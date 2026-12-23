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
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  type McpServer,
  type McpToolAnnotations
} from '@shared/ipc/schemas/mcp'
import * as z from 'zod'
import { parameterHeaders } from './parameter-headers'

const MODERN = '2026-07-28'
const MCP_TERMINATE_TIMEOUT_MS = 3_000
const MAX_ERROR_DETAIL_BYTES = 1_536
const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'
const clientInfo = { name: 'Mico', version: '1.0.0' }
const maxBytes = 1024 * 1024

const PEM_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const PEM_END_PATTERN = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const INLINE_SECRET_PATTERN =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

type McpProtocolMode = 'modern' | 'legacy'
type McpSerfErrorClass =
  | 'validation'
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'transport'
  | 'tool_error'
  | 'schema_drift'
  | 'not_found'
  | 'unknown'

interface McpSerfErrorEnvelope {
  readonly errorClass: McpSerfErrorClass
  readonly retryable: boolean
  readonly suggestedAction: string
  readonly detail: string
}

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

type RawToolAnnotations = z.output<typeof rawAnnotationsSchema>

/**
 * Normalizes MCP tool annotations with fail-closed MCP specification defaults:
 * readOnlyHint=false, destructiveHint=true, idempotentHint=false, openWorldHint=true.
 */
function normalizeMcpToolAnnotations(
  raw?: RawToolAnnotations,
  toolTitle?: string
): McpToolAnnotations {
  const titleCandidate = (raw?.title ?? toolTitle)?.trim().slice(0, 256)
  const annotations: McpToolAnnotations = {
    readOnlyHint: raw?.readOnlyHint ?? false,
    destructiveHint: raw?.destructiveHint ?? true,
    idempotentHint: raw?.idempotentHint ?? false,
    openWorldHint: raw?.openWorldHint ?? true
  }
  if (titleCandidate) annotations.title = titleCandidate
  return annotations
}

function clampMcpTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_MCP_TIMEOUT_MS
  return Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.trunc(timeoutMs)))
}

function redactErrorSecrets(text: string): string {
  let working = text
  if (working.includes('PRIVATE KEY-----')) {
    PEM_BEGIN_PATTERN.lastIndex = 0
    let cursor = 0
    let output = ''
    let beginMatch = PEM_BEGIN_PATTERN.exec(working)
    while (beginMatch !== null) {
      const beginStart = beginMatch.index
      const beginEnd = beginStart + beginMatch[0].length
      PEM_END_PATTERN.lastIndex = beginEnd
      const endMatch = PEM_END_PATTERN.exec(working)
      if (endMatch === null) break
      const endEnd = endMatch.index + endMatch[0].length
      output += working.slice(cursor, beginStart) + REDACTED_SECRET_PLACEHOLDER
      cursor = endEnd
      PEM_BEGIN_PATTERN.lastIndex = endEnd
      beginMatch = PEM_BEGIN_PATTERN.exec(working)
    }
    if (cursor > 0) working = output + working.slice(cursor)
  }
  return working.replace(INLINE_SECRET_PATTERN, REDACTED_SECRET_PLACEHOLDER)
}

function boundUtf8Detail(text: string, maxByteLen: number): string {
  const safe = text.trim().toWellFormed()
  if (Buffer.byteLength(safe, 'utf8') <= maxByteLen) return safe
  let low = 0
  let high = Math.min(safe.length, maxByteLen)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(safe.slice(0, mid), 'utf8') <= maxByteLen) low = mid
    else high = mid - 1
  }
  const split =
    low > 0 &&
    low < safe.length &&
    safe.charCodeAt(low - 1) >= 0xd800 &&
    safe.charCodeAt(low - 1) <= 0xdbff
  return `${safe.slice(0, split ? low - 1 : low).toWellFormed()}…`
}

function classifyMcpToolError(redactedDetail: string): McpSerfErrorEnvelope {
  const detail = redactedDetail || 'The MCP tool reported an error without details.'
  if (
    /\b(?:401|403|unauthorized|forbidden|permission\s+denied|access\s+denied|invalid\s+(?:api[_\s]?key|token|credentials?))\b/i.test(
      detail
    )
  ) {
    return {
      errorClass: 'auth',
      retryable: false,
      suggestedAction: 'Verify server credentials or permissions before retrying.',
      detail
    }
  }
  if (
    /\b(?:429|rate[\s-]?limit|too\s+many\s+requests|quota\s+exceeded|throttl\w*)\b/i.test(detail)
  ) {
    return {
      errorClass: 'rate_limit',
      retryable: true,
      suggestedAction: 'Wait briefly and retry with narrower scope or a smaller batch.',
      detail
    }
  }
  if (/\b(?:504|timed?\s*out|deadline\s+exceeded)\b/i.test(detail)) {
    return {
      errorClass: 'timeout',
      retryable: true,
      suggestedAction:
        'Check for partial effects, narrow the request, or increase timeout before retrying.',
      detail
    }
  }
  if (
    /\b(?:400|invalid|missing\s+required|schema|validation|bad\s+request|must\s+be|expected\s+(?:string|number|integer|boolean|object|array))\b/i.test(
      detail
    )
  ) {
    return {
      errorClass: 'validation',
      retryable: true,
      suggestedAction: 'Correct the tool arguments against its input schema and retry.',
      detail
    }
  }
  if (/\b(?:404|not\s+found|does\s+not\s+exist|no\s+such|unknown\s+id)\b/i.test(detail)) {
    return {
      errorClass: 'not_found',
      retryable: false,
      suggestedAction: 'Verify the target identifier using a search or list tool before retrying.',
      detail
    }
  }
  return {
    errorClass: 'tool_error',
    retryable: false,
    suggestedAction: 'Inspect the error detail and check for partial effects before retrying.',
    detail
  }
}

function formatSerfFailureMessage(envelope: McpSerfErrorEnvelope): string {
  return `MCP tool error [${envelope.errorClass}, retryable=${envelope.retryable}]: ${envelope.detail} Next action: ${envelope.suggestedAction}`
}

type McpFailureOptions = {
  readonly envelope?: McpSerfErrorEnvelope
  readonly isToolError?: boolean
  readonly cause?: Error
}

class McpFailure extends Error {
  readonly envelope?: McpSerfErrorEnvelope
  readonly isToolError: boolean

  constructor(message: string, options: McpFailureOptions = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'McpFailure'
    this.isToolError = options.isToolError ?? false
    if (options.envelope !== undefined) this.envelope = options.envelope
  }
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
  /** Secret plaintext values to scrub from any error message produced by this connection. */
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
    this.#secretValues = options?.secretValues ?? []
    this.#modern = options?.initialProtocolMode !== 'legacy'
    const extraHeaders = options?.extraHeaders
    const stdioEnv =
      server.transport === 'stdio' && options?.extraEnv && Object.keys(options.extraEnv).length > 0
        ? { ...process.env, ...options.extraEnv }
        : undefined
    const filteredStdioEnv: Record<string, string> | undefined = stdioEnv
      ? Object.fromEntries(
          Object.entries(stdioEnv).filter(
            (entry): entry is [string, string] => entry[1] !== undefined
          )
        )
      : undefined
    if (server.transport === 'stdio') {
      const stdioOptions: ConstructorParameters<typeof StdioClientTransport>[0] = {
        command: server.command,
        args: server.args,
        cwd: homedir(),
        stderr: 'ignore',
        maxBufferSize: maxBytes
      }
      if (filteredStdioEnv) stdioOptions.env = filteredStdioEnv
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
  ): Promise<string> {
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
    const structuredText =
      result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : ''

    if (result.isError) {
      let rawErrorText = text || structuredText
      for (const secret of this.#secretValues) {
        if (secret.length >= 4 && rawErrorText.includes(secret)) {
          rawErrorText = rawErrorText.replaceAll(secret, '[REDACTED]')
        }
      }
      const redactedDetail = boundUtf8Detail(
        redactErrorSecrets(rawErrorText),
        MAX_ERROR_DETAIL_BYTES
      )
      const envelope = classifyMcpToolError(redactedDetail)
      throw new McpFailure(formatSerfFailureMessage(envelope), {
        envelope,
        isToolError: true
      })
    }

    const output = text || structuredText || 'The MCP tool returned no text.'
    if (Buffer.byteLength(output) <= 64 * 1024) return output
    return (
      new TextDecoder().decode(Buffer.from(output).subarray(0, 64 * 1024 - 64), { stream: true }) +
      '\n[MCP output shortened.]'
    )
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

function isReconnectablePreCallError(
  error: Error | null,
  callerSignal: AbortSignal,
  deadline: AbortSignal
): boolean {
  if (callerSignal.aborted || deadline.aborted) return false
  if (error instanceof McpFailure) return false
  if (error instanceof StreamableHTTPError && [401, 403].includes(error.code ?? 0)) return false
  return true
}

function normalizeMcpError(
  error: Error | null,
  callerSignal: AbortSignal,
  deadline: AbortSignal
): McpFailure {
  if (callerSignal.aborted) {
    return new McpFailure('MCP operation cancelled.', {
      envelope: {
        errorClass: 'unknown',
        retryable: false,
        suggestedAction: 'Do not retry a cancelled operation unless requested.',
        detail: 'MCP operation cancelled.'
      }
    })
  }
  if (deadline.aborted) {
    return new McpFailure('MCP operation timed out. Check the server before retrying.', {
      envelope: {
        errorClass: 'timeout',
        retryable: true,
        suggestedAction:
          'Check for partial effects, narrow the request, or increase server timeout before retrying.',
        detail: 'MCP operation timed out.'
      }
    })
  }
  if (error instanceof McpFailure) return error
  if (error instanceof StreamableHTTPError && [401, 403].includes(error.code ?? 0)) {
    return new McpFailure(
      'MCP server denied access. Check the endpoint and server authentication.',
      {
        envelope: {
          errorClass: 'auth',
          retryable: false,
          suggestedAction: 'Check the endpoint URL and server authentication configuration.',
          detail: 'MCP server denied access.'
        }
      }
    )
  }
  return new McpFailure('MCP connection failed. Check the server and test the connection again.', {
    envelope: {
      errorClass: 'transport',
      retryable: true,
      suggestedAction: 'Check the server and test the connection again before retrying.',
      detail: 'MCP connection failed.'
    }
  })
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

export {
  Connection,
  McpFailure,
  clampMcpTimeoutMs,
  classifyMcpToolError,
  isReconnectablePreCallError,
  normalizeMcpError,
  normalizeMcpToolAnnotations,
  withConnection
}
export type {
  ConnectionOptions,
  McpFailureOptions,
  McpProtocolMode,
  McpSerfErrorClass,
  McpSerfErrorEnvelope,
  WithConnectionOptions
}
