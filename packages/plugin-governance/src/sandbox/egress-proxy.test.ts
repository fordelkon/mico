import { access, stat } from 'node:fs/promises'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import {
  connect as netConnect,
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket
} from 'node:net'
import { dirname } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  classifyBlockedIpAddress,
  createEgressProxy,
  isBlockedIpAddress,
  isDomainAllowed,
  normalizeHostname,
  type EgressProxy,
  type EgressProxyDecision
} from './egress-proxy'

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  return address !== null && Object.prototype.hasOwnProperty.call(address, 'port')
}

function getBoundPort(server: NetServer | HttpServer): number {
  const address = server.address()
  if (!isAddressInfo(address)) {
    throw new Error('Expected ephemeral TCP server to bind an AddressInfo port.')
  }
  return address.port
}

async function startTcpEchoServer(): Promise<{
  port: number
  close: () => Promise<void>
}> {
  const sockets = new Set<Socket>()
  const server = createNetServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('data', (chunk: Buffer) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  return {
    port: getBoundPort(server),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
  }
}

type CapturedUpstreamHttpRequest = {
  method: string
  url: string
  hostHeader: string | undefined
  hasProxyAuth: boolean
  body: string
}

async function startHttpEchoServer(): Promise<{
  port: number
  requests: CapturedUpstreamHttpRequest[]
  close: () => Promise<void>
}> {
  const requests: CapturedUpstreamHttpRequest[] = []
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        hostHeader: req.headers.host,
        hasProxyAuth: req.headers['proxy-authorization'] !== undefined,
        body
      })
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`upstream:${req.method}:${req.url}:${body}`)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  return {
    port: getBoundPort(server),
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function sendRawSocketExchange(
  connectFn: () => Socket,
  rawRequest: string,
  followUpPayload?: string
): Promise<{ statusLine: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connectFn()
    let rawResponse = ''
    let headerParsed = false
    let statusLine = ''
    let body = ''

    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(rawRequest)
    })
    socket.on('data', (chunk: Buffer) => {
      rawResponse += chunk.toString('utf8')
      if (!headerParsed) {
        const headerEnd = rawResponse.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        headerParsed = true
        const headerBlock = rawResponse.slice(0, headerEnd)
        statusLine = headerBlock.split('\r\n')[0] ?? ''
        body = rawResponse.slice(headerEnd + 4)
        if (followUpPayload !== undefined && statusLine.includes('200')) {
          socket.write(followUpPayload)
          return
        }
        socket.end()
      } else {
        body += chunk.toString('utf8')
        if (followUpPayload !== undefined && body.includes(followUpPayload)) {
          socket.end()
        }
      }
    })
    socket.once('close', () => {
      resolve({ statusLine, body })
    })
  })
}

function buildSocks5DomainRequest(domain: string, port: number): Buffer {
  const domainBuf = Buffer.from(domain, 'utf8')
  const packet = Buffer.alloc(4 + 1 + domainBuf.length + 2)
  packet[0] = 0x05
  packet[1] = 0x01
  packet[2] = 0x00
  packet[3] = 0x03
  packet[4] = domainBuf.length
  domainBuf.copy(packet, 5)
  packet.writeUInt16BE(port, 5 + domainBuf.length)
  return packet
}

function buildSocks5Ipv4Request(
  octets: readonly [number, number, number, number],
  port: number
): Buffer {
  const packet = Buffer.alloc(10)
  packet[0] = 0x05
  packet[1] = 0x01
  packet[2] = 0x00
  packet[3] = 0x01
  packet[4] = octets[0]
  packet[5] = octets[1]
  packet[6] = octets[2]
  packet[7] = octets[3]
  packet.writeUInt16BE(port, 8)
  return packet
}

function buildSocks5Ipv6Request(bytes: readonly number[], port: number): Buffer {
  const packet = Buffer.alloc(22)
  packet[0] = 0x05
  packet[1] = 0x01
  packet[2] = 0x00
  packet[3] = 0x04
  for (let i = 0; i < 16; i += 1) {
    packet[4 + i] = bytes[i] ?? 0
  }
  packet.writeUInt16BE(port, 20)
  return packet
}

function runSocks5Exchange(
  port: number,
  requestPacket: Buffer,
  payload?: string
): Promise<{ authMethod: number; replyCode: number; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1')
    let stage: 'greeting' | 'reply' | 'tunnel' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)
    let authMethod = -1
    let replyCode = -1
    let echoed = ''

    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })
    socket.on('data', (chunk: Buffer) => {
      if (stage === 'tunnel') {
        echoed += chunk.toString('utf8')
        if (payload !== undefined && echoed.includes(payload)) {
          socket.end()
        }
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 'greeting' && buffer.length >= 2) {
        authMethod = buffer[1] ?? -1
        buffer = buffer.subarray(2)
        stage = 'reply'
        socket.write(requestPacket)
      }
      if (stage === 'reply' && buffer.length >= 10) {
        replyCode = buffer[1] ?? -1
        const rest = buffer.subarray(10)
        buffer = Buffer.alloc(0)
        if (replyCode === 0x00 && payload !== undefined) {
          stage = 'tunnel'
          if (rest.length > 0) echoed += rest.toString('utf8')
          socket.write(payload)
        } else {
          socket.end()
        }
      }
    })
    socket.once('close', () => {
      resolve({ authMethod, replyCode, echoed })
    })
  })
}

describe('host egress allowlist proxy', () => {
  const activeClosers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (activeClosers.length > 0) {
      const close = activeClosers.pop()
      await close?.()
    }
  })

  it('user matches domains against allowlist when normalizing hosts, then subdomains pass and invalid hosts fail', () => {
    expect(normalizeHostname('GitHub.COM.')).toBe('github.com')
    expect(normalizeHostname('127.0.0.1')).toBeNull()
    expect(normalizeHostname('::1')).toBeNull()
    expect(normalizeHostname('bad\r\n.example.com')).toBeNull()
    expect(normalizeHostname('')).toBeNull()

    const allowlist = ['github.com', '*.crates.io', '*']
    expect(isDomainAllowed('GitHub.COM', allowlist)).toBe(true)
    expect(isDomainAllowed('github.com.', allowlist)).toBe(true)
    expect(isDomainAllowed('api.github.com', allowlist)).toBe(false)
    expect(isDomainAllowed('static.crates.io', allowlist)).toBe(true)
    expect(isDomainAllowed('a.b.crates.io', allowlist)).toBe(true)
    expect(isDomainAllowed('crates.io', allowlist)).toBe(false)
    expect(isDomainAllowed('evilcrates.io', allowlist)).toBe(false)
    expect(isDomainAllowed('anything-else.org', allowlist)).toBe(false)
  })

  it('user tunnels via HTTP CONNECT when domain is allowlisted and public, then bidirectional data flows and audit records allow', async () => {
    const echo = await startTcpEchoServer()
    activeClosers.push(echo.close)

    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['api.github.com', '*.crates.io'],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTarget: () => netConnect(echo.port, '127.0.0.1'),
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    expect(proxy.proxyEnv).toEqual({
      HTTP_PROXY: `http://127.0.0.1:${proxy.httpPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxy.httpPort}`,
      ALL_PROXY: `socks5h://127.0.0.1:${proxy.socksPort}`,
      http_proxy: `http://127.0.0.1:${proxy.httpPort}`,
      https_proxy: `http://127.0.0.1:${proxy.httpPort}`,
      all_proxy: `socks5h://127.0.0.1:${proxy.socksPort}`,
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1'
    })

    const response = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n',
      'hello-connect'
    )
    expect(response.statusLine).toBe('HTTP/1.1 200 Connection Established')
    expect(response.body).toBe('echo:hello-connect')
    expect(decisions).toEqual([
      {
        host: 'api.github.com',
        port: 443,
        protocol: 'http-connect',
        allowed: true,
        reason: 'allowlisted'
      }
    ])
  })

  it('user sends HTTP CONNECT for disallowed domain or raw IP when proxy filters egress, then proxy returns 403 without dialing upstream', async () => {
    let connectCount = 0
    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['api.github.com'],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTarget: () => {
        connectCount += 1
        return netConnect(1, '127.0.0.1')
      },
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    const deniedDomain = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n'
    )
    const deniedIpv4 = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: 93.184.216.34:443\r\n\r\n'
    )
    const deniedIpv6 = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n\r\n'
    )

    expect(deniedDomain.statusLine).toBe('HTTP/1.1 403 Forbidden')
    expect(deniedIpv4.statusLine).toBe('HTTP/1.1 403 Forbidden')
    expect(deniedIpv6.statusLine).toBe('HTTP/1.1 403 Forbidden')
    expect(connectCount).toBe(0)
    expect(
      decisions.map((d) => ({ host: d.host, allowed: d.allowed, protocol: d.protocol }))
    ).toEqual([
      { host: 'evil.example.com', allowed: false, protocol: 'http-connect' },
      { host: '93.184.216.34', allowed: false, protocol: 'http-connect' },
      { host: '[::1]', allowed: false, protocol: 'http-connect' }
    ])
  })

  it('user sends forward HTTP requests when targeting allowed versus disallowed hosts, then allowed proxies cleanly and disallowed gets 403', async () => {
    const upstream = await startHttpEchoServer()
    activeClosers.push(upstream.close)

    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['registry.npmjs.org'],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTarget: () => netConnect(upstream.port, '127.0.0.1'),
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    const allowed = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://registry.npmjs.org/vitest?v=1 HTTP/1.1\r\nHost: forged.example\r\nProxy-Authorization: Basic secret\r\nConnection: close\r\n\r\n'
    )
    expect(allowed.statusLine).toBe('HTTP/1.1 200 OK')
    expect(allowed.body).toContain('upstream:GET:/vitest?v=1:')
    expect(upstream.requests).toEqual([
      {
        method: 'GET',
        url: '/vitest?v=1',
        hostHeader: 'registry.npmjs.org',
        hasProxyAuth: false,
        body: ''
      }
    ])

    const denied = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://evil.invalid/steal HTTP/1.1\r\nHost: evil.invalid\r\nConnection: close\r\n\r\n'
    )
    expect(denied.statusLine).toBe('HTTP/1.1 403 Forbidden')
    expect(upstream.requests).toHaveLength(1)
    expect(
      decisions.map((d) => ({ host: d.host, protocol: d.protocol, allowed: d.allowed }))
    ).toEqual([
      { host: 'registry.npmjs.org', protocol: 'http', allowed: true },
      { host: 'evil.invalid', protocol: 'http', allowed: false }
    ])
  })

  it('user connects over SOCKS5 with ATYP domainname when host is allowlisted, then tunnel relays payload and records audit allow', async () => {
    const echo = await startTcpEchoServer()
    activeClosers.push(echo.close)

    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['*.crates.io'],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTarget: () => netConnect(echo.port, '127.0.0.1'),
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    const result = await runSocks5Exchange(
      proxy.socksPort,
      buildSocks5DomainRequest('index.crates.io', 443),
      'hello-socks5'
    )
    expect(result.authMethod).toBe(0x00)
    expect(result.replyCode).toBe(0x00)
    expect(result.echoed).toBe('echo:hello-socks5')
    expect(decisions).toEqual([
      {
        host: 'index.crates.io',
        port: 443,
        protocol: 'socks5',
        allowed: true,
        reason: 'allowlisted'
      }
    ])
  })

  it('user connects over SOCKS5 when domain is disallowed or ATYP is raw IPv4 or IPv6, then proxy rejects every bypass without dialing upstream', async () => {
    let connectCount = 0
    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['github.com'],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTarget: () => {
        connectCount += 1
        return netConnect(1, '127.0.0.1')
      },
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    const disallowedDomain = await runSocks5Exchange(
      proxy.socksPort,
      buildSocks5DomainRequest('evil.example.com', 443)
    )
    const rawIpv4 = await runSocks5Exchange(
      proxy.socksPort,
      buildSocks5Ipv4Request([93, 184, 216, 34], 443)
    )
    const rawIpv6 = await runSocks5Exchange(
      proxy.socksPort,
      buildSocks5Ipv6Request(
        [0x26, 0x06, 0x28, 0x00, 0x02, 0x20, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 1],
        443
      )
    )

    expect(disallowedDomain.replyCode).toBe(0x02)
    expect(rawIpv4.replyCode).toBe(0x08)
    expect(rawIpv6.replyCode).toBe(0x08)
    expect(connectCount).toBe(0)
    expect(
      decisions.map((d) => ({ host: d.host, allowed: d.allowed, protocol: d.protocol }))
    ).toEqual([
      { host: 'evil.example.com', allowed: false, protocol: 'socks5' },
      { host: '93.184.216.34', allowed: false, protocol: 'socks5' },
      { host: '2606:2800:220:1:0:0:0:1', allowed: false, protocol: 'socks5' }
    ])
  })

  it('user requests allowlisted domain when host DNS resolves to private loopback metadata CGNAT or ULA IPs, then SSRF guard blocks before dialing', async () => {
    const blockedIps = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.4.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::10.0.0.1'
    ] as const
    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip)).toBe(true)
      expect(classifyBlockedIpAddress(ip)).not.toBeNull()
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false)
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false)

    let connectCount = 0
    let resolvedQueue: Array<{ address: string; family: 4 | 6 }> = []
    const decisions: EgressProxyDecision[] = []
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['rebind.example.com'],
      resolveHost: async () => resolvedQueue,
      connectTarget: () => {
        connectCount += 1
        return netConnect(1, '127.0.0.1')
      },
      onDecision: (decision) => decisions.push(decision)
    })
    activeClosers.push(() => proxy.close())

    // 1. Metadata IP via HTTP CONNECT
    resolvedQueue = [{ address: '169.254.169.254', family: 4 }]
    const connectBlocked = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: rebind.example.com:443\r\n\r\n'
    )
    expect(connectBlocked.statusLine).toBe('HTTP/1.1 403 Forbidden')

    // 2. IPv4-mapped loopback via SOCKS5
    resolvedQueue = [{ address: '::ffff:127.0.0.1', family: 6 }]
    const socksBlocked = await runSocks5Exchange(
      proxy.socksPort,
      buildSocks5DomainRequest('rebind.example.com', 443)
    )
    expect(socksBlocked.replyCode).toBe(0x02)

    // 3. Mixed multi-record DNS (one public + one private RFC 1918) via HTTP forward
    resolvedQueue = [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 }
    ]
    const forwardBlocked = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://rebind.example.com/secret HTTP/1.1\r\nHost: rebind.example.com\r\nConnection: close\r\n\r\n'
    )
    expect(forwardBlocked.statusLine).toBe('HTTP/1.1 403 Forbidden')

    expect(connectCount).toBe(0)
    expect(decisions).toHaveLength(3)
    for (const decision of decisions) {
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toContain('SSRF guard blocked')
    }
  })

  // The Linux sandbox transport needs a filesystem socket and POSIX permissions.
  it.runIf(process.platform !== 'win32')(
    'user runs a Unix socket egress proxy when tunneling CONNECT and closing, then mode is 0600 and temp dir cleans up',
    async () => {
      const echo = await startTcpEchoServer()
      activeClosers.push(echo.close)

      const decisions: EgressProxyDecision[] = []
      const proxy: EgressProxy = await createEgressProxy({
        transport: 'unix',
        allowlistDomains: ['api.github.com'],
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
        connectTarget: () => netConnect(echo.port, '127.0.0.1'),
        onDecision: (decision) => decisions.push(decision)
      })
      activeClosers.push(() => proxy.close())

      expect(proxy.transport).toBe('unix')
      const socketPath = proxy.socketPath
      const socketDir = dirname(socketPath)
      const socketStat = await stat(socketPath)
      expect(socketStat.mode & 0o777).toBe(0o600)

      const allowed = await sendRawSocketExchange(
        () => netConnect(socketPath),
        'CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n',
        'hello-uds'
      )
      expect(allowed.statusLine).toBe('HTTP/1.1 200 Connection Established')
      expect(allowed.body).toBe('echo:hello-uds')

      const denied = await sendRawSocketExchange(
        () => netConnect(socketPath),
        'CONNECT blocked.example.com:443 HTTP/1.1\r\nHost: blocked.example.com:443\r\n\r\n'
      )
      expect(denied.statusLine).toBe('HTTP/1.1 403 Forbidden')

      await proxy.close()
      await proxy.close()

      await expect(access(socketPath)).rejects.toThrow('ENOENT')
      await expect(access(socketDir)).rejects.toThrow('ENOENT')
      expect(decisions.map((d) => ({ host: d.host, allowed: d.allowed }))).toEqual([
        { host: 'api.github.com', allowed: true },
        { host: 'blocked.example.com', allowed: false }
      ])
    }
  )

  it('user leases proxy connections when DNS caching is active, then release closes tunnels', async () => {
    const httpEcho = await startHttpEchoServer()
    activeClosers.push(httpEcho.close)
    const tcpEcho = await startTcpEchoServer()
    activeClosers.push(tcpEcho.close)

    let dnsLookups = 0
    let httpUpstreamConnections = 0
    const proxy = await createEgressProxy({
      transport: 'tcp',
      allowlistDomains: ['api.example.com', 'ssrf.example.com', 'missing.example.com'],
      dnsCacheTtlMs: 15_000,
      resolveHost: async (hostname) => {
        dnsLookups += 1
        if (hostname === 'ssrf.example.com') {
          return [{ address: '169.254.169.254', family: 4 }]
        }
        if (hostname === 'missing.example.com') {
          throw new Error('ENOTFOUND')
        }
        return [{ address: '93.184.216.34', family: 4 }]
      },
      connectTarget: (target) => {
        if (target.port === 443) {
          return netConnect(tcpEcho.port, '127.0.0.1')
        }
        httpUpstreamConnections += 1
        return netConnect(httpEcho.port, '127.0.0.1')
      }
    })
    activeClosers.push(() => proxy.close())

    // 1. Two sequential HTTP forward requests reuse both the SSRF-checked DNS cache AND keep-alive upstream socket.
    const firstHttp = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://api.example.com/one HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n'
    )
    const secondHttp = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://api.example.com/two HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n'
    )
    expect(firstHttp.statusLine).toBe('HTTP/1.1 200 OK')
    expect(secondHttp.statusLine).toBe('HTTP/1.1 200 OK')
    expect(dnsLookups).toBe(1)
    expect(httpUpstreamConnections).toBe(1)

    // 2. Negative DNS errors are cached briefly without dialing, while SSRF IPs are always blocked and never cached as positive hits.
    const firstMissing = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://missing.example.com/ HTTP/1.1\r\nHost: missing.example.com\r\nConnection: close\r\n\r\n'
    )
    const secondMissing = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://missing.example.com/ HTTP/1.1\r\nHost: missing.example.com\r\nConnection: close\r\n\r\n'
    )
    expect(firstMissing.statusLine).toBe('HTTP/1.1 502 Bad Gateway')
    expect(secondMissing.statusLine).toBe('HTTP/1.1 502 Bad Gateway')
    expect(dnsLookups).toBe(2)

    const ssrfAttempt = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://ssrf.example.com/ HTTP/1.1\r\nHost: ssrf.example.com\r\nConnection: close\r\n\r\n'
    )
    expect(ssrfAttempt.statusLine).toBe('HTTP/1.1 403 Forbidden')

    // 3. `updatePolicy` dynamically updates allowlisted domains; `acquireLease` tracks and destroys active command sockets on `release()`.
    const leaseDecisions: EgressProxyDecision[] = []
    proxy.updatePolicy({ allowlistDomains: ['leased.example.com'] })
    const deniedOldDomain = await sendRawSocketExchange(
      () => netConnect(proxy.httpPort, '127.0.0.1'),
      'GET http://api.example.com/after-update HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n'
    )
    expect(deniedOldDomain.statusLine).toBe('HTTP/1.1 403 Forbidden')

    const lease = proxy.acquireLease({
      onDecision: (decision) => leaseDecisions.push(decision)
    })
    const tunnelReady = Promise.withResolvers<Socket>()
    const tunnelClosed = Promise.withResolvers<void>()
    const tunnelSocket = netConnect(proxy.httpPort, '127.0.0.1')
    tunnelSocket.once('close', () => tunnelClosed.resolve())
    tunnelSocket.once('connect', () => {
      tunnelSocket.write(
        'CONNECT leased.example.com:443 HTTP/1.1\r\nHost: leased.example.com:443\r\n\r\n'
      )
    })
    let tunnelBanner = ''
    tunnelSocket.on('data', (chunk: Buffer) => {
      tunnelBanner += chunk.toString('utf8')
      if (tunnelBanner.includes('200 Connection Established')) {
        tunnelReady.resolve(tunnelSocket)
      }
    })

    await tunnelReady.promise
    expect(leaseDecisions).toContainEqual(
      expect.objectContaining({ host: 'leased.example.com', allowed: true })
    )

    await lease.release()
    await tunnelClosed.promise
    expect(tunnelSocket.destroyed).toBe(true)
  })
})
