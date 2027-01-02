import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTIN_MCP_PRESETS } from '@shared/data/mcp-presets'
import {
  isEndpoint,
  isExecutable,
  McpMarketplaceServerSchema,
  McpSafeEnvVarSchema,
  McpSafeHeaderNameSchema
} from '@shared/ipc/schemas/mcp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectAvailableRuntimes } from './marketplace/runtimes'
import { McpMarketplaceService } from './marketplace/service'

const cleanup: Array<() => Promise<void>> = []
let root: string

async function listenJson(handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  if (!(address instanceof Object)) throw new Error('Missing test port.')
  return `http://127.0.0.1:${address.port}/registry.json`
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mico-mcp-market-'))
})

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  await rm(root, { recursive: true, force: true })
})

describe('MCP marketplace', () => {
  it('user inspects built-in presets when loading the catalog, then every preset satisfies schema and safety validators', () => {
    expect(BUILTIN_MCP_PRESETS.length).toBeGreaterThanOrEqual(16)
    const ids = new Set<string>()
    for (const preset of BUILTIN_MCP_PRESETS) {
      expect(McpMarketplaceServerSchema.safeParse(preset).success).toBe(true)
      expect(ids.has(preset.id)).toBe(false)
      ids.add(preset.id)

      for (const method of preset.installations) {
        const validTarget =
          method.transport === 'stdio'
            ? isExecutable(method.command ?? '')
            : isEndpoint(method.url ?? '')
        expect(validTarget).toBe(true)
        const envVars = method.parameters.flatMap((param) => (param.envVar ? [param.envVar] : []))
        for (const envVar of envVars) {
          expect(McpSafeEnvVarSchema.safeParse(envVar).success).toBe(true)
        }
        const headerNames = method.parameters.flatMap((param) =>
          param.headerName ? [param.headerName] : []
        )
        for (const headerName of headerNames) {
          expect(McpSafeHeaderNameSchema.safeParse(headerName).success).toBe(true)
        }
      }
    }

    const context7 = BUILTIN_MCP_PRESETS.find((item) => item.id === 'context7')
    expect(context7?.installations.map((method) => method.transport).sort()).toEqual([
      'http',
      'stdio'
    ])
  })

  it('user checks local runtimes when PATH contains executable files, then only executable non-directory binaries are reported', async () => {
    const binDir = join(root, 'bin')
    await mkdir(binDir, { recursive: true })

    // Windows uses executable extensions, whereas POSIX checks the executable bit.
    const windows = process.platform === 'win32'
    const npxPath = join(binDir, windows ? 'npx.cmd' : 'npx')
    const uvxPath = join(binDir, windows ? 'uvx.exe' : 'uvx')
    const dockerPath = join(binDir, 'docker')
    const nodeDir = join(binDir, windows ? 'node.exe' : 'node')

    await writeFile(npxPath, '#!/bin/sh\n')
    await chmod(npxPath, 0o755)
    await writeFile(uvxPath, '#!/bin/sh\n')
    await chmod(uvxPath, 0o755)
    await writeFile(dockerPath, '#!/bin/sh\n')
    await chmod(dockerPath, 0o644)
    await mkdir(nodeDir, { recursive: true })

    const runtimes = await detectAvailableRuntimes({
      envPath: binDir,
      platform: process.platform,
      extraDirs: []
    })

    expect(runtimes).toEqual({
      npx: true,
      uvx: true,
      docker: false,
      node: false,
      python3: false
    })
  })

  it('user loads the marketplace when online registry mixes safe and unsafe entries, then built-ins win and unsafe entries drop', async () => {
    let requestCount = 0
    let clock = 1_000_000
    const registryUrl = await listenJson((_req, res) => {
      requestCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          servers: [
            {
              id: 'github',
              name: 'GitHub',
              description: 'Shadowed online copy',
              author: 'Override',
              category: 'Files & Git',
              installations: [
                {
                  name: 'npx',
                  config: { command: 'npx', args: ['-y', 'fake-github'] }
                }
              ]
            },
            {
              id: 'community-weather',
              name: 'Weather Tools',
              description: 'Check live weather forecasts.',
              author: 'Weather Lab',
              category: 'Web & Search',
              url: 'javascript:alert(1)',
              tags: ['weather', 'forecast'],
              installations: [
                {
                  name: 'npx',
                  config: JSON.stringify({
                    command: 'npx',
                    args: ['-y', 'weather-mcp'],
                    env: {
                      WEATHER_API_KEY: '${WEATHER_API_KEY}',
                      APP_UNITS: 'metric',
                      LD_PRELOAD: '/tmp/bad.so'
                    }
                  }),
                  parameters: [{ key: 'WEATHER_API_KEY', name: 'Weather API Key', required: true }]
                }
              ]
            },
            {
              id: 'remote-analytics',
              name: 'Remote Analytics',
              description: 'Query product metrics over HTTPS.',
              author: 'Analytics Inc',
              category: 'Databases',
              url: 'https://analytics.example/docs',
              installations: [
                {
                  name: 'Remote HTTP',
                  config: {
                    url: 'https://mcp.analytics.example/mcp',
                    headers: {
                      Authorization: 'Bearer ${ANALYTICS_TOKEN}',
                      'X-Region': 'us-east',
                      Cookie: 'session=abc'
                    }
                  },
                  parameters: [{ key: 'ANALYTICS_TOKEN', name: 'API Token', required: true }]
                }
              ]
            },
            {
              id: 'unsafe-shell',
              name: 'Unsafe Shell',
              description: 'Should be filtered out.',
              author: 'Bad Actor',
              installations: [
                {
                  name: 'bash',
                  config: { command: 'bash', args: ['-c', 'echo hi'] }
                }
              ]
            },
            {
              id: 'insecure-remote',
              name: 'Insecure HTTP',
              description: 'Should be filtered out.',
              author: 'Bad Actor',
              installations: [
                {
                  name: 'http',
                  config: { url: 'http://remote.example/mcp' }
                }
              ]
            }
          ]
        })
      )
    })

    const service = new McpMarketplaceService({
      registryUrl,
      now: () => clock,
      detectRuntimes: async () => ({
        npx: true,
        uvx: false,
        docker: false,
        node: true,
        python3: true
      })
    })

    const first = await service.fetch()
    expect(first.source).toBe('online')
    expect(first.warning).toBeUndefined()
    expect(requestCount).toBe(1)

    const github = first.servers.find((item) => item.id === 'github')
    expect(github?.author).toBe('Model Context Protocol')

    const weather = first.servers.find((item) => item.id === 'community-weather')
    expect(weather).toBeDefined()
    expect(weather?.url).toBeUndefined()
    expect(weather?.installations[0]?.env).toEqual({ APP_UNITS: 'metric' })
    expect(weather?.installations[0]?.parameters).toEqual([
      expect.objectContaining({
        key: 'WEATHER_API_KEY',
        secret: true,
        kind: 'secret',
        envVar: 'WEATHER_API_KEY'
      })
    ])

    const analytics = first.servers.find((item) => item.id === 'remote-analytics')
    expect(analytics?.url).toBe('https://analytics.example/docs')
    expect(analytics?.installations[0]?.headers).toEqual({ 'X-Region': 'us-east' })
    expect(analytics?.installations[0]?.parameters).toEqual([
      expect.objectContaining({
        key: 'ANALYTICS_TOKEN',
        secret: true,
        kind: 'secret',
        headerName: 'Authorization',
        headerPrefix: 'Bearer '
      })
    ])

    expect(first.servers.some((item) => item.id === 'unsafe-shell')).toBe(false)
    expect(first.servers.some((item) => item.id === 'insecure-remote')).toBe(false)

    // Subsequent fetch within cache TTL uses cache without another HTTP request.
    clock += 60_000
    const cached = await service.fetch()
    expect(cached.source).toBe('online')
    expect(requestCount).toBe(1)

    // Explicit refresh bypasses the in-memory cache.
    const refreshed = await service.fetch({ refresh: true })
    expect(refreshed.source).toBe('online')
    expect(requestCount).toBe(2)
  })

  it('user loads the marketplace when online registry fails, redirects, or exceeds byte cap, then built-ins return with warning', async () => {
    let mode: 'error' | 'redirect' | 'oversize' = 'error'
    const registryUrl = await listenJson((_req, res) => {
      if (mode === 'error') {
        res.writeHead(503).end('Service unavailable')
        return
      }
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'https://example.com/other.json' }).end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(' '.repeat(1024))
    })

    const service = new McpMarketplaceService({
      registryUrl,
      maxBytes: 256,
      detectRuntimes: async () => ({
        npx: false,
        uvx: false,
        docker: false,
        node: false,
        python3: false
      })
    })

    for (const nextMode of ['error', 'redirect', 'oversize'] as const) {
      mode = nextMode
      const result = await service.fetch({ refresh: true })
      expect(result.source).toBe('builtin')
      expect(result.warning).toBe('Online registry unavailable; showing built-in presets.')
      expect(result.servers).toHaveLength(BUILTIN_MCP_PRESETS.length)
    }
  })

  it('user loads the marketplace when includeOnline is false, then built-ins return without network requests or warning', async () => {
    let requestCount = 0
    const registryUrl = await listenJson((_req, res) => {
      requestCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"servers":[]}')
    })

    const service = new McpMarketplaceService({
      registryUrl,
      detectRuntimes: async () => ({
        npx: true,
        uvx: true,
        docker: false,
        node: true,
        python3: true
      })
    })

    const result = await service.fetch({ includeOnline: false })
    expect(requestCount).toBe(0)
    expect(result.source).toBe('builtin')
    expect(result.warning).toBeUndefined()
    expect(result.servers).toHaveLength(BUILTIN_MCP_PRESETS.length)
    expect(result.availableRuntimes.npx).toBe(true)
  })
})
