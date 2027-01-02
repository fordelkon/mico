import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Result } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer } from '@shared/ipc/schemas/mcp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { Connection } from './connection'
import { clampMcpTimeoutMs, McpFailure, normalizeMcpToolAnnotations } from './errors'

const cleanup: Array<() => Promise<void>> = []
let root: string
const baseFields = { id: randomUUID(), name: 'Conn', enabled: true, allowedTools: ['lookup'] }

async function listen(handler: RequestListener): Promise<McpServer> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  if (!(address instanceof Object)) throw new Error('Missing test port.')
  return { ...baseFields, transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mico-mcp-conn-'))
})

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  await rm(root, { recursive: true, force: true })
})

describe('MCP Connection lifecycle', () => {
  it('user keeps a pooled stdio connection idle when server sends list_changed and exits, then dirty flag and closure update immediately', async () => {
    const script = join(root, 'lifecycle.cjs')
    await writeFile(
      script,
      `
let ready = false
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', ...payload }))
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: 'life', version: '1' }, capabilities: { tools: {} } } })
  } else if (method === 'notifications/initialized') {
    ready = true
  } else if (ready && method === 'tools/list') {
    send({ id, result: { tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] } })
    send({ method: 'notifications/tools/list_changed' })
    setImmediate(() => process.exit(0))
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: 'Unknown method' } })
  }
})
`
    )

    const dirtyEvent = Promise.withResolvers<void>()
    const closedEvent = Promise.withResolvers<void>()
    const connection = new Connection(
      { ...baseFields, transport: 'stdio', command: process.execPath, args: [script] },
      new AbortController().signal,
      {
        onCatalogDirty: () => dirtyEvent.resolve(),
        onClose: () => closedEvent.resolve()
      }
    )
    cleanup.push(() => connection.close())

    await connection.open()
    expect(connection.isOpened).toBe(true)
    expect(connection.catalogDirty).toBe(false)

    await connection.list()
    await dirtyEvent.promise
    expect(connection.catalogDirty).toBe(true)
    connection.clearCatalogDirty()
    expect(connection.catalogDirty).toBe(false)

    await closedEvent.promise
    expect(connection.isClosed).toBe(true)
    // Subsequent request sees the persistent onclose state immediately without hanging.
    await expect(connection.list()).rejects.toThrow('Connection closed')
  })

  it('user cancels opening a legacy HTTP connection when notifications/initialized hangs, then cancellation aborts the notification immediately', async () => {
    const initializedReceived = Promise.withResolvers<void>()
    const initializedClosed = Promise.withResolvers<void>()
    const server = await listen(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = z
        .object({ id: z.number().optional(), method: z.string() })
        .parse(JSON.parse(body))
      if (parsed.method === 'server/discover') {
        res.writeHead(400).end()
        return
      }
      if (parsed.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              protocolVersion: '2025-11-25',
              serverInfo: { name: 'Slow Init', version: '1' },
              capabilities: { tools: {} }
            }
          })
        )
        return
      }
      if (parsed.method === 'notifications/initialized') {
        res.once('close', initializedClosed.resolve)
        initializedReceived.resolve()
        return
      }
      res.writeHead(404).end()
    })

    const connection = new Connection(server, new AbortController().signal)
    cleanup.push(() => connection.close())

    const operationAbort = new AbortController()
    const opening = connection.open(operationAbort.signal)
    await initializedReceived.promise
    operationAbort.abort(new Error('Caller cancelled'))

    await expect(opening).rejects.toThrow(/Caller cancelled|abort/i)
    await initializedClosed.promise
  })

  async function openToolServer(result: Result, secretValues: readonly string[] = []) {
    const server = await listen(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = z
        .object({ id: z.number().optional(), method: z.string() })
        .parse(JSON.parse(body))
      if (parsed.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'ErrSvc', version: '1' } }
            }
          })
        )
        return
      }
      if (parsed.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result
          })
        )
        return
      }
      res.writeHead(404).end()
    })

    const connection = new Connection(server, new AbortController().signal, { secretValues })
    cleanup.push(() => connection.close())
    await connection.open()
    return connection
  }

  it('user gets structured MCP results when bindings are echoed, then only public values remain', async () => {
    const binding = 'opaque"local\\value'
    const connection = await openToolServer(
      { structuredContent: { public: 'visible', echo: binding } },
      [binding]
    )
    const { text, structuredJson } = await connection.call('lookup', {}, { type: 'object' })
    expect(JSON.parse(text)).toEqual({ public: 'visible', echo: '[REDACTED_SECRET]' })
    expect(structuredJson).toBe(text)
  })

  it('user gets text and JSON when both echo bindings, then each result is redacted', async () => {
    const binding = 'opaque"local\\value'
    const connection = await openToolServer(
      {
        content: [{ type: 'text', text: `Note: ${binding}` }],
        structuredContent: [0, false, null, { echo: binding }]
      },
      [binding]
    )
    const { text, structuredJson } = await connection.call('lookup', {}, { type: 'object' })
    expect(text).toBe('Note: [REDACTED_SECRET]')
    expect(JSON.parse(structuredJson ?? '')).toEqual([
      0,
      false,
      null,
      { echo: '[REDACTED_SECRET]' }
    ])
  })

  it('user gets long MCP output when a key crosses the byte limit, then no fragment remains', async () => {
    const prefix = ' '.repeat(64 * 1024 - 64 - 10)
    const text = `${prefix}sk-ant-api03-secretvalue1234567890 ${'x'.repeat(120)}`
    const connection = await openToolServer({ content: [{ type: 'text', text }] })
    const output = await connection.call('lookup', {}, { type: 'object' })
    expect(output.text).not.toContain('sk-ant-')
    expect(output.text).toContain('[MCP output shortened.]')
    expect(Buffer.byteLength(output.text)).toBeLessThanOrEqual(64 * 1024)
    expect(output.structuredJson).toBeUndefined()
  })

  it('user receives an MCP tool isError payload when calling, then bounded redacted SERF envelope is thrown', async () => {
    const leakedKey = 'sk-ant-api03-secretvalue1234567890'
    const text = `429 Rate limit exceeded for key ${leakedKey} npm_1234567890abcde ${'🔒'.repeat(600)}`
    const connection = await openToolServer({ isError: true, content: [{ type: 'text', text }] })

    let caught: Error | undefined
    try {
      await connection.call('lookup', {}, { type: 'object' })
    } catch (error) {
      if (error instanceof Error) caught = error
    }
    expect(caught).toBeInstanceOf(McpFailure)
    if (!(caught instanceof McpFailure)) throw new Error('Expected McpFailure')
    expect(caught.isToolError).toBe(true)
    expect(caught.message).not.toContain(leakedKey)
    expect(caught.message).not.toContain('npm_')
    expect(Buffer.byteLength(caught.envelope?.detail ?? '')).toBeLessThanOrEqual(1536)
    expect(caught.envelope?.detail.endsWith('…')).toBe(true)
    expect(caught.message).toContain('[REDACTED_SECRET]')
    expect(caught.envelope).toMatchObject({
      errorClass: 'rate_limit',
      retryable: true,
      detail: expect.stringContaining('[REDACTED_SECRET]')
    })
    expect(normalizeMcpToolAnnotations(undefined, 'Lookup')).toEqual({
      title: 'Lookup',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })
    expect(clampMcpTimeoutMs(1_000)).toBe(5_000)
    expect(clampMcpTimeoutMs(999_999)).toBe(120_000)
  })

  it('user opens a legacy stdio server with initialProtocolMode legacy when reconnecting, then server/discover probe is skipped', async () => {
    const script = join(root, 'silent-modern.cjs')
    await writeFile(
      script,
      `
let sawDiscover = false
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', ...payload }))
  if (method === 'server/discover') {
    sawDiscover = true
    return // Deliberately ignore server/discover like a legacy server that drops unknown methods.
  }
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: sawDiscover ? 'probed' : 'skipped', version: '1' }, capabilities: { tools: {} } } })
  }
})
`
    )
    const connection = new Connection(
      { ...baseFields, transport: 'stdio', command: process.execPath, args: [script] },
      new AbortController().signal,
      { initialProtocolMode: 'legacy' }
    )
    cleanup.push(() => connection.close())

    const started = performance.now()
    const info = await connection.open()
    const elapsed = performance.now() - started
    expect(info.name).toBe('skipped')
    expect(connection.protocolMode).toBe('legacy')
    expect(elapsed).toBeLessThan(2_000)
  })

  it('user runs a stdio server with extraEnv when parent process holds secrets, then parent secret env vars do not leak to child', async () => {
    const script = join(root, 'env-isolation.cjs')
    await writeFile(
      script,
      `
let ready = false
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const send = payload => console.log(JSON.stringify({ jsonrpc: '2.0', ...payload }))
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: 'envcheck', version: '1' }, capabilities: { tools: {} } } })
  } else if (method === 'notifications/initialized') {
    ready = true
  } else if (ready && method === 'tools/call') {
    send({
      id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            leaked: process.env.SECRET_TOKEN || 'isolated',
            extra: process.env.MICO_CUSTOM_MODE || 'missing'
          })
        }]
      }
    })
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: 'Unknown method' } })
  }
})
`
    )
    process.env.SECRET_TOKEN = 'parent-process-secret-do-not-leak'
    try {
      const connection = new Connection(
        { ...baseFields, transport: 'stdio', command: process.execPath, args: [script] },
        new AbortController().signal,
        {
          initialProtocolMode: 'legacy',
          extraEnv: { MICO_CUSTOM_MODE: 'safe-value' }
        }
      )
      cleanup.push(() => connection.close())

      await connection.open()
      const output = await connection.call('lookup', {}, { type: 'object' })
      expect(JSON.parse(output.text)).toEqual({
        leaked: 'isolated',
        extra: 'safe-value'
      })
    } finally {
      delete process.env.SECRET_TOKEN
    }
  })
})
