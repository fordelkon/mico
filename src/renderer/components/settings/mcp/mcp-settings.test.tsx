import '@testing-library/jest-dom/vitest'

import type { McpDiscovery, McpSavedServer, McpServer } from '@shared/ipc/schemas/mcp'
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

  it('user configures a server with Select all and Toggle when adding one, then it saves enabled', async () => {
    const user = userEvent.setup()
    render(<McpSettings />)

    expect(await screen.findByText('No servers configured')).toBeVisible()
    expect(screen.getByText('0 / 16 servers')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Add server' }))
    await user.type(screen.getByLabelText('Server name'), 'Build service')
    await user.type(screen.getByLabelText('Server URL'), 'https://example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))

    expect(await screen.findByRole('checkbox', { name: 'lookup' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable server' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByRole('checkbox', { name: 'lookup' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'deploy' })).toBeChecked()
    expect(screen.getByText('2 / 32 tools')).toBeVisible()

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
    expect(screen.getByText('Enabled')).toBeVisible()
    expect(screen.getByText('1 / 16 servers')).toBeVisible()
    expect(screen.getByText('1 / 32 tools')).toBeVisible()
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
    await user.click(within(dialog).getByRole('button', { name: 'Confirm removal' }))

    expect(await screen.findByText('No servers configured')).toBeVisible()
    expect(mcpApi.remove).toHaveBeenCalledWith(savedServer.id)
  })
})
