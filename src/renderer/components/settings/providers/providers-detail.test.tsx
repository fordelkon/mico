import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import { createProviderLibraryFixture, stubWindowApi } from '@renderer/test/window-api'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { ProvidersAPI, WindowControlsAPI } from '@shared/ipc/contracts'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ProvidersSettings } from './providers-settings'

const OPENAI_SECRET_ID = '11111111-1111-4111-8111-111111111111'
const CREATED_SECRET_ID = '22222222-2222-4222-8222-222222222222'

function setupProvidersSettings(initial: ProviderLibrary, initialSecrets: SecretEntry[] = []) {
  let library = initial
  let secrets = [...initialSecrets]

  const saveLibrary = vi.fn<ProvidersAPI['saveLibrary']>(async (snapshot) => {
    library = snapshot
    return snapshot
  })
  const addModel = vi.fn<ProvidersAPI['addModel']>(async (req) => {
    const created: ProviderLibrary['models'][number] = {
      id: `${req.provider}:${req.modelId}`,
      provider: req.provider,
      modelId: req.modelId,
      displayName: req.displayName ?? req.modelId,
      parameters: req.parameters,
      capabilities: req.capabilities,
      pricing: req.pricing,
      enabled: false,
      manual: true
    }
    library = { ...library, models: [created, ...library.models] }
    return created
  })
  const manageSecrets = vi.fn<Window['api']['secrets']['manage']>(async (request) => {
    if (request.action === 'save') {
      const entry: SecretEntry = {
        id: CREATED_SECRET_ID,
        name: request.name,
        description: request.description,
        hint: '••••9999',
        updatedAt: Date.now()
      }
      secrets = [...secrets, entry]
    }
    return { encryptionAvailable: true, entries: secrets }
  })

  stubWindowApi({
    providers: {
      addModel,
      discoverModels: vi.fn<ProvidersAPI['discoverModels']>(async () => []),
      getLibrary: vi.fn<ProvidersAPI['getLibrary']>(async () => library),
      saveLibrary,
      syncModels: vi.fn<ProvidersAPI['syncModels']>(async () => undefined),
      testModel: vi.fn<ProvidersAPI['testModel']>(async () => ({ durationMs: 25 }))
    },
    secrets: { manage: manageSecrets },
    windowControls: {
      onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(() => () => undefined)
    }
  })

  render(
    <ProviderLibraryProvider>
      <ProvidersSettings />
    </ProviderLibraryProvider>
  )

  return { addModel, getLibrary: () => library, manageSecrets, saveLibrary }
}

describe('Providers detail and model list UX', () => {
  it('user invalidates an endpoint when fetching models, then the old catalog cannot replace their models', async () => {
    const user = userEvent.setup()
    setupProvidersSettings(createProviderLibraryFixture())
    const pending = Promise.withResolvers<Awaited<ReturnType<ProvidersAPI['discoverModels']>>>()
    const api = window.api.providers
    vi.mocked(api.discoverModels).mockReturnValueOnce(pending.promise)
    await user.click(await screen.findByRole('button', { name: 'Fetch Ollama models' }))
    const url = screen.getByLabelText('Base URL')
    fireEvent.change(url, { target: { value: 'incomplete' } })
    expect(screen.getByRole('button', { name: 'Fetch Ollama models' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Test Ollama model' })).toBeDisabled()
    fireEvent.change(url, { target: { value: 'http://localhost:11434' } })
    await act(async () => pending.resolve([]))
    expect(api.syncModels).not.toHaveBeenCalled()
    expect(screen.getByText('Qwen 3 8B')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    await waitFor(() => expect(api.syncModels).toHaveBeenCalledTimes(1))
  })

  it('user types invalid headers when a test is pending, then only the corrected draft can be tested', async () => {
    const user = userEvent.setup()
    setupProvidersSettings(createProviderLibraryFixture())
    const pending = Promise.withResolvers<Awaited<ReturnType<ProvidersAPI['testModel']>>>()
    const api = window.api.providers
    vi.mocked(api.testModel).mockReturnValueOnce(pending.promise)
    await user.click(await screen.findByRole('button', { name: 'Test Ollama model' }))
    await user.click(screen.getByRole('option', { name: 'Qwen 3 8B' }))
    await user.click(screen.getByRole('button', { name: /Custom headers & secrets/ }))
    const headers = screen.getByLabelText('Custom headers')
    fireEvent.change(headers, { target: { value: '{' } })
    await act(async () => pending.resolve({ durationMs: 12 }))
    expect(screen.queryByText('qwen3:8b ready')).toBeNull()
    expect(screen.getByRole('button', { name: 'Test Ollama model' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Fetch Ollama models' })).toBeDisabled()
    fireEvent.change(headers, { target: { value: '{"X-Test":"new"}' } })
    await user.click(screen.getByRole('button', { name: 'Test Ollama model' }))
    await user.click(screen.getByRole('option', { name: 'Qwen 3 8B' }))
    expect(await screen.findByText('qwen3:8b ready')).toBeVisible()
    expect(vi.mocked(api.testModel).mock.calls.at(-1)?.[0].configuration.headers).toEqual({
      'X-Test': 'new'
    })
  })

  it('user clears Ollama headers when a secret is bound, then no header survives', async () => {
    const user = userEvent.setup()
    const ctx = setupProvidersSettings({
      configurations: [
        {
          provider: 'ollama',
          enabled: true,
          baseUrl: 'http://localhost:11434',
          headers: { 'X-Test': 'test' },
          secretHeaders: [{ name: 'X-Key', secretId: OPENAI_SECRET_ID, prefix: '' }]
        }
      ],
      customProviders: [],
      enabledProviderIds: ['ollama'],
      models: [],
      selectedModelId: null,
      selectedProviderId: 'ollama'
    })
    await user.click(await screen.findByRole('button', { name: 'Clear headers' }))
    await waitFor(() => {
      expect(ctx.getLibrary().configurations[0].headers).toBeUndefined()
      expect(ctx.getLibrary().configurations[0].secretHeaders).toBeUndefined()
    })
  })

  it('user changes protocol when temperature exceeds one, then the previous format stays usable', async () => {
    const user = userEvent.setup()
    setupProvidersSettings({
      configurations: [],
      customProviders: [
        {
          id: 'remote',
          apiFormat: 'openai-compatible',
          icon: 'cloud',
          name: 'Remote',
          baseUrl: 'https://example.com/v1',
          enabled: false,
          headers: {}
        }
      ],
      enabledProviderIds: [],
      models: [
        {
          id: 'entry',
          provider: 'remote',
          modelId: 'fast',
          displayName: 'Fast',
          enabled: true,
          parameters: { temperature: 1.5 }
        }
      ],
      selectedModelId: null,
      selectedProviderId: 'remote'
    })
    await user.click(await screen.findByRole('button', { name: 'API format' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Anthropic Messages' }))
    expect(await screen.findByText(/lower.*temperature/i)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Set Fast as default' })).toBeNull()
  })

  it('user views a known custom provider when editing credentials, then endpoint preview Get API key link and inline new secret work', async () => {
    const user = userEvent.setup()
    const ctx = setupProvidersSettings({
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: false }],
      customProviders: [
        {
          id: 'openai-main',
          name: 'OpenAI',
          apiFormat: 'openai-responses',
          baseUrl: 'https://api.openai.com/v1',
          headers: {},
          icon: 'openai',
          enabled: true
        }
      ],
      enabledProviderIds: ['openai-main'],
      models: [],
      selectedModelId: null,
      selectedProviderId: 'openai-main'
    })

    await screen.findByRole('heading', { level: 2, name: 'OpenAI' })
    expect(screen.getByText('Resolved endpoint: https://api.openai.com/v1/responses')).toBeVisible()
    const keyLink = screen.getByRole('link', { name: 'OpenAI Platform' })
    expect(keyLink).toHaveAttribute('href', 'https://platform.openai.com/api-keys')

    await user.click(screen.getByRole('button', { name: 'Saved secret' }))
    await user.click(screen.getByRole('button', { name: 'New secret' }))
    expect(screen.getByLabelText('New secret name')).toHaveValue('OPENAI_API_KEY')
    await user.type(screen.getByLabelText('New secret value'), 'sk-live-secret-9999')
    await user.click(screen.getByRole('button', { name: 'Save secret' }))

    await waitFor(() =>
      expect(ctx.getLibrary().customProviders[0].apiKeySecretId).toBe(CREATED_SECRET_ID)
    )
  })

  it('user creates a custom provider with a saved secret when opening the add dialog, then the secret binds directly', async () => {
    const user = userEvent.setup()
    const ctx = setupProvidersSettings(
      {
        configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
        customProviders: [],
        enabledProviderIds: ['ollama'],
        models: [],
        selectedModelId: null,
        selectedProviderId: 'ollama'
      },
      [
        {
          id: OPENAI_SECRET_ID,
          name: 'MY_OPENAI_KEY',
          description: '',
          hint: '••••1234',
          updatedAt: Date.now()
        }
      ]
    )

    await screen.findByRole('heading', { level: 2, name: 'Ollama' })
    // Built-in Ollama also offers Add model
    expect(screen.getByRole('button', { name: 'Add Ollama model' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = screen.getByRole('dialog', { name: 'Add custom provider' })
    await user.click(within(dialog).getByRole('button', { name: 'Use OpenAI template' }))
    expect(
      within(dialog).getByText('Resolved endpoint: https://api.openai.com/v1/responses')
    ).toBeVisible()

    await user.click(within(dialog).getByRole('button', { name: 'Saved secret' }))
    await user.click(within(dialog).getByRole('button', { name: 'Saved API key secret' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'MY_OPENAI_KEY' }))
    await user.click(within(dialog).getByRole('button', { name: 'Add provider' }))

    await waitFor(() =>
      expect(ctx.getLibrary().customProviders[0]).toMatchObject({
        name: 'OpenAI',
        apiKeySecretId: OPENAI_SECRET_ID
      })
    )
    expect(ctx.getLibrary().customProviders[0].apiKey).toBeUndefined()
  })

  it('user filters models uses bulk select/invert and sets a default model when managing a list, then state updates cleanly', async () => {
    const user = userEvent.setup()
    const ctx = setupProvidersSettings({
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
      customProviders: [],
      enabledProviderIds: ['ollama'],
      models: [
        {
          id: 'm1',
          provider: 'ollama',
          modelId: 'claude-sonnet',
          displayName: 'Claude Sonnet',
          enabled: true,
          manual: true,
          parameters: { contextWindow: 200_000, temperature: 0.3 },
          capabilities: { reasoning: true, toolCalling: true, vision: true },
          pricing: { inputPerMTok: 3, outputPerMTok: 15 }
        },
        {
          id: 'm2',
          provider: 'ollama',
          modelId: 'llama-plain',
          displayName: 'Llama Plain',
          enabled: false
        }
      ],
      selectedModelId: null,
      selectedProviderId: 'ollama'
    })

    await screen.findByText('Claude Sonnet')
    const modelList = screen.getByLabelText('Ollama fetched models')
    expect(within(modelList).getByText('Manual')).toBeVisible()
    expect(within(modelList).getByText('Tuned')).toBeVisible()
    expect(within(modelList).getByText('$3/$15')).toBeVisible()
    expect(within(modelList).getByLabelText('Supports reasoning')).toBeVisible()
    expect(within(modelList).getByLabelText('Supports tool calling')).toBeVisible()
    expect(within(modelList).getByLabelText('Supports vision')).toBeVisible()

    // Set default on enabled model
    await user.click(screen.getByRole('button', { name: 'Set Claude Sonnet as default' }))
    await waitFor(() => expect(ctx.getLibrary().selectedModelId).toBe('m1'))
    expect(screen.getByText('Default')).toBeVisible()

    // Filter by Vision -> only Claude Sonnet shown
    await user.click(screen.getByRole('button', { name: 'Vision' }))
    expect(screen.getByText('Claude Sonnet')).toBeVisible()
    expect(screen.queryByText('Llama Plain')).not.toBeInTheDocument()

    // Invert only affects visible filtered model (m1 flips off, m2 stays off)
    await user.click(screen.getByRole('button', { name: 'Invert' }))
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Enable Claude Sonnet' })).toHaveAttribute(
        'aria-checked',
        'false'
      )
    )

    // Back to All -> Select all enables both
    await user.click(screen.getByRole('button', { name: 'All' }))
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Enable Claude Sonnet' })).toHaveAttribute(
        'aria-checked',
        'true'
      )
      expect(screen.getByRole('switch', { name: 'Enable Llama Plain' })).toHaveAttribute(
        'aria-checked',
        'true'
      )
    })
  })
})
