import { BUILTIN_MCP_PRESETS } from '@shared/data/mcp-presets'
import {
  type McpDiscovery,
  type McpMarketplaceRequest,
  type McpMarketplaceResponse,
  type McpSavedServer,
  type McpServer
} from '@shared/ipc/schemas/mcp'
import type { SecretRequest, SecretView } from '@shared/ipc/schemas/secrets'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { settingsDeepHits } from '../settings-catalog'
import { SettingsMain } from '../settings-main'
import { parseImportedServers } from './import-servers'
import { buildMcpServerDraftFromMethod } from './mcp-install-dialog'
import { McpSettings, buildSanitizedServerJson } from './mcp-settings'

const discovery: McpDiscovery = {
  catalogId: '11111111-1111-4111-8111-111111111111',
  name: 'Build service',
  version: '1.0.0',
  tools: [
    {
      name: 'lookup',
      description: 'Check build status.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSummary: {
        required: ['buildId'],
        properties: [
          { name: 'buildId', type: 'string', description: 'Target build ID', required: true }
        ]
      }
    },
    {
      name: 'deploy',
      description: 'Deploy a build artifact.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
    }
  ]
}

const savedServer: McpSavedServer = {
  id: '22222222-2222-4222-8222-222222222222',
  catalogId: discovery.catalogId,
  name: 'Build service',
  description: 'CI build status and deployments',
  enabled: true,
  allowedTools: ['lookup'],
  transport: 'http',
  url: 'https://example.com/mcp',
  connectionStatus: 'active',
  protocolMode: 'modern',
  discovery
}

const defaultMarketplaceResponse: McpMarketplaceResponse = {
  servers: [...BUILTIN_MCP_PRESETS],
  source: 'builtin',
  fetchedAt: '2026-12-25T00:00:00.000Z',
  availableRuntimes: {
    npx: true,
    uvx: false,
    docker: false,
    node: true,
    python3: true
  }
}

const mcpApi = {
  list: vi.fn<() => Promise<McpSavedServer[]>>(),
  discover:
    vi.fn<(server: McpServer & { requestId?: string }) => Promise<McpDiscovery | undefined>>(),
  cancelDiscovery: vi.fn<(requestId: string) => Promise<void>>(),
  save: vi.fn<(server: McpServer) => Promise<McpSavedServer[]>>(),
  remove: vi.fn<(id: string) => Promise<McpSavedServer[]>>(),
  marketplace: vi.fn<(request?: McpMarketplaceRequest) => Promise<McpMarketplaceResponse>>(),
  disconnect: vi.fn<(id: string) => Promise<McpSavedServer[]>>()
}

const secretsApi = {
  manage: vi.fn<(request: SecretRequest) => Promise<SecretView>>()
}

describe('McpSettings', () => {
  beforeEach(() => {
    mcpApi.list.mockReset().mockResolvedValue([])
    mcpApi.discover.mockReset().mockResolvedValue(discovery)
    mcpApi.cancelDiscovery.mockReset().mockResolvedValue(undefined)
    mcpApi.save.mockReset().mockImplementation(async (server) => [{ ...server, discovery }])
    mcpApi.remove.mockReset().mockResolvedValue([])
    mcpApi.marketplace.mockReset().mockResolvedValue(defaultMarketplaceResponse)
    mcpApi.disconnect
      .mockReset()
      .mockImplementation(async (id) => [{ ...savedServer, id, connectionStatus: 'idle' }])
    secretsApi.manage.mockReset().mockResolvedValue({
      encryptionAvailable: true,
      entries: []
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { mcp: mcpApi, secrets: secretsApi }
    })
  })

  it('user chooses Marketplace in settings search when browsing installed servers, then the marketplace opens', async () => {
    const { rerender } = render(<SettingsMain page="mcp" />)
    await screen.findByRole('button', { name: 'Browse Marketplace' })
    rerender(
      <SettingsMain
        page="mcp"
        target={settingsDeepHits.find((hit) => hit.id === 'mcp-marketplace')}
      />
    )
    const tab = screen.getByRole('tab', { name: 'Marketplace' })
    expect(tab).toHaveAttribute('aria-selected', 'true')
    expect(tab).toHaveFocus()
    expect(await screen.findByLabelText('Search marketplace servers')).toBeVisible()
    expect(mcpApi.marketplace).toHaveBeenCalledOnce()
  })

  it('user imports JSON with credentials and plain env when adding servers, then quarantines secrets and previews disabled drafts', async () => {
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(await screen.findByRole('button', { name: 'Import JSON' }))
    const json = screen.getByLabelText('Server configuration JSON')
    await user.click(json)
    await user.paste(
      JSON.stringify({
        mcpServers: {
          Local: {
            command: 'node',
            args: ['my server.js'],
            env: { GITHUB_TOKEN: 'ghp_1234567890abcdef1234', LOG_LEVEL: 'info' }
          },
          Remote: { url: 'https://example.com/mcp' }
        }
      })
    )
    await user.click(screen.getByRole('button', { name: 'Preview servers' }))
    const quarantineNotice = screen.getByRole('status')
    expect(quarantineNotice).toHaveTextContent('Credentials quarantined for security')
    expect(quarantineNotice).toHaveTextContent('GITHUB_TOKEN')
    await user.click(screen.getByRole('button', { name: 'Review Local' }))
    expect(screen.getByLabelText('Executable')).toHaveValue('node')
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('my server.js')
    expect(screen.getByText(/Reviewing imported server 1 of 2/)).toBeVisible()
    expect(mcpApi.discover).not.toHaveBeenCalled()
    expect(mcpApi.save).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))
    expect(mcpApi.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        allowedTools: [],
        env: { LOG_LEVEL: 'info' }
      })
    )
  })

  it('user parses VS Code and bare server JSON formats when importing, then safe fields preserve and credentials quarantine', () => {
    const vscode = parseImportedServers(
      JSON.stringify({
        servers: {
          Docs: {
            type: 'http',
            url: 'https://docs.example.com/mcp',
            headers: { Authorization: 'Bearer secret-token-1234567890', 'X-Locale': 'en' }
          }
        }
      })
    )
    expect(vscode).toHaveLength(1)
    expect(vscode[0]?.quarantinedSecrets).toEqual(['Authorization'])
    expect(vscode[0]?.server).toMatchObject({
      transport: 'http',
      headers: { 'X-Locale': 'en' }
    })

    const bare = parseImportedServers(
      JSON.stringify({ name: 'Bare', command: 'npx', args: ['-y', '@playwright/mcp'] })
    )
    expect(bare).toHaveLength(1)
    expect(bare[0]?.server.name).toBe('Bare')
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
    expect(screen.getByText('Read-only')).toBeVisible()
    expect(screen.getByText('Destructive')).toBeVisible()
    expect(mcpApi.discover).not.toHaveBeenCalled()
    expect(mcpApi.save).not.toHaveBeenCalled()
  })

  it('user toggles a tool inline and disconnects an active server when viewing Installed, then permissions and status update', async () => {
    const user = userEvent.setup()
    mcpApi.list.mockResolvedValue([savedServer])
    mcpApi.save.mockResolvedValue([{ ...savedServer, allowedTools: ['lookup', 'deploy'] }])
    render(<McpSettings />)

    expect(await screen.findByText('Active')).toBeVisible()
    expect(screen.getByText('Modern')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Tools for Build service/ }))
    await user.click(screen.getByRole('button', { name: /Parameters \(1\)/ }))
    expect(screen.getByText('buildId')).toBeVisible()

    await user.click(screen.getByRole('checkbox', { name: 'Allow deploy on Build service' }))
    expect(mcpApi.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: savedServer.id,
        allowedTools: ['lookup', 'deploy']
      })
    )

    await user.click(screen.getByRole('button', { name: 'Disconnect Build service' }))
    expect(mcpApi.disconnect).toHaveBeenCalledWith(savedServer.id)
    expect(await screen.findByText('Idle')).toBeVisible()
  })

  it('user exports a server as sanitized JSON when secret bindings exist, then placeholders replace secret IDs', () => {
    const secretId = '33333333-3333-4333-8333-333333333333'
    const exported = buildSanitizedServerJson({
      ...savedServer,
      headers: { 'X-Region': 'us-east' },
      secretHeaders: [{ name: 'Authorization', secretId, prefix: 'Bearer ' }]
    })
    expect(exported).not.toContain(secretId)
    expect(exported).toContain('"X-Region": "us-east"')
    expect(exported).toContain('"Authorization": "Bearer ${AUTHORIZATION}"')
  })

  it('user browses Marketplace and completes guided install with an inline secret when adding GitHub, then it installs and switches to Installed', async () => {
    const createdSecretId = '44444444-4444-4444-8444-444444444444'
    secretsApi.manage.mockImplementation(async (request) => {
      if (request.action === 'save') {
        return {
          encryptionAvailable: true,
          entries: [
            {
              id: createdSecretId,
              name: request.name,
              description: request.description,
              hint: '••••abcd',
              updatedAt: 1
            }
          ]
        }
      }
      return { encryptionAvailable: true, entries: [] }
    })

    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(await screen.findByRole('button', { name: 'Browse Marketplace' }))
    expect(mcpApi.marketplace).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Built-in presets')).toBeVisible()
    expect(screen.getByText('GitHub')).toBeVisible()

    const search = screen.getByRole('textbox', { name: 'Search marketplace servers' })
    await user.type(search, 'GitHub')
    await user.click(screen.getByRole('button', { name: 'Install GitHub' }))

    const dialog = await screen.findByRole('dialog')
    const discoverButton = within(dialog).getByRole('button', { name: 'Discover & review tools' })
    expect(discoverButton).toBeDisabled()

    await user.click(within(dialog).getByRole('button', { name: 'New secret' }))
    await user.type(within(dialog).getByLabelText('Secret value'), 'ghp_testtoken1234567890')
    await user.click(within(dialog).getByRole('button', { name: 'Save secret' }))

    expect(secretsApi.manage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'save',
        name: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        value: 'ghp_testtoken1234567890'
      })
    )
    expect(discoverButton).toBeEnabled()

    await user.click(discoverButton)
    expect(mcpApi.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'GitHub',
        transport: 'stdio',
        command: 'npx',
        secretEnv: [{ envVar: 'GITHUB_PERSONAL_ACCESS_TOKEN', secretId: createdSecretId }]
      })
    )

    expect(await within(dialog).findByRole('checkbox', { name: 'lookup' })).toBeVisible()
    await user.click(within(dialog).getByRole('checkbox', { name: 'lookup' }))
    await user.click(within(dialog).getByRole('button', { name: 'Install server' }))

    expect(mcpApi.save).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'GitHub',
        allowedTools: ['lookup'],
        enabled: true
      })
    )
    expect(await screen.findByRole('switch', { name: 'Enable GitHub' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
  })

  it('user builds a preset draft with optional arguments omitted when configuring Git, then empty flag pairs are omitted', () => {
    const gitPreset = BUILTIN_MCP_PRESETS.find((item) => item.id === 'git')
    if (!gitPreset) throw new Error('Missing built-in git preset')
    const omitted = buildMcpServerDraftFromMethod(gitPreset, gitPreset.installations[0], {}, {})
    expect(omitted).toMatchObject({
      ok: true,
      server: { transport: 'stdio', args: ['mcp-server-git'] }
    })
    const provided = buildMcpServerDraftFromMethod(
      gitPreset,
      gitPreset.installations[0],
      { REPO_PATH: '/tmp/repo' },
      {}
    )
    expect(provided).toMatchObject({
      ok: true,
      server: { transport: 'stdio', args: ['mcp-server-git', '--repository', '/tmp/repo'] }
    })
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

  it('user edits plain headers on a discovered server when in editor, then catalog invalidates until rediscovered', async () => {
    mcpApi.list.mockResolvedValue([savedServer])
    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(await screen.findByRole('button', { name: 'Edit Build service' }))
    expect(screen.getByRole('button', { name: 'Save server' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.type(screen.getByLabelText('Plain header name'), 'X-Region')
    await user.type(screen.getByLabelText('Plain header value'), 'us-west')
    await user.click(screen.getByRole('button', { name: 'Add plain header' }))

    expect(screen.getByRole('button', { name: 'Save server' })).toBeDisabled()
    expect(screen.getByText('Discover tools first to save')).toBeVisible()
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

  it('user cancels when discovering tools, then late results cannot replace the draft', async () => {
    const late = Promise.withResolvers<McpDiscovery>()
    mcpApi.discover.mockReturnValueOnce(late.promise)
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(await screen.findByRole('button', { name: 'Add server' }))
    await user.type(screen.getByLabelText('Server name'), 'Service')
    await user.type(screen.getByLabelText('Server URL'), 'https://example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))
    await user.click(screen.getByRole('button', { name: 'Cancel discovery' }))
    const requestId = mcpApi.discover.mock.calls[0][0].requestId
    expect(requestId).toBeTruthy()
    expect(mcpApi.cancelDiscovery).toHaveBeenCalledWith(requestId)
    expect(screen.getByLabelText('Server name')).toHaveValue('Service')
    await user.type(screen.getByLabelText('Server URL'), '/updated')
    await act(async () => {
      late.resolve(discovery)
    })
    expect(screen.getByLabelText('Server URL')).toHaveValue('https://example.com/mcp/updated')
    expect(screen.getByRole('button', { name: 'Save server' })).toBeDisabled()
    expect(mcpApi.save).not.toHaveBeenCalled()
  })

  it('user encounters an IPC error when discovering tools, then cleaned server error message surfaces', async () => {
    mcpApi.discover.mockRejectedValue(
      new Error(
        "Error invoking remote method 'mcp:discover': Error: MCP server denied access. Check the endpoint and server authentication."
      )
    )
    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(await screen.findByRole('button', { name: 'Add server' }))
    await user.type(screen.getByLabelText('Server name'), 'Private API')
    await user.type(screen.getByLabelText('Server URL'), 'https://api.example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Discover tools' }))

    expect(
      await screen.findByText(
        'MCP server denied access. Check the endpoint and server authentication.'
      )
    ).toBeVisible()
  })
})
