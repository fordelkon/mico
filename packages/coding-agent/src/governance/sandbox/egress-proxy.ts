import { lookup } from 'node:dns/promises'
import { chmod, mkdtemp, rm, unlink } from 'node:fs/promises'
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server as HttpServer,
  type ServerResponse
} from 'node:http'
import {
  connect as netConnect,
  createServer as createNetServer,
  isIP,
  type AddressInfo,
  type NetConnectOpts,
  type Server as NetServer,
  type Socket
} from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type EgressProxyProtocol = 'http-connect' | 'http' | 'socks5'

type EgressProxyDecision = {
  host: string
  port: number
  protocol: EgressProxyProtocol
  allowed: boolean
  reason: string
}

type EgressResolvedAddress = {
  readonly address: string
  readonly family?: number
}

type EgressHostResolver = (hostname: string) => Promise<readonly EgressResolvedAddress[]>

type EgressConnectTarget = {
  readonly host: string
  readonly resolvedAddress: string
  readonly family?: 4 | 6
  readonly port: number
}

type EgressSocketConnector = (target: EgressConnectTarget) => Socket

type EgressProxyCommonOptions = {
  /**
   * Allowed hostnames or strict subdomain wildcards:
   * - Exact domain: `'github.com'` matches `'github.com'` only (case-insensitive).
   * - Wildcard domain: `'*.github.com'` matches strict subdomains (e.g. `'api.github.com'`),
   *   NOT the apex domain `'github.com'` and NOT `'evilgithub.com'`.
   */
  readonly allowlistDomains: readonly string[]
  /** Optional audit callback invoked for every allow/deny decision. */
  readonly onDecision?: (decision: EgressProxyDecision) => void
  /** Injectable host-side DNS resolver. Defaults to `node:dns/promises` `lookup(host, { all: true })`. */
  readonly resolveHost?: EgressHostResolver
  /** Injectable upstream socket connector. Defaults to `net.connect` using the verified resolved IP. */
  readonly connectTarget?: EgressSocketConnector
  /** Timeout (ms) for DNS resolution, SOCKS5 handshake, and upstream TCP connect. Defaults to 10_000. */
  readonly connectTimeoutMs?: number
  /** Idle socket timeout (ms) for active connections. Defaults to 60_000. */
  readonly idleTimeoutMs?: number
  /**
   * Positive TTL (ms) for the bounded SSRF-checked DNS cache (`maxEntries: 256`; negative failure
   * TTL is `Math.min(2_000, dnsCacheTtlMs)`). Defaults to `15_000` when using the default system
   * DNS resolver, or `0` when a custom `resolveHost` callback is injected without an explicit TTL.
   */
  readonly dnsCacheTtlMs?: number
}

type EgressProxyPolicyUpdate = {
  readonly allowlistDomains: readonly string[]
  readonly onDecision?: (decision: EgressProxyDecision) => void
}

type EgressProxyLeaseOptions = {
  readonly onDecision?: (decision: EgressProxyDecision) => void
}

type EgressProxyLease = {
  release(): Promise<void>
}

type TcpEgressProxyOptions = EgressProxyCommonOptions & {
  readonly transport?: 'tcp'
}

type UnixEgressProxyOptions = EgressProxyCommonOptions & {
  readonly transport: 'unix'
}

type EgressProxyOptions = TcpEgressProxyOptions | UnixEgressProxyOptions

type EgressProxyEnv = {
  readonly HTTP_PROXY: string
  readonly HTTPS_PROXY: string
  readonly ALL_PROXY: string
  readonly http_proxy: string
  readonly https_proxy: string
  readonly all_proxy: string
  readonly NO_PROXY: string
  readonly no_proxy: string
}

type TcpEgressProxy = {
  readonly transport: 'tcp'
  readonly httpPort: number
  readonly socksPort: number
  readonly proxyEnv: EgressProxyEnv
  updatePolicy(policy: EgressProxyPolicyUpdate): void
  acquireLease(options?: EgressProxyLeaseOptions): EgressProxyLease
  ref(): void
  unref(): void
  close(): Promise<void>
}

type UnixEgressProxy = {
  readonly transport: 'unix'
  readonly socketPath: string
  updatePolicy(policy: EgressProxyPolicyUpdate): void
  acquireLease(options?: EgressProxyLeaseOptions): EgressProxyLease
  ref(): void
  unref(): void
  close(): Promise<void>
}

type EgressProxy = TcpEgressProxy | UnixEgressProxy

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_POSITIVE_DNS_CACHE_TTL_MS = 15_000
const DEFAULT_NEGATIVE_DNS_CACHE_TTL_MS = 2_000
const MAX_DNS_CACHE_ENTRIES = 256
const MAX_FORWARD_AGENT_SOCKETS = 32
const MAX_FORWARD_AGENT_FREE_SOCKETS = 16
const MAX_SOCKS5_HANDSHAKE_BYTES = 1_024
const MAX_HOSTNAME_LENGTH = 253
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const DECIMAL_PORT_RE = /^[1-9][0-9]{0,4}$/
const DECIMAL_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade'
])

const SOCKS5_VERSION = 0x05
const SOCKS5_AUTH_NONE = 0x00
const SOCKS5_AUTH_NO_ACCEPTABLE = 0xff
const SOCKS5_CMD_CONNECT = 0x01
const SOCKS5_ATYP_IPV4 = 0x01
const SOCKS5_ATYP_DOMAINNAME = 0x03
const SOCKS5_ATYP_IPV6 = 0x04
const SOCKS5_REP_SUCCEEDED = 0x00
const SOCKS5_REP_GENERAL_FAILURE = 0x01
const SOCKS5_REP_NOT_ALLOWED = 0x02
const SOCKS5_REP_HOST_UNREACHABLE = 0x04
const SOCKS5_REP_CONNECTION_REFUSED = 0x05
const SOCKS5_REP_COMMAND_NOT_SUPPORTED = 0x07
const SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED = 0x08

/**
 * Normalizes and validates a DNS hostname for domain-based allowlist matching.
 * Rejects empty strings, control characters, whitespace, raw IP literals, and malformed labels.
 */
function normalizeHostname(rawHost: string): string | null {
  if (rawHost.length === 0 || rawHost.length > MAX_HOSTNAME_LENGTH + 1) return null
  for (let index = 0; index < rawHost.length; index += 1) {
    const code = rawHost.charCodeAt(index)
    if (code <= 0x20 || code >= 0x7f) return null
  }
  const lowered = rawHost.toLowerCase()
  const withoutTrailingDot =
    lowered.endsWith('.') && !lowered.endsWith('..') ? lowered.slice(0, -1) : lowered
  if (withoutTrailingDot.length === 0 || withoutTrailingDot.length > MAX_HOSTNAME_LENGTH) {
    return null
  }
  if (isIP(withoutTrailingDot) !== 0) return null
  const labels = withoutTrailingDot.split('.')
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null
  }
  return withoutTrailingDot
}

type CompiledAllowlistRule =
  | { readonly kind: 'exact'; readonly domain: string }
  | { readonly kind: 'wildcard'; readonly suffix: string }

function compileAllowlist(domains: readonly string[]): readonly CompiledAllowlistRule[] {
  const rules: CompiledAllowlistRule[] = []
  for (const rawPattern of domains) {
    const trimmed = rawPattern.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('*.')) {
      const base = normalizeHostname(trimmed.slice(2))
      if (base !== null) {
        rules.push({ kind: 'wildcard', suffix: `.${base}` })
      }
      continue
    }
    const exact = normalizeHostname(trimmed)
    if (exact !== null) {
      rules.push({ kind: 'exact', domain: exact })
    }
  }
  return rules
}

/**
 * Matches a hostname against normalized domain allowlist entries:
 * - `'example.com'` matches `'example.com'` only (case-insensitive).
 * - `'*.example.com'` matches strict subdomains (e.g. `'api.example.com'`, `'a.b.example.com'`),
 *   and does NOT match the apex domain `'example.com'`.
 */
function isDomainAllowed(rawHost: string, allowlistDomains: readonly string[]): boolean {
  const host = normalizeHostname(rawHost)
  if (host === null) return false
  return matchesCompiledAllowlist(host, compileAllowlist(allowlistDomains))
}

function matchesCompiledAllowlist(
  normalizedHost: string,
  rules: readonly CompiledAllowlistRule[]
): boolean {
  for (const rule of rules) {
    if (rule.kind === 'exact') {
      if (normalizedHost === rule.domain) return true
    } else if (normalizedHost.length > rule.suffix.length && normalizedHost.endsWith(rule.suffix)) {
      return true
    }
  }
  return false
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function classifyBlockedIpv4Octets(
  octets: readonly [number, number, number, number]
): string | null {
  const [a, b, c] = octets
  if (a === 0) return 'unspecified IPv4 range (0.0.0.0/8)'
  if (a === 10) return 'private IPv4 range (10.0.0.0/8)'
  if (a === 100 && b >= 64 && b <= 127) return 'shared CGNAT IPv4 range (100.64.0.0/10)'
  if (a === 127) return 'loopback IPv4 range (127.0.0.0/8)'
  if (a === 169 && b === 254) return 'link-local/metadata IPv4 range (169.254.0.0/16)'
  if (a === 172 && b >= 16 && b <= 31) return 'private IPv4 range (172.16.0.0/12)'
  if (a === 192 && b === 0 && c === 0) return 'IETF reserved IPv4 range (192.0.0.0/24)'
  if (a === 192 && b === 0 && c === 2) return 'documentation IPv4 range (192.0.2.0/24)'
  if (a === 192 && b === 88 && c === 99) return '6to4 relay IPv4 range (192.88.99.0/24)'
  if (a === 192 && b === 168) return 'private IPv4 range (192.168.0.0/16)'
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking IPv4 range (198.18.0.0/15)'
  if (a === 198 && b === 51 && c === 100) return 'documentation IPv4 range (198.51.100.0/24)'
  if (a === 203 && b === 0 && c === 113) return 'documentation IPv4 range (203.0.113.0/24)'
  if (a >= 224 && a <= 239) return 'multicast IPv4 range (224.0.0.0/4)'
  if (a >= 240) return 'reserved/broadcast IPv4 range (240.0.0.0/4)'
  return null
}

type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number]

function parseIpv6Hextets(rawAddress: string): Ipv6Hextets | null {
  const lowered = rawAddress.toLowerCase()
  if (lowered.includes('%')) return null
  const doubleColonParts = lowered.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSegmentList = (segmentText: string): number[] | null => {
    if (segmentText === '') return []
    const tokens = segmentText.split(':')
    const values: number[] = []
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!
      if (token.includes('.')) {
        if (index !== tokens.length - 1) return null
        const octets = parseIpv4Octets(token)
        if (octets === null) return null
        values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
        continue
      }
      if (!HEX_GROUP_RE.test(token)) return null
      values.push(Number.parseInt(token, 16))
    }
    return values
  }

  let groups: number[]
  if (doubleColonParts.length === 1) {
    const parsed = parseSegmentList(doubleColonParts[0]!)
    if (parsed === null || parsed.length !== 8) return null
    groups = parsed
  } else {
    const head = parseSegmentList(doubleColonParts[0]!)
    const tail = parseSegmentList(doubleColonParts[1]!)
    if (head === null || tail === null) return null
    const missing = 8 - (head.length + tail.length)
    if (missing < 1) return null
    groups = [...head, ...Array.from<number>({ length: missing }).fill(0), ...tail]
  }
  return [
    groups[0]!,
    groups[1]!,
    groups[2]!,
    groups[3]!,
    groups[4]!,
    groups[5]!,
    groups[6]!,
    groups[7]!
  ]
}

function hextetsToIpv4Octets(hi: number, lo: number): [number, number, number, number] {
  return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff]
}

/**
 * Returns a human-readable block reason when `rawAddress` falls inside any non-public,
 * loopback, private, link-local, metadata, CGNAT, ULA, multicast, or reserved IP range,
 * or `null` when the address is a globally routable unicast IP.
 */
function classifyBlockedIpAddress(rawAddress: string): string | null {
  const trimmed = rawAddress.trim()
  const family = isIP(trimmed)
  if (family === 4) {
    const octets = parseIpv4Octets(trimmed)
    return octets === null ? 'malformed IPv4 address' : classifyBlockedIpv4Octets(octets)
  }
  if (family === 6) {
    if (trimmed.includes('%')) return 'scoped/link-local IPv6 address'
    const hextets = parseIpv6Hextets(trimmed)
    if (hextets === null) return 'malformed IPv6 address'
    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets
    const allZeroPrefix6 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0
    if (allZeroPrefix6) {
      if (h6 === 0 && h7 === 0) return 'unspecified IPv6 address (::/128)'
      if (h6 === 0 && h7 === 1) return 'loopback IPv6 address (::1/128)'
      return 'deprecated IPv4-compatible IPv6 range (::/96)'
    }
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      const mappedReason = classifyBlockedIpv4Octets(hextetsToIpv4Octets(h6, h7))
      return mappedReason !== null ? `IPv4-mapped ${mappedReason}` : null
    }
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      const translatedReason = classifyBlockedIpv4Octets(hextetsToIpv4Octets(h6, h7))
      return translatedReason !== null ? `IPv4-translated ${translatedReason}` : null
    }
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      const nat64Reason = classifyBlockedIpv4Octets(hextetsToIpv4Octets(h6, h7))
      return nat64Reason !== null ? `NAT64 ${nat64Reason}` : null
    }
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
      return 'private local-use NAT64 IPv6 range (64:ff9b:1::/48)'
    }
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
      return 'discard-only IPv6 range (100::/64)'
    }
    if (h0 === 0x2001 && h1 === 0x0db8) {
      return 'documentation IPv6 range (2001:db8::/32)'
    }
    if (h0 === 0x2002) {
      const sixToFourReason = classifyBlockedIpv4Octets(hextetsToIpv4Octets(h1, h2))
      return sixToFourReason !== null ? `6to4 ${sixToFourReason}` : null
    }
    if ((h0 & 0xfe00) === 0xfc00) return 'unique local IPv6 range (fc00::/7)'
    if ((h0 & 0xffc0) === 0xfe80) return 'link-local IPv6 range (fe80::/10)'
    if ((h0 & 0xffc0) === 0xfec0) return 'deprecated site-local IPv6 range (fec0::/10)'
    if ((h0 & 0xff00) === 0xff00) return 'multicast IPv6 range (ff00::/8)'
    return null
  }
  return 'invalid IP address'
}

function isBlockedIpAddress(rawAddress: string): boolean {
  return classifyBlockedIpAddress(rawAddress) !== null
}

function parsePort(rawPort: string): number | null {
  if (!DECIMAL_PORT_RE.test(rawPort)) return null
  const value = Number(rawPort)
  if (!Number.isInteger(value) || value < 1 || value > 65_535) return null
  return value
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  if (!authority || authority.startsWith('[')) return null
  const colonIndex = authority.lastIndexOf(':')
  if (colonIndex <= 0 || colonIndex === authority.length - 1) return null
  const host = authority.slice(0, colonIndex)
  const port = parsePort(authority.slice(colonIndex + 1))
  if (port === null) return null
  return { host, port }
}

function formatIpv4Buffer(bytes: Buffer): string {
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`
}

function formatIpv6Buffer(bytes: Buffer): string {
  const groups: string[] = []
  for (let offset = 0; offset < 16; offset += 2) {
    groups.push(bytes.readUInt16BE(offset).toString(16))
  }
  return groups.join(':')
}

function buildSocks5Reply(replyCode: number): Buffer {
  return Buffer.from([SOCKS5_VERSION, replyCode, 0x00, SOCKS5_ATYP_IPV4, 0, 0, 0, 0, 0, 0])
}

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  return address !== null && Object.prototype.hasOwnProperty.call(address, 'port')
}

function extractBoundPort(server: NetServer | HttpServer): number {
  const address = server.address()
  if (!isAddressInfo(address)) {
    throw new Error('Egress proxy TCP server failed to bind an ephemeral localhost port.')
  }
  return address.port
}

function sanitizeForwardHeaders(
  headers: IncomingHttpHeaders,
  hostHeader: string
): OutgoingHttpHeaders {
  const connectionTokens = new Set<string>()
  const rawConnection = headers.connection
  if (rawConnection !== undefined) {
    const entries = Array.isArray(rawConnection) ? rawConnection : [rawConnection]
    for (const entry of entries) {
      for (const token of entry.split(',')) {
        const trimmed = token.trim().toLowerCase()
        if (trimmed) connectionTokens.add(trimmed)
      }
    }
  }

  const forwarded: OutgoingHttpHeaders = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lowerKey = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lowerKey) || connectionTokens.has(lowerKey)) continue
    forwarded[key] = value
  }
  forwarded.host = hostHeader
  return forwarded
}

function buildTcpProxyEnv(httpPort: number, socksPort: number): EgressProxyEnv {
  const httpUrl = `http://127.0.0.1:${httpPort}`
  const socksUrl = `socks5h://127.0.0.1:${socksPort}`
  const noProxy = 'localhost,127.0.0.1'
  return {
    HTTP_PROXY: httpUrl,
    HTTPS_PROXY: httpUrl,
    ALL_PROXY: socksUrl,
    http_proxy: httpUrl,
    https_proxy: httpUrl,
    all_proxy: socksUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy
  }
}

type EvaluatedTargetResult =
  | { readonly allowed: true; readonly target: EgressConnectTarget }
  | {
      readonly allowed: false
      readonly reason: string
      readonly kind: 'policy' | 'dns'
    }

async function resolveWithTimeout(
  resolveHost: EgressHostResolver,
  hostname: string,
  timeoutMs: number
): Promise<readonly EgressResolvedAddress[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      resolveHost(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`DNS lookup timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function bridgeTunnelSockets(
  clientSocket: Socket,
  upstreamSocket: Socket,
  idleTimeoutMs: number
): void {
  clientSocket.setTimeout(idleTimeoutMs)
  upstreamSocket.setTimeout(idleTimeoutMs)

  const cleanup = (): void => {
    if (!clientSocket.destroyed) clientSocket.destroy()
    if (!upstreamSocket.destroyed) upstreamSocket.destroy()
  }

  clientSocket.on('timeout', cleanup)
  upstreamSocket.on('timeout', cleanup)
  clientSocket.on('error', cleanup)
  upstreamSocket.on('error', cleanup)
  clientSocket.on('close', () => {
    if (!upstreamSocket.destroyed) upstreamSocket.end()
  })
  upstreamSocket.on('close', () => {
    if (!clientSocket.destroyed) clientSocket.end()
  })

  clientSocket.pipe(upstreamSocket)
  upstreamSocket.pipe(clientSocket)
}

function listenOnTcpLoopback(server: NetServer | HttpServer): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      try {
        resolvePromise(extractBoundPort(server))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
}

function listenOnUnixSocket(server: HttpServer, socketPath: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolvePromise()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
}

function closeServer(server: NetServer | HttpServer): Promise<void> {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise())
  })
}

type DnsCacheEntry =
  | {
      readonly kind: 'positive'
      readonly addresses: readonly EgressResolvedAddress[]
      readonly expiresAt: number
    }
  | {
      readonly kind: 'negative'
      readonly errorMessage: string
      readonly empty: boolean
      readonly expiresAt: number
    }

type ActiveLeaseState = {
  readonly onDecision?: (decision: EgressProxyDecision) => void
  readonly sockets: Set<Socket>
  readonly abortCallbacks: Set<() => void>
}

function formatForwardTargetKey(
  resolvedAddress: string,
  port: number,
  family: 4 | 6 | undefined
): string {
  return `${resolvedAddress}:${port}:${family ?? 0}`
}

class EgressForwardHttpAgent extends HttpAgent {
  readonly #connectTarget: EgressSocketConnector
  readonly #trackPoolSocket: (socket: Socket) => void
  readonly #targetHostByKey: Map<string, string>

  constructor(
    connectTargetFn: EgressSocketConnector,
    trackPoolSocketFn: (socket: Socket) => void,
    targetHostByKey: Map<string, string>,
    timeoutMs: number
  ) {
    super({
      keepAlive: true,
      maxSockets: MAX_FORWARD_AGENT_SOCKETS,
      maxFreeSockets: MAX_FORWARD_AGENT_FREE_SOCKETS,
      timeout: timeoutMs
    })
    this.#connectTarget = connectTargetFn
    this.#trackPoolSocket = trackPoolSocketFn
    this.#targetHostByKey = targetHostByKey
  }

  override createConnection(options: NetConnectOpts): Socket {
    const resolvedAddress =
      'host' in options && options.host !== undefined ? String(options.host) : '127.0.0.1'
    const port = 'port' in options ? Number(options.port) : 80
    const rawFamily = 'family' in options ? options.family : undefined
    const family = rawFamily === 4 || rawFamily === 6 ? rawFamily : undefined
    const host =
      this.#targetHostByKey.get(formatForwardTargetKey(resolvedAddress, port, family)) ??
      resolvedAddress
    const socket = this.#connectTarget({
      host,
      resolvedAddress,
      family,
      port
    })
    this.#trackPoolSocket(socket)
    return socket
  }
}

async function createEgressProxy(options: TcpEgressProxyOptions): Promise<TcpEgressProxy>
async function createEgressProxy(options: UnixEgressProxyOptions): Promise<UnixEgressProxy>
async function createEgressProxy(options: EgressProxyOptions): Promise<EgressProxy>
async function createEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  let compiledAllowlist = compileAllowlist(options.allowlistDomains)
  let baseOnDecision = options.onDecision
  const resolveHost: EgressHostResolver =
    options.resolveHost ?? ((hostname) => lookup(hostname, { all: true, verbatim: true }))
  const connectTarget: EgressSocketConnector =
    options.connectTarget ??
    ((target) =>
      netConnect({
        host: target.resolvedAddress,
        port: target.port,
        family: target.family
      }))
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const positiveDnsTtlMs =
    options.dnsCacheTtlMs !== undefined
      ? Math.max(0, Math.floor(options.dnsCacheTtlMs))
      : options.resolveHost === undefined
        ? DEFAULT_POSITIVE_DNS_CACHE_TTL_MS
        : 0
  const negativeDnsTtlMs = Math.min(DEFAULT_NEGATIVE_DNS_CACHE_TTL_MS, positiveDnsTtlMs)

  const dnsCache = new Map<string, DnsCacheEntry>()
  const inflightDnsLookups = new Map<string, Promise<readonly EgressResolvedAddress[]>>()
  const trackedSockets = new Set<Socket>()
  const activeLeases = new Set<ActiveLeaseState>()
  const socketLeaseOwners = new Map<Socket, Set<ActiveLeaseState>>()
  const targetHostByKey = new Map<string, string>()

  const trackPoolOnlySocket = (socket: Socket): void => {
    trackedSockets.add(socket)
    socket.once('close', () => {
      trackedSockets.delete(socket)
    })
  }

  const trackSocket = (socket: Socket): void => {
    trackedSockets.add(socket)
    if (activeLeases.size > 0) {
      const owners = new Set<ActiveLeaseState>(activeLeases)
      socketLeaseOwners.set(socket, owners)
      for (const lease of owners) {
        lease.sockets.add(socket)
      }
    }
    socket.once('close', () => {
      trackedSockets.delete(socket)
      const owners = socketLeaseOwners.get(socket)
      if (owners !== undefined) {
        socketLeaseOwners.delete(socket)
        for (const lease of owners) {
          lease.sockets.delete(socket)
        }
      }
    })
  }

  const registerLeaseAbort = (abortFn: () => void): (() => void) => {
    if (activeLeases.size === 0) return () => {}
    const owners = [...activeLeases]
    for (const lease of owners) {
      lease.abortCallbacks.add(abortFn)
    }
    return () => {
      for (const lease of owners) {
        lease.abortCallbacks.delete(abortFn)
      }
    }
  }

  const forwardAgent = new EgressForwardHttpAgent(
    connectTarget,
    trackPoolOnlySocket,
    targetHostByKey,
    idleTimeoutMs
  )

  const recordDecision = (decision: EgressProxyDecision): void => {
    const callbacks = new Set<(item: EgressProxyDecision) => void>()
    let hasLeaseCallback = false
    for (const lease of activeLeases) {
      if (lease.onDecision !== undefined) {
        callbacks.add(lease.onDecision)
        hasLeaseCallback = true
      }
    }
    if (!hasLeaseCallback && baseOnDecision !== undefined) {
      callbacks.add(baseOnDecision)
    }
    for (const callback of callbacks) {
      callback(decision)
    }
  }

  const cacheDnsEntry = (hostname: string, entry: DnsCacheEntry): void => {
    dnsCache.delete(hostname)
    if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
      const oldest = dnsCache.keys().next()
      if (!oldest.done) dnsCache.delete(oldest.value)
    }
    dnsCache.set(hostname, entry)
  }

  const resolveHostCached = async (
    normalizedHost: string
  ): Promise<readonly EgressResolvedAddress[]> => {
    if (positiveDnsTtlMs <= 0) {
      return resolveWithTimeout(resolveHost, normalizedHost, connectTimeoutMs)
    }

    const now = performance.now()
    const cached = dnsCache.get(normalizedHost)
    if (cached !== undefined) {
      if (cached.expiresAt <= now) {
        dnsCache.delete(normalizedHost)
      } else {
        dnsCache.delete(normalizedHost)
        dnsCache.set(normalizedHost, cached)
        if (cached.kind === 'negative') {
          if (cached.empty) return []
          throw new Error(cached.errorMessage)
        }
        return cached.addresses
      }
    }

    const existingInflight = inflightDnsLookups.get(normalizedHost)
    if (existingInflight !== undefined) {
      return existingInflight
    }

    const lookupPromise = (async (): Promise<readonly EgressResolvedAddress[]> => {
      try {
        const resolved = await resolveWithTimeout(resolveHost, normalizedHost, connectTimeoutMs)
        if (resolved.length === 0) {
          if (negativeDnsTtlMs > 0) {
            cacheDnsEntry(normalizedHost, {
              kind: 'negative',
              errorMessage: '',
              empty: true,
              expiresAt: performance.now() + negativeDnsTtlMs
            })
          }
          return []
        }
        const hasBlockedAddress = resolved.some(
          (entry) => classifyBlockedIpAddress(entry.address) !== null
        )
        if (!hasBlockedAddress) {
          cacheDnsEntry(normalizedHost, {
            kind: 'positive',
            addresses: [...resolved],
            expiresAt: performance.now() + positiveDnsTtlMs
          })
        }
        return resolved
      } catch (error) {
        if (negativeDnsTtlMs > 0) {
          const message = error instanceof Error ? error.message : String(error)
          cacheDnsEntry(normalizedHost, {
            kind: 'negative',
            errorMessage: message,
            empty: false,
            expiresAt: performance.now() + negativeDnsTtlMs
          })
        }
        throw error
      } finally {
        inflightDnsLookups.delete(normalizedHost)
      }
    })()

    inflightDnsLookups.set(normalizedHost, lookupPromise)
    return lookupPromise
  }

  const evaluateTarget = async (
    rawHost: string,
    port: number,
    protocol: EgressProxyProtocol
  ): Promise<EvaluatedTargetResult> => {
    const normalizedHost = normalizeHostname(rawHost)
    if (normalizedHost === null) {
      const reason =
        isIP(rawHost.replace(/^\[|\]$/g, '')) !== 0
          ? 'Raw IP addresses are not allowed; use an allowlisted domain name'
          : 'Invalid hostname'
      recordDecision({ host: rawHost, port, protocol, allowed: false, reason })
      return { allowed: false, reason, kind: 'policy' }
    }

    if (!matchesCompiledAllowlist(normalizedHost, compiledAllowlist)) {
      const reason = `Domain "${normalizedHost}" is not in the egress allowlist`
      recordDecision({ host: normalizedHost, port, protocol, allowed: false, reason })
      return { allowed: false, reason, kind: 'policy' }
    }

    let resolved: readonly EgressResolvedAddress[]
    try {
      resolved = await resolveHostCached(normalizedHost)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = `Host-side DNS resolution failed for "${normalizedHost}": ${message}`
      recordDecision({ host: normalizedHost, port, protocol, allowed: false, reason })
      return { allowed: false, reason, kind: 'dns' }
    }

    if (resolved.length === 0) {
      const reason = `Host-side DNS resolution returned no addresses for "${normalizedHost}"`
      recordDecision({ host: normalizedHost, port, protocol, allowed: false, reason })
      return { allowed: false, reason, kind: 'dns' }
    }

    // Always enforce SSRF classification on every resolved IP, including positive cache hits.
    for (const entry of resolved) {
      const blockedReason = classifyBlockedIpAddress(entry.address)
      if (blockedReason !== null) {
        dnsCache.delete(normalizedHost)
        const reason = `SSRF guard blocked "${normalizedHost}" (${entry.address}: ${blockedReason})`
        recordDecision({ host: normalizedHost, port, protocol, allowed: false, reason })
        return { allowed: false, reason, kind: 'policy' }
      }
    }

    const chosen = resolved[0]!
    const family = chosen.family === 4 || chosen.family === 6 ? chosen.family : undefined
    recordDecision({ host: normalizedHost, port, protocol, allowed: true, reason: 'allowlisted' })
    return {
      allowed: true,
      target: {
        host: normalizedHost,
        resolvedAddress: chosen.address,
        family,
        port
      }
    }
  }

  const handleHttpForward = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? ''
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      recordDecision({
        host: '',
        port: 0,
        protocol: 'http',
        allowed: false,
        reason: 'Invalid forward proxy URL'
      })
      res.writeHead(400, { connection: 'close' })
      res.end('Bad Request')
      return
    }

    if (parsedUrl.protocol !== 'http:') {
      recordDecision({
        host: parsedUrl.hostname,
        port: 0,
        protocol: 'http',
        allowed: false,
        reason: `Unsupported forward proxy protocol "${parsedUrl.protocol}"`
      })
      res.writeHead(400, { connection: 'close' })
      res.end('Bad Request')
      return
    }

    const port = parsedUrl.port ? parsePort(parsedUrl.port) : 80
    if (port === null) {
      recordDecision({
        host: parsedUrl.hostname,
        port: 0,
        protocol: 'http',
        allowed: false,
        reason: 'Invalid port in forward proxy URL'
      })
      res.writeHead(400, { connection: 'close' })
      res.end('Bad Request')
      return
    }

    const verdict = await evaluateTarget(parsedUrl.hostname, port, 'http')
    if (!verdict.allowed) {
      const status = verdict.kind === 'dns' ? 502 : 403
      res.writeHead(status, { connection: 'close' })
      res.end(verdict.reason)
      return
    }

    if (req.destroyed || res.destroyed) return

    const hostHeader = parsedUrl.port ? `${verdict.target.host}:${port}` : verdict.target.host
    const forwardPath = `${parsedUrl.pathname}${parsedUrl.search}`
    const targetKey = formatForwardTargetKey(
      verdict.target.resolvedAddress,
      verdict.target.port,
      verdict.target.family
    )
    if (targetHostByKey.size >= MAX_DNS_CACHE_ENTRIES && !targetHostByKey.has(targetKey)) {
      const oldestKey = targetHostByKey.keys().next()
      if (!oldestKey.done) targetHostByKey.delete(oldestKey.value)
    }
    targetHostByKey.set(targetKey, verdict.target.host)

    let unregisterLeaseAbort: (() => void) | undefined
    const upstreamReq = httpRequest(
      {
        agent: forwardAgent,
        host: verdict.target.resolvedAddress,
        port: verdict.target.port,
        family: verdict.target.family,
        setHost: false,
        method: req.method ?? 'GET',
        path: forwardPath,
        headers: sanitizeForwardHeaders(req.headers, hostHeader)
      },
      (upstreamRes) => {
        if (res.destroyed) {
          unregisterLeaseAbort?.()
          upstreamRes.destroy()
          return
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
        upstreamRes.once('end', () => {
          unregisterLeaseAbort?.()
        })
        upstreamRes.once('close', () => {
          unregisterLeaseAbort?.()
        })
        upstreamRes.on('error', () => {
          unregisterLeaseAbort?.()
          if (!res.destroyed) res.destroy()
        })
      }
    )

    unregisterLeaseAbort = registerLeaseAbort(() => {
      upstreamReq.destroy()
      if (!res.destroyed) res.destroy()
    })

    upstreamReq.setTimeout(connectTimeoutMs, () => {
      upstreamReq.destroy(new Error('Upstream HTTP request timed out'))
    })
    upstreamReq.on('error', () => {
      unregisterLeaseAbort?.()
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { connection: 'close' })
        res.end('Bad Gateway')
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
    req.on('error', () => {
      unregisterLeaseAbort?.()
      upstreamReq.destroy()
    })
    res.on('close', () => {
      unregisterLeaseAbort?.()
      if (!res.writableEnded) upstreamReq.destroy()
    })

    req.pipe(upstreamReq)
  }

  const handleHttpConnect = (req: IncomingMessage, clientSocket: Socket, head: Buffer): void => {
    trackSocket(clientSocket)
    clientSocket.pause()

    let clientClosed = false
    const onClientClose = (): void => {
      clientClosed = true
    }
    clientSocket.once('close', onClientClose)
    clientSocket.on('error', () => {
      clientClosed = true
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    const parsed = parseConnectAuthority(req.url ?? '')
    if (parsed === null) {
      const rawAuthority = req.url ?? ''
      const rawHost = rawAuthority.startsWith('[')
        ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1)
        : rawAuthority
      recordDecision({
        host: rawHost,
        port: 0,
        protocol: 'http-connect',
        allowed: false,
        reason: rawAuthority.startsWith('[')
          ? 'Raw IPv6 addresses are not allowed; use an allowlisted domain name'
          : 'Invalid CONNECT authority'
      })
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }

    void evaluateTarget(parsed.host, parsed.port, 'http-connect').then((verdict) => {
      if (clientClosed || clientSocket.destroyed) return
      if (!verdict.allowed) {
        const statusLine = verdict.kind === 'dns' ? '502 Bad Gateway' : '403 Forbidden'
        clientSocket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
        return
      }

      const upstream = connectTarget(verdict.target)
      trackSocket(upstream)
      let connected = false

      const connectTimer = setTimeout(() => {
        if (!connected) {
          upstream.destroy(new Error('Upstream CONNECT timed out'))
        }
      }, connectTimeoutMs)
      connectTimer.unref()

      const abortUpstream = (): void => {
        clearTimeout(connectTimer)
        if (!upstream.destroyed) upstream.destroy()
      }
      clientSocket.once('close', abortUpstream)

      upstream.once('connect', () => {
        clearTimeout(connectTimer)
        clientSocket.removeListener('close', abortUpstream)
        clientSocket.removeListener('close', onClientClose)
        if (clientClosed || clientSocket.destroyed) {
          upstream.destroy()
          return
        }
        connected = true
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) {
          upstream.write(head)
        }
        clientSocket.resume()
        bridgeTunnelSockets(clientSocket, upstream, idleTimeoutMs)
      })

      upstream.once('error', () => {
        clearTimeout(connectTimer)
        clientSocket.removeListener('close', abortUpstream)
        if (!connected && !clientClosed && !clientSocket.destroyed) {
          clientSocket.end(
            'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
          )
        }
      })
    })
  }

  const handleSocks5Connection = (clientSocket: Socket): void => {
    trackSocket(clientSocket)
    let state: 'greeting' | 'request' | 'connecting' | 'bridged' | 'closed' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)

    const handshakeTimer = setTimeout(() => {
      if (state === 'greeting' || state === 'request') {
        state = 'closed'
        clientSocket.destroy()
      }
    }, connectTimeoutMs)
    handshakeTimer.unref()

    const failAndEnd = (reply?: Buffer): void => {
      clearTimeout(handshakeTimer)
      state = 'closed'
      clientSocket.removeListener('data', onData)
      if (!clientSocket.destroyed) {
        if (reply !== undefined) {
          clientSocket.end(reply)
        } else {
          clientSocket.destroy()
        }
      }
    }

    clientSocket.on('error', () => {
      clearTimeout(handshakeTimer)
      state = 'closed'
      if (!clientSocket.destroyed) clientSocket.destroy()
    })
    clientSocket.once('close', () => {
      clearTimeout(handshakeTimer)
      state = 'closed'
    })

    const startUpstreamConnect = (host: string, port: number, trailing: Buffer): void => {
      clearTimeout(handshakeTimer)
      state = 'connecting'
      clientSocket.removeListener('data', onData)
      clientSocket.pause()

      void evaluateTarget(host, port, 'socks5').then((verdict) => {
        if (state === 'closed' || clientSocket.destroyed) return
        if (!verdict.allowed) {
          const replyCode =
            verdict.kind === 'dns' ? SOCKS5_REP_HOST_UNREACHABLE : SOCKS5_REP_NOT_ALLOWED
          failAndEnd(buildSocks5Reply(replyCode))
          return
        }

        const upstream = connectTarget(verdict.target)
        trackSocket(upstream)
        let connected = false

        const connectTimer = setTimeout(() => {
          if (!connected) {
            upstream.destroy(new Error('Upstream SOCKS5 connect timed out'))
          }
        }, connectTimeoutMs)
        connectTimer.unref()

        const abortUpstream = (): void => {
          clearTimeout(connectTimer)
          if (!upstream.destroyed) upstream.destroy()
        }
        clientSocket.once('close', abortUpstream)

        upstream.once('connect', () => {
          clearTimeout(connectTimer)
          clientSocket.removeListener('close', abortUpstream)
          if (state === 'closed' || clientSocket.destroyed) {
            upstream.destroy()
            return
          }
          connected = true
          state = 'bridged'
          clientSocket.write(buildSocks5Reply(SOCKS5_REP_SUCCEEDED))
          if (trailing.length > 0) {
            upstream.write(trailing)
          }
          clientSocket.resume()
          bridgeTunnelSockets(clientSocket, upstream, idleTimeoutMs)
        })

        upstream.once('error', () => {
          clearTimeout(connectTimer)
          clientSocket.removeListener('close', abortUpstream)
          if (!connected && state !== 'closed' && !clientSocket.destroyed) {
            failAndEnd(buildSocks5Reply(SOCKS5_REP_CONNECTION_REFUSED))
          }
        })
      })
    }

    const processHandshake = (): void => {
      for (;;) {
        if (state === 'greeting') {
          if (buffer.length < 2) return
          const version = buffer[0]!
          const methodCount = buffer[1]!
          if (version !== SOCKS5_VERSION || methodCount === 0) {
            failAndEnd()
            return
          }
          if (buffer.length < 2 + methodCount) return
          let supportsNoAuth = false
          for (let index = 0; index < methodCount; index += 1) {
            if (buffer[2 + index] === SOCKS5_AUTH_NONE) {
              supportsNoAuth = true
              break
            }
          }
          if (!supportsNoAuth) {
            failAndEnd(Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NO_ACCEPTABLE]))
            return
          }
          buffer = buffer.subarray(2 + methodCount)
          clientSocket.write(Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NONE]))
          state = 'request'
          continue
        }

        if (state === 'request') {
          if (buffer.length < 4) return
          const version = buffer[0]!
          const command = buffer[1]!
          const reserved = buffer[2]!
          const addressType = buffer[3]!
          if (version !== SOCKS5_VERSION || reserved !== 0x00) {
            failAndEnd(buildSocks5Reply(SOCKS5_REP_GENERAL_FAILURE))
            return
          }
          if (command !== SOCKS5_CMD_CONNECT) {
            recordDecision({
              host: '',
              port: 0,
              protocol: 'socks5',
              allowed: false,
              reason: `Unsupported SOCKS5 command 0x${command.toString(16)}`
            })
            failAndEnd(buildSocks5Reply(SOCKS5_REP_COMMAND_NOT_SUPPORTED))
            return
          }

          if (addressType === SOCKS5_ATYP_IPV4) {
            if (buffer.length < 10) return
            const ip = formatIpv4Buffer(buffer.subarray(4, 8))
            const port = buffer.readUInt16BE(8)
            recordDecision({
              host: ip,
              port,
              protocol: 'socks5',
              allowed: false,
              reason: 'SOCKS5 raw IPv4 addresses are rejected; use ATYP=DOMAINNAME (0x03)'
            })
            failAndEnd(buildSocks5Reply(SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED))
            return
          }

          if (addressType === SOCKS5_ATYP_IPV6) {
            if (buffer.length < 22) return
            const ip = formatIpv6Buffer(buffer.subarray(4, 20))
            const port = buffer.readUInt16BE(20)
            recordDecision({
              host: ip,
              port,
              protocol: 'socks5',
              allowed: false,
              reason: 'SOCKS5 raw IPv6 addresses are rejected; use ATYP=DOMAINNAME (0x03)'
            })
            failAndEnd(buildSocks5Reply(SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED))
            return
          }

          if (addressType !== SOCKS5_ATYP_DOMAINNAME) {
            recordDecision({
              host: '',
              port: 0,
              protocol: 'socks5',
              allowed: false,
              reason: `Unsupported SOCKS5 address type 0x${addressType.toString(16)}`
            })
            failAndEnd(buildSocks5Reply(SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED))
            return
          }

          if (buffer.length < 5) return
          const domainLength = buffer[4]!
          const totalLength = 5 + domainLength + 2
          if (buffer.length < totalLength) return

          const domain = buffer.subarray(5, 5 + domainLength).toString('utf8')
          const port = buffer.readUInt16BE(5 + domainLength)
          const trailing = buffer.subarray(totalLength)
          buffer = Buffer.alloc(0)

          if (port < 1 || port > 65_535) {
            recordDecision({
              host: domain,
              port,
              protocol: 'socks5',
              allowed: false,
              reason: 'Invalid SOCKS5 destination port'
            })
            failAndEnd(buildSocks5Reply(SOCKS5_REP_NOT_ALLOWED))
            return
          }

          startUpstreamConnect(domain, port, trailing)
          return
        }

        return
      }
    }

    const onData = (chunk: Buffer): void => {
      if (state !== 'greeting' && state !== 'request') return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_SOCKS5_HANDSHAKE_BYTES) {
        failAndEnd(buildSocks5Reply(SOCKS5_REP_GENERAL_FAILURE))
        return
      }
      processHandshake()
    }

    clientSocket.on('data', onData)
  }

  const httpServer = createHttpServer((req, res) => {
    void handleHttpForward(req, res)
  })
  httpServer.on('connect', handleHttpConnect)
  httpServer.on('connection', (socket) => {
    trackSocket(socket)
  })
  httpServer.on('clientError', (_error, socket) => {
    if (!socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    }
  })

  const updatePolicy = (policy: EgressProxyPolicyUpdate): void => {
    compiledAllowlist = compileAllowlist(policy.allowlistDomains)
    if ('onDecision' in policy) {
      baseOnDecision = policy.onDecision
    }
  }

  const createLeaseManager = (
    refServers: () => void,
    unrefServers: () => void
  ): ((leaseOptions?: EgressProxyLeaseOptions) => EgressProxyLease) => {
    return (leaseOptions?: EgressProxyLeaseOptions): EgressProxyLease => {
      const leaseState: ActiveLeaseState = {
        onDecision: leaseOptions?.onDecision,
        sockets: new Set<Socket>(),
        abortCallbacks: new Set<() => void>()
      }
      if (activeLeases.size === 0) {
        refServers()
      }
      activeLeases.add(leaseState)

      let released = false
      return {
        async release(): Promise<void> {
          if (released) return
          released = true
          activeLeases.delete(leaseState)

          for (const abortFn of leaseState.abortCallbacks) {
            abortFn()
          }
          leaseState.abortCallbacks.clear()

          for (const socket of leaseState.sockets) {
            const owners = socketLeaseOwners.get(socket)
            if (owners !== undefined) {
              owners.delete(leaseState)
              if (owners.size === 0) {
                socketLeaseOwners.delete(socket)
                if (!socket.destroyed) socket.destroy()
              }
            } else if (!socket.destroyed) {
              socket.destroy()
            }
          }
          leaseState.sockets.clear()

          if (activeLeases.size === 0) {
            unrefServers()
          }
        }
      }
    }
  }

  if (options.transport === 'unix') {
    const tempDir = await mkdtemp(join(tmpdir(), 'mico-egress-'))
    const socketPath = join(tempDir, 'egress.sock')
    try {
      await chmod(tempDir, 0o700)
      await listenOnUnixSocket(httpServer, socketPath)
      await chmod(socketPath, 0o600)
    } catch (error) {
      forwardAgent.destroy()
      await closeServer(httpServer).catch(() => {})
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }

    const ref = (): void => {
      httpServer.ref()
    }
    const unref = (): void => {
      httpServer.unref()
    }
    const acquireLease = createLeaseManager(ref, unref)

    let closePromise: Promise<void> | undefined
    return {
      transport: 'unix',
      socketPath,
      updatePolicy,
      acquireLease,
      ref,
      unref,
      close(): Promise<void> {
        closePromise ??= (async () => {
          forwardAgent.destroy()
          for (const socket of trackedSockets) {
            socket.destroy()
          }
          trackedSockets.clear()
          socketLeaseOwners.clear()
          activeLeases.clear()
          dnsCache.clear()
          await closeServer(httpServer)
          await unlink(socketPath).catch(() => {})
          await rm(tempDir, { recursive: true, force: true }).catch(() => {})
        })()
        return closePromise
      }
    }
  }

  const socksServer = createNetServer(handleSocks5Connection)
  let httpPort: number
  let socksPort: number
  try {
    ;[httpPort, socksPort] = await Promise.all([
      listenOnTcpLoopback(httpServer),
      listenOnTcpLoopback(socksServer)
    ])
  } catch (error) {
    forwardAgent.destroy()
    await Promise.all([
      closeServer(httpServer).catch(() => {}),
      closeServer(socksServer).catch(() => {})
    ])
    throw error
  }

  const ref = (): void => {
    httpServer.ref()
    socksServer.ref()
  }
  const unref = (): void => {
    httpServer.unref()
    socksServer.unref()
  }
  const acquireLease = createLeaseManager(ref, unref)

  let closePromise: Promise<void> | undefined
  return {
    transport: 'tcp',
    httpPort,
    socksPort,
    proxyEnv: buildTcpProxyEnv(httpPort, socksPort),
    updatePolicy,
    acquireLease,
    ref,
    unref,
    close(): Promise<void> {
      closePromise ??= (async () => {
        forwardAgent.destroy()
        for (const socket of trackedSockets) {
          socket.destroy()
        }
        trackedSockets.clear()
        socketLeaseOwners.clear()
        activeLeases.clear()
        dnsCache.clear()
        await Promise.all([closeServer(httpServer), closeServer(socksServer)])
      })()
      return closePromise
    }
  }
}

export {
  classifyBlockedIpAddress,
  createEgressProxy,
  isBlockedIpAddress,
  isDomainAllowed,
  normalizeHostname,
  type EgressConnectTarget,
  type EgressHostResolver,
  type EgressProxy,
  type EgressProxyCommonOptions,
  type EgressProxyDecision,
  type EgressProxyEnv,
  type EgressProxyLease,
  type EgressProxyLeaseOptions,
  type EgressProxyOptions,
  type EgressProxyPolicyUpdate,
  type EgressProxyProtocol,
  type EgressResolvedAddress,
  type EgressSocketConnector,
  type TcpEgressProxy,
  type TcpEgressProxyOptions,
  type UnixEgressProxy,
  type UnixEgressProxyOptions
}
