import { type McpDiscovery, type McpSavedServer, type McpServer } from '@shared/ipc/schemas/mcp'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { McpSettings } from './mcp-settings'

const discovery: McpDiscovery = {
  catalogId: '11111111-1111-4111-8111-111111111111',
  name: 'Build service',
  version: '1.0.0',
  tools: [
    { name: 'lookup', description: 'Check build status.' },
    { name: 'deploy', description: 'Deploy a build artifact.' }
  ]
}

const savedServer: McpSavedServer = {
  id: '22222222-2222-4222-8222-222222222222',
  catalogId: discovery.catalogId,
  name: 'Build service',
  enabled: true,
  allowedTools: ['lookup'],
  transport: 'http',
  url: 'https://example.com/mcp',
  discovery
}

const mcpApi = {
  list: vi.fn<() => Promise<McpSavedServer[]>>(),
  discover: vi.fn<(server: McpServer) => Promise<McpDiscovery | undefined>>(),
  save: vi.fn<(server: McpServer) => Promise<McpSavedServer[]>>(),
  remove: vi.fn<(id: string) => Promise<McpSavedServer[]>>()
}

describe('McpSettings', () => {
  beforeEach(() => {
    mcpApi.list.mockReset().mockResolvedValue([])
    mcpApi.discover.mockReset().mockResolvedValue(discovery)
    mcpApi.save.mockReset().mockImplementation(async (server) => [{ ...server, discovery }])
    mcpApi.remove.mockReset().mockResolvedValue([])
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { mcp: mcpApi }
    })
  })

  it('user imports JSON when adding a server, then previews a disabled draft before discovery', async () => {
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(await screen.findByRole('button', { name: 'Import JSON' }))
    const json = screen.getByLabelText('Server configuration JSON')
    await user.click(json)
    await user.paste(
      JSON.stringify({ mcpServers: { Local: { command: 'node', env: { KEY: 'value' } } } })
    )
    await user.click(screen.getByRole('button', { name: 'Preview servers' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Remove headers')
    await user.clear(json)
    await user.paste(
      JSON.stringify({
        mcpServers: {
          Local: { command: 'node', args: ['my server.js'] },
          Remote: { url: 'https://example.com/mcp' }
        }
      })
    )
    await user.click(screen.getByRole('button', { name: 'Preview servers' }))
    await user.click(screen.getByRole('button', { name: 'Review Local' }))
    expect(screen.getByLabelText('Executable')).toHaveValue('node')
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('my server.js')
    expect(mcpApi.discover).not.toHaveBeenCalled()
    expect(mcpApi.save).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))
    expect(mcpApi.discover).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, allowedTools: [] })
    )
  })

  it('user searches when a tool is unselected, then sees its permission without changing access', async () => {
    const user = userEvent.setup()
    mcpApi.list.mockResolvedValue([savedServer])
    render(<McpSettings />)
    const search = await screen.findByRole('textbox', { name: 'Search servers and tools' })
    expect(screen.queryByText('deploy')).not.toBeInTheDocument()

    await user.type(search, 'DEPLOY')
    expect(screen.getByText('deploy')).toBeVisible()
    expect(screen.getByText('Not selected')).toBeVisible()
    expect(screen.queryByText('lookup')).not.toBeInTheDocument()
    await user.clear(search)
    expect(screen.queryByText('deploy')).not.toBeInTheDocument()
    await user.type(search, 'artifact')
    expect(screen.getByText('deploy')).toBeVisible()
    expect(screen.queryByText('lookup')).not.toBeInTheDocument()
    await user.clear(search)

    await user.click(screen.getByRole('button', { name: /Tools for Build service/ }))
    expect(screen.getByText('lookup')).toBeVisible()
    expect(screen.getByText('Selected')).toBeVisible()
    expect(screen.getByText('deploy')).toBeVisible()
    expect(mcpApi.discover).not.toHaveBeenCalled()
    expect(mcpApi.save).not.toHaveBeenCalled()
  })

  it('user refreshes a catalog when a selected tool disappeared, then sees revocations before saving', async () => {
    mcpApi.list.mockResolvedValue([savedServer])
    mcpApi.discover.mockResolvedValue({
      ...discovery,
      catalogId: crypto.randomUUID(),
      tools: discovery.tools.slice(1)
    })
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(await screen.findByRole('button', { name: 'Edit Build service' }))
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))
    expect(await screen.findByText('Removed tools: lookup')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Enable server' })).toBeDisabled()
    expect(mcpApi.save).not.toHaveBeenCalled()
  })

  it('user configures a server with Select all and Toggle when adding one, then it saves enabled', async () => {
    const user = userEvent.setup()
    render(<McpSettings />)

    expect(await screen.findByText('No servers configured')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Add server' }))
    await user.type(screen.getByLabelText('Server name'), 'Build service')
    await user.type(screen.getByLabelText('Server URL'), 'https://example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))

    expect(await screen.findByRole('checkbox', { name: 'lookup' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable server' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByRole('checkbox', { name: 'lookup' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'deploy' })).toBeChecked()

    await user.click(screen.getByRole('switch', { name: 'Enable server' }))
    expect(screen.getByRole('switch', { name: 'Enable server' })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    await user.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(screen.getByRole('checkbox', { name: 'lookup' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable server' })).toHaveAttribute(
      'aria-checked',
      'false'
    )

    await user.click(screen.getByRole('checkbox', { name: 'lookup' }))
    await user.click(screen.getByRole('switch', { name: 'Enable server' }))
    await user.click(screen.getByRole('button', { name: 'Save server' }))

    expect(await screen.findByText('Build service')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Enable Build service' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.queryByText('Disabled')).not.toBeInTheDocument()
  })

  it('user toggles and removes a saved server when confirming in the dialog, then the list clears', async () => {
    const user = userEvent.setup()
    mcpApi.list.mockResolvedValue([savedServer])
    mcpApi.save.mockResolvedValue([{ ...savedServer, enabled: false }])

    render(<McpSettings />)

    const quickToggle = await screen.findByRole('switch', { name: 'Enable Build service' })
    expect(quickToggle).toHaveAttribute('aria-checked', 'true')
    await user.click(quickToggle)

    expect(await screen.findByText('Disabled')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Remove Build service' }))
    const dialog = screen.getByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Remove server' }))

    expect(await screen.findByText('No servers configured')).toBeVisible()
    expect(mcpApi.remove).toHaveBeenCalledWith(savedServer.id)
  })

  it('user rediscovers tools when an earlier selection is unchanged, then kept tools stay selected and enabled', async () => {
    mcpApi.list.mockResolvedValue([savedServer])
    mcpApi.discover.mockResolvedValue({
      ...discovery,
      catalogId: crypto.randomUUID(),
      tools: [...discovery.tools, { name: 'status', description: 'Check live server health.' }]
    })
    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(await screen.findByRole('button', { name: 'Edit Build service' }))
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))

    expect(await screen.findByText('Added tools: status')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'lookup' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable server' })).toBeChecked()
  })

  it('user opens Add server when tools are not discovered yet, then Save server shows a discovery hint', async () => {
    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(await screen.findByRole('button', { name: 'Add server' }))

    expect(screen.getByText('Discover tools first to save')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save server' })).toBeDisabled()
  })
})
