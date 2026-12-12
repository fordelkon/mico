import { once } from 'node:events'
import { createServer } from 'node:http'
import * as z from 'zod'
import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user enables one MCP tool when connecting a server, then only approved arguments reach it', async ({
  app,
  provider
}, testInfo) => {
  test.slow()
  const calls: unknown[] = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const message = z
      .object({
        id: z.union([z.string(), z.number()]).optional(),
        method: z.string(),
        params: z.record(z.string(), z.json()).optional()
      })
      .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (message.id === undefined) {
      response.writeHead(202).end()
      return
    }
    const reply = (result: z.infer<ReturnType<typeof z.json>>): void => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          ...(result ? { result } : { error: { code: -32601, message: 'Unknown method' } })
        })
      )
    }
    if (message.method === 'initialize')
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'Reference', version: '1.0' }
      })
    if (message.method === 'tools/list')
      return reply({
        tools: ['lookup', 'unselected'].map((name) => ({
          name,
          description: 'Check a build number.',
          inputSchema: {
            type: 'object',
            properties: { build: { type: 'string' } },
            required: ['build']
          }
        }))
      })
    if (message.method === 'tools/call') {
      calls.push(message.params)
      return reply({ content: [{ type: 'text', text: 'Build passed.' }] })
    }
    reply(null)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = z.object({ port: z.number() }).parse(server.address())
  const endpoint = `http://127.0.0.1:${port}/mcp`
  try {
    const page = app.window
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'MCP servers', exact: true }).click()
    await page.getByRole('button', { name: 'Add server' }).click()
    await page.getByLabel('Server name').fill('Build service')
    await page.getByLabel('Server URL').fill(endpoint)
    await page.getByRole('button', { name: 'Discover tools' }).click()
    await page.getByRole('checkbox', { name: 'lookup', exact: true }).check()
    await page.getByRole('checkbox', { name: 'Enable server' }).check()
    await page.screenshot({ path: testInfo.outputPath('mcp-settings.png'), scale: 'css' })
    await page.getByRole('button', { name: 'Save server' }).click()
    await expect(page.getByText('Build service', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await selectWorkspace(app)
    provider.enqueue({ type: 'tool', name: 'SearchMcpTools', id: 'catalog', input: {} })
    const found = provider.enqueue({ type: 'text', text: 'Found a build tool.' })
    await composer(page).fill('Find build tools.')
    await page.getByRole('button', { name: 'Send message' }).click()
    const catalog = (await found.received).messages.at(-1)?.content ?? ''
    expect(catalog).not.toContain('unselected')
    const result = z
      .object({ tools: z.array(z.object({ serverId: z.string(), name: z.string() })) })
      .parse(JSON.parse(catalog))
    expect(result.tools.map((tool) => tool.name)).toEqual(['lookup'])
    await waitForReply(page, assistantMessages(page).last())
    for (const [index, decision] of ['Deny', 'Allow once'].entries()) {
      const build = 'build-' + index
      provider.enqueue({
        type: 'tool',
        name: 'CallMcpTool',
        id: build,
        input: {
          serverId: result.tools[0].serverId,
          tool: 'lookup',
          arguments: { build }
        }
      })
      provider.enqueue({ type: 'text', text: 'Checked.' })
      await composer(page).fill('Check ' + build)
      await page.getByRole('button', { name: 'Send message' }).click()
      const approval = page.getByRole('group', { name: 'Approval for CallMcpTool', exact: true })
      await expect(approval).toContainText(endpoint)
      await expect(approval).toContainText('Build service')
      await expect(approval.getByRole('status')).toContainText('lookup')
      await expect(approval.getByLabel('Tool arguments')).not.toContainText('serverId')
      await expect(approval).toContainText(build)
      expect(calls).toEqual([])
      await page.screenshot({ path: testInfo.outputPath('mcp-approval.png'), scale: 'css' })
      await approval.getByRole('button', { name: decision, exact: true }).click()
      await waitForReply(page, assistantMessages(page).last())
    }
    expect(calls).toMatchObject([{ name: 'lookup', arguments: { build: 'build-1' } }])
    expect(provider.requests.at(-1)?.messages.at(-1)?.content).toContain('Build passed.')
    await page.getByRole('button', { name: /MCP tool lookup.*Build service/ }).click()
    await expect(page.getByRole('region', { name: 'MCP tool result' })).toContainText(
      'Build passed.'
    )
    await app.relaunch()
    const restored = app.window
    await restored.getByRole('button', { name: 'Settings', exact: true }).click()
    await restored.getByRole('button', { name: 'MCP servers', exact: true }).click()
    await expect(restored.getByText('Build service', { exact: true })).toBeVisible()
    await restored.getByRole('button', { name: 'Edit Build service' }).click()
    await expect(restored.getByRole('checkbox', { name: 'lookup', exact: true })).toBeChecked()
    await restored.getByRole('checkbox', { name: 'Enable server' }).uncheck()
    await restored.getByRole('button', { name: 'Save server' }).click()
    await expect(restored.getByText('Disabled', { exact: true })).toBeVisible()
    await restored.getByRole('button', { name: 'Edit Build service' }).click()
    await restored.getByLabel('Server URL').fill('http://127.0.0.1:1/mcp')
    await expect(restored.getByRole('button', { name: 'Save server' })).toBeDisabled()
    await expect(restored.getByRole('checkbox', { name: 'lookup', exact: true })).toHaveCount(0)
    await restored.getByRole('button', { name: 'Cancel', exact: true }).click()
    await restored.getByRole('button', { name: 'Remove Build service' }).click()
    await restored.getByRole('button', { name: 'Confirm removal' }).click()
    await expect(restored.getByText('Build service', { exact: true })).toHaveCount(0)
    expect(calls).toHaveLength(1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
