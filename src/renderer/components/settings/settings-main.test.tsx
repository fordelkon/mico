import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import { stubWindowApi } from '@renderer/test/window-api'
import type { ProviderLibrary as PersistedProviderLibrary } from '@shared/data/schemas/provider'
import type { PreferencesAPI, ProvidersAPI, WindowControlsAPI } from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { searchSettings, settingsDeepHits } from './settings-catalog'
import { SettingsMain } from './settings-main'

type CustomProvider = PersistedProviderLibrary['customProviders'][number]

const exampleAiCustomProvider: CustomProvider = {
  apiFormat: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  enabled: true,
  headers: {},
  icon: 'cloud',
  id: 'example-ai',
  name: 'Example AI'
}

function renderSettings(): void {
  render(
    <ProviderLibraryProvider>
      <SettingsMain />
    </ProviderLibraryProvider>
  )
}

function mockLibrary(selectedProviderId: string | null): void {
  providerApi.getLibrary.mockResolvedValueOnce({
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434' }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [],
    selectedModelId: null,
    selectedProviderId
  })
}

async function addExampleAiProvider(user: UserEvent): Promise<void> {
  await user.click(await screen.findByRole('button', { name: 'Add provider' }))
  const dialog = screen.getByRole('dialog', { name: 'Add custom provider' })
  await user.type(within(dialog).getByLabelText('Provider name'), 'Example AI')
  await user.type(within(dialog).getByLabelText('Base URL'), 'https://api.example.com/v1')
  await user.click(within(dialog).getByRole('button', { name: 'Add provider' }))
}

async function waitForOllama(): Promise<void> {
  await screen.findByRole('heading', { level: 2, name: 'Ollama' })
}

const providerApi = {
  addModel: vi.fn<ProvidersAPI['addModel']>(),
  discoverModels: vi.fn<ProvidersAPI['discoverModels']>(),
  getLibrary: vi.fn<ProvidersAPI['getLibrary']>(),
  saveLibrary: vi.fn<ProvidersAPI['saveLibrary']>(),
  syncModels: vi.fn<ProvidersAPI['syncModels']>(),
  testModel: vi.fn<ProvidersAPI['testModel']>()
}
const windowControlsApi = {
  onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(() => () => undefined)
}

let persistedLibrary: PersistedProviderLibrary

beforeEach(() => {
  persistedLibrary = {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [],
    selectedModelId: null,
    selectedProviderId: null
  }
  providerApi.addModel.mockReset()
  providerApi.addModel.mockImplementation(
    async ({ displayName, modelId, provider, parameters }) => {
      const saved = {
        displayName: displayName ?? modelId,
        enabled: false,
        id: `${provider}:${modelId}`,
        parameters,
        modelId,
        provider
      }
      if (!persistedLibrary.models.some((model) => model.id === saved.id))
        persistedLibrary = {
          ...persistedLibrary,
          models: [saved, ...persistedLibrary.models]
        }
      return saved
    }
  )
  providerApi.getLibrary.mockReset()
  providerApi.getLibrary.mockImplementation(async () => persistedLibrary)
  providerApi.saveLibrary.mockReset()
  providerApi.saveLibrary.mockImplementation(async (library) => {
    persistedLibrary = library
    return library
  })
  providerApi.discoverModels.mockReset()
  providerApi.discoverModels.mockResolvedValue([
    { modelId: 'granite4.2:3b', displayName: 'granite4.2:3b' }
  ])
  providerApi.testModel.mockReset()
  providerApi.testModel.mockResolvedValue({
    durationMs: 42,
    timeToFirstTokenMs: 18,
    outputTokens: 6,
    tokensPerSecond: 48.5
  })
  providerApi.syncModels.mockReset()
  providerApi.syncModels.mockImplementation(async ({ models, provider }) => {
    const existingModels = persistedLibrary.models.filter((model) => model.provider === provider)
    const discoveredModels = new Map<string, { displayName: string; modelId: string }>(
      models.map((model) => [model.modelId, model])
    )
    persistedLibrary = {
      ...persistedLibrary,
      models: [
        ...existingModels.flatMap((model) => {
          const discovered = discoveredModels.get(model.modelId)
          return discovered ? [{ ...model, displayName: `Saved ${discovered.displayName}` }] : []
        }),
        ...models
          .filter((model) => !existingModels.some(({ modelId }) => modelId === model.modelId))
          .map(({ displayName, modelId }) => ({
            displayName,
            enabled: false,
            id: `${provider}:${modelId}`,
            modelId,
            provider
          }))
      ]
    }
  })
  windowControlsApi.onProviderDraftFlush.mockClear()
  stubWindowApi({ providers: providerApi, windowControls: windowControlsApi })
})

describe('SettingsMain', () => {
  it('user finds Git access when MXC is unavailable, then the switch stays off and fallback is explicit', async () => {
    const preferences = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: {},
      workspace: {}
    })
    stubWindowApi({
      providers: providerApi,
      windowControls: { ...windowControlsApi, platform: 'win32' },
      preferences: { get: async () => preferences, onChange: () => () => undefined },
      systemSettings: {
        manage: async () => ({
          kind: 'about',
          platform: 'win32',
          version: '1',
          electron: '1',
          node: '1',
          chrome: '1',
          bashSandbox: 'none'
        })
      }
    })
    const target = searchSettings('git metadata').deepHits.find(
      (hit) => hit.id === 'permissions-git'
    )
    expect(target).toBeDefined()
    render(
      <ProviderLibraryProvider>
        <SettingsMain page="permissions" target={target} />
      </ProviderLibraryProvider>
    )
    const access = await screen.findByRole('switch', { name: 'Read Git metadata' })
    expect(access).toHaveFocus()
    expect(access).not.toBeChecked()
    expect(await screen.findByText('Running without isolation')).toBeVisible()
    expect(screen.getByText(/Network unrestricted\. Your saved policy/)).toBeVisible()
  })

  it('user searches for NVM when isolation is off on Mac, then tool preferences remain accessible', async () => {
    const preferences = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: { sandbox: { mode: 'none' } },
      workspace: {}
    })
    stubWindowApi({
      providers: providerApi,
      windowControls: { ...windowControlsApi, platform: 'darwin' },
      preferences: { get: async () => preferences, onChange: () => () => undefined },
      systemSettings: {
        manage: async ({ action }) =>
          action === 'toolchains'
            ? {
                kind: 'toolchains',
                installations: [{ name: 'node', bin: '/opt/node/bin', root: '/opt/node' }]
              }
            : {
                kind: 'about',
                platform: 'darwin',
                version: '1',
                electron: '1',
                node: '1',
                chrome: '1',
                bashSandbox: 'seatbelt'
              }
      }
    })
    const target = searchSettings('nvm').deepHits.find(
      (hit) => hit.id === 'permissions-environment'
    )
    expect(target).toBeDefined()
    render(
      <ProviderLibraryProvider>
        <SettingsMain page="permissions" target={target} />
      </ProviderLibraryProvider>
    )
    expect(await screen.findByText('/opt/node/bin')).toBeVisible()
    expect(screen.getByText('Isolation off')).toBeVisible()
    expect(screen.queryByLabelText('Read Git metadata')).toBeNull()
  })

  it('user picks another field when preferences are loading, then only the last field gets focus', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<PreferencesAPI['get']>>>()
    const preferences = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: {},
      workspace: {}
    })
    stubWindowApi({
      providers: providerApi,
      windowControls: windowControlsApi,
      preferences: { get: () => pending.promise, onChange: () => () => undefined }
    })
    const consumed = vi.fn<() => void>()
    const view = (id: string) => (
      <ProviderLibraryProvider>
        <SettingsMain
          page="chat"
          target={settingsDeepHits.find((hit) => hit.id === id)}
          onAnchorConsumed={consumed}
        />
      </ProviderLibraryProvider>
    )
    const { rerender } = render(view('chat-cache-retention'))
    await screen.findByText('Loading compaction settings')
    rerender(view('chat-input-budget'))
    expect(consumed).not.toHaveBeenCalled()
    await act(async () => pending.resolve(preferences))
    const budget = await screen.findByRole('spinbutton', { name: 'Input token limit in tokens' })
    expect(budget).toHaveFocus()
    expect(consumed).toHaveBeenCalledOnce()
    rerender(view('chat-cache-retention'))
    expect(screen.getByRole('button', { name: 'Short' })).toHaveFocus()
  })

  it('user searches for unavailable profiles when delegation is off, then the switch stays off and receives focus', async () => {
    const preferences = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: { research: { enabled: false } },
      workspace: {}
    })
    stubWindowApi({
      providers: providerApi,
      windowControls: windowControlsApi,
      preferences: { get: async () => preferences, onChange: () => () => undefined }
    })
    render(
      <ProviderLibraryProvider>
        <SettingsMain
          page="agents"
          target={settingsDeepHits.find((hit) => hit.id === 'agents-profiles')}
        />
      </ProviderLibraryProvider>
    )
    const toggle = await screen.findByRole('switch', { name: 'Enable delegation' })
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
  })

  it('user edits during a slow save when closing, then the latest field value is persisted', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider],
      selectedProviderId: exampleAiCustomProvider.id
    }
    renderSettings()
    const name = await screen.findByLabelText('Provider name')
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    providerApi.saveLibrary.mockImplementationOnce(async (snapshot) => {
      started.resolve()
      await release.promise
      persistedLibrary = snapshot
      return snapshot
    })
    fireEvent.change(name, { target: { value: 'First edit' } })
    const flush = windowControlsApi.onProviderDraftFlush.mock.calls.at(-1)?.[0]
    if (!flush) throw new Error('The window close listener must be registered.')
    await act(async () => {
      const closing = flush()
      await started.promise
      fireEvent.change(name, { target: { value: 'Latest edit' } })
      release.resolve()
      await closing
    })
    expect(persistedLibrary.customProviders[0].name).toBe('Latest edit')
  })

  it('user retries saving when a provider write fails, then the retained draft is persisted', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider],
      selectedProviderId: exampleAiCustomProvider.id
    }
    renderSettings()
    const name = await screen.findByLabelText('Provider name')
    providerApi.saveLibrary.mockRejectedValueOnce(new Error('Storage unavailable'))
    fireEvent.change(name, { target: { value: 'Retained edit' } })
    const flush = windowControlsApi.onProviderDraftFlush.mock.calls.at(-1)?.[0]
    if (!flush) throw new Error('The window close listener must be registered.')
    await act(async () => {
      await expect(flush()).rejects.toThrow('Storage unavailable')
    })
    expect(persistedLibrary.customProviders[0].name).toBe('Example AI')
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save provider settings')
    fireEvent.click(screen.getByRole('button', { name: 'Retry saving' }))
    await waitFor(() => expect(persistedLibrary.customProviders[0].name).toBe('Retained edit'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user lands on the Appearance page when opening it, then the heading is visible', async () => {
    render(<SettingsMain page="appearance" />)

    expect(await screen.findByRole('heading', { level: 1, name: 'Appearance' })).toBeVisible()
  })

  it('user keeps the library intact when Strict Mode hydrates, then saves never run', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider],
      enabledProviderIds: ['ollama', 'example-ai']
    }

    render(
      <React.StrictMode>
        <ProviderLibraryProvider>
          <SettingsMain />
        </ProviderLibraryProvider>
      </React.StrictMode>
    )

    expect(await screen.findByRole('button', { name: 'Example AI' })).toBeVisible()
    expect(providerApi.saveLibrary).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'nothing is saved', selectedProviderId: null },
    { label: 'the saved selection is gone', selectedProviderId: 'missing-custom-provider' }
  ])(
    'user opens settings when $label, then the first built-in provider is selected',
    async ({ selectedProviderId }) => {
      mockLibrary(selectedProviderId)

      renderSettings()

      expect(await screen.findByRole('heading', { level: 2, name: 'Ollama' })).toBeVisible()
    }
  )

  it('user sees the last provider when returning to settings, then it is restored', async () => {
    const user = userEvent.setup()
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider]
    }
    const { rerender } = render(
      <ProviderLibraryProvider>
        <SettingsMain />
      </ProviderLibraryProvider>
    )

    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Example AI' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Example AI' })).toBeVisible()
    rerender(
      <ProviderLibraryProvider>
        <div />
      </ProviderLibraryProvider>
    )
    rerender(
      <ProviderLibraryProvider>
        <SettingsMain />
      </ProviderLibraryProvider>
    )

    expect(await screen.findByRole('heading', { level: 2, name: 'Example AI' })).toBeVisible()
    expect(screen.queryByRole('heading', { level: 2, name: 'Ollama' })).not.toBeInTheDocument()
  })

  it('user sees provider and model controls when disabled, then fetching reveals them', async () => {
    const user = userEvent.setup()

    renderSettings()

    await waitForOllama()
    expect(screen.getByLabelText('Base URL')).toBeVisible()
    expect(
      screen.queryByRole('searchbox', { name: 'Search Ollama models' })
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))

    expect(await screen.findByRole('searchbox', { name: 'Search Ollama models' })).toBeVisible()
    expect(screen.getByLabelText('Ollama fetched models')).toBeVisible()
  })

  it('user adjusts limits when adding a model, then only a valid window saves and the model starts disabled', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider],
      selectedProviderId: 'example-ai'
    }
    const user = userEvent.setup()
    renderSettings()

    await screen.findByRole('heading', { level: 2, name: 'Example AI' })
    await user.click(screen.getByRole('button', { name: 'Add Example AI model' }))
    const modelId = screen.getByLabelText('Model ID')
    const displayName = screen.getByLabelText('Display name')
    await user.type(modelId, ' manual-model ')
    await user.type(displayName, ' Manual model ')
    await user.click(screen.getByRole('button', { name: 'Context window 8K' }))
    expect(screen.getByLabelText('Context window')).toHaveValue(8192)
    expect(screen.getByText(/6,144 input/)).toBeVisible()
    const maxTokens = screen.getByLabelText('Max output')
    await user.type(maxTokens, '8192')
    await user.click(screen.getByRole('button', { name: 'Add model' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/below the context window/)
    expect(providerApi.addModel).not.toHaveBeenCalled()
    await user.clear(maxTokens)
    await user.type(maxTokens, '512')
    expect(screen.getByText(/7,680 input/)).toBeVisible()
    await user.type(screen.getByLabelText('Temperature'), '0')
    await user.click(screen.getByRole('button', { name: 'Add model' }))

    await waitFor(() =>
      expect(providerApi.addModel).toHaveBeenCalledWith({
        displayName: 'Manual model',
        parameters: { contextWindow: 8192, maxTokens: 512, temperature: 0 },
        modelId: 'manual-model',
        provider: 'example-ai'
      })
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByRole('switch', { name: 'Enable Manual model' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })

  it('user clears a model override when editing, then the default returns without disabling the model', async () => {
    persistedLibrary.models = [
      {
        displayName: 'Local',
        provider: 'ollama',
        enabled: true,
        modelId: 'llama',
        id: 'ollama:llama',
        parameters: { contextWindow: 128000 }
      }
    ]
    const user = userEvent.setup()
    renderSettings()
    await waitForOllama()
    expect(screen.getByText(/128K context/)).toBeVisible()
    const trigger = screen.getByRole('button', { name: 'Edit Local' })
    trigger.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Edit Local')
    await user.keyboard('{Enter}')
    await user.clear(screen.getByLabelText('Context window'))
    await user.click(screen.getByRole('button', { name: 'Save model' }))
    await waitFor(() => expect(screen.queryByText(/128K context/)).not.toBeInTheDocument())
    expect(screen.queryByText(/Provider defaults/)).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    await user.tab()
    await user.tab({ shift: true })
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Edit Local')
    expect(persistedLibrary.models[0].parameters).toBeUndefined()
    expect(persistedLibrary.models[0].enabled).toBe(true)
  })

  it('user keeps enabled models in order when refreshing, then none are disabled', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      models: [
        {
          displayName: 'second-model',
          enabled: true,
          id: 'ollama:second-model',
          modelId: 'second-model',
          provider: 'ollama'
        },
        {
          displayName: 'first-model',
          enabled: true,
          id: 'ollama:first-model',
          modelId: 'first-model',
          provider: 'ollama'
        }
      ]
    }
    providerApi.discoverModels.mockResolvedValue([
      { modelId: 'first-model', displayName: 'First refreshed' },
      { modelId: 'second-model', displayName: 'Second refreshed' }
    ])
    const user = userEvent.setup()

    renderSettings()
    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))

    await waitFor(() => {
      const models = screen
        .getAllByRole('switch')
        .filter((control) =>
          ['Enable Saved First refreshed', 'Enable Saved Second refreshed'].includes(
            control.getAttribute('aria-label') ?? ''
          )
        )
      expect(models.map((control) => control.getAttribute('aria-label'))).toEqual([
        'Enable Saved Second refreshed',
        'Enable Saved First refreshed'
      ])
      expect(models[0]).toHaveAttribute('aria-checked', 'true')
      expect(models[1]).toHaveAttribute('aria-checked', 'true')
    })
  })

  it('user keeps the rail order when enabling a model, then it toggles on in place', async () => {
    const user = userEvent.setup()
    persistedLibrary = {
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
      customProviders: [],
      enabledProviderIds: ['ollama'],
      models: [
        {
          displayName: 'llama3.2',
          enabled: false,
          id: 'ollama-model',
          modelId: 'llama3.2',
          provider: 'ollama'
        }
      ],
      selectedModelId: null,
      selectedProviderId: 'ollama'
    }

    renderSettings()

    await screen.findByRole('heading', { level: 2, name: 'Ollama' })
    await user.click(screen.getByRole('switch', { name: 'Enable llama3.2' }))

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Enable llama3.2' })).toHaveAttribute(
        'aria-checked',
        'true'
      )
      const providerButtons = screen
        .getAllByRole('button')
        .filter((button) => button.getAttribute('aria-label') === 'Ollama')

      expect(providerButtons.map((button) => button.getAttribute('aria-label'))).toEqual(['Ollama'])
    })
  })

  it('user cannot test models when none are fetched, then the control stays disabled', async () => {
    renderSettings()

    await waitForOllama()

    expect(screen.getByRole('button', { name: 'Test Ollama model' })).toBeDisabled()
  })

  it('user filters fetched models when typing in search, then only matches remain', async () => {
    const user = userEvent.setup()
    providerApi.discoverModels.mockResolvedValue([
      { modelId: 'granite4.2:3b', displayName: 'granite4.2:3b' },
      { modelId: 'llama3.2:latest', displayName: 'llama3.2:latest' }
    ])

    renderSettings()
    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    await screen.findByText('granite4.2:3b')
    await user.type(screen.getByRole('searchbox', { name: 'Search Ollama models' }), 'llama')

    expect(screen.getByText('llama3.2:latest')).toBeVisible()
    expect(screen.queryByText('granite4.2:3b')).not.toBeInTheDocument()
  })

  it('user sees the provider error when model fetching fails, then it is displayed', async () => {
    const user = userEvent.setup()
    providerApi.discoverModels.mockRejectedValue(new Error('Ollama is not running.'))

    renderSettings()

    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))

    expect(await screen.findByText('Ollama is not running.')).toBeVisible()
  })

  it('user sees the provider error when a model test fails, then the failure is shown', async () => {
    const user = userEvent.setup()
    providerApi.testModel.mockRejectedValue(new Error('The model is unavailable.'))

    renderSettings()
    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    await screen.findByText('granite4.2:3b')
    await user.click(screen.getByRole('button', { name: 'Test Ollama model' }))
    await user.click(screen.getByRole('option', { name: 'granite4.2:3b' }))

    expect(await screen.findByText('The model is unavailable.')).toBeVisible()
    expect(screen.getByLabelText('Ollama model test failed')).toBeVisible()
  })

  it('user sees the test control when a test runs, then it shows testing and success', async () => {
    const user = userEvent.setup()
    let finishTest:
      | ((value: {
          durationMs: number
          timeToFirstTokenMs?: number
          tokensPerSecond?: number
        }) => void)
      | undefined
    providerApi.testModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishTest = resolve
        })
    )

    renderSettings()
    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    await screen.findByText('granite4.2:3b')
    await user.click(screen.getByRole('button', { name: 'Test Ollama model' }))
    await user.click(screen.getByRole('option', { name: 'granite4.2:3b' }))

    expect(screen.getByLabelText('Testing Ollama model')).toBeVisible()

    finishTest?.({ durationMs: 55, timeToFirstTokenMs: 20, tokensPerSecond: 40 })

    expect(await screen.findByLabelText('Ollama model test succeeded')).toBeVisible()
    expect(screen.getByText('granite4.2:3b ready')).toBeVisible()
    expect(screen.getByText('55 ms')).toBeVisible()
    expect(screen.getByText('20 ms first token')).toBeVisible()
    expect(screen.getByText('40.0 tokens/sec')).toBeVisible()
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://new.example.com' }
    })
    expect(screen.queryByText('granite4.2:3b ready')).toBeNull()
    expect(screen.queryByLabelText('Ollama model test succeeded')).toBeNull()
  })

  it('user switches credential tabs when browsing secrets, then the working key stays until replaced', async () => {
    const user = userEvent.setup()
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [{ ...exampleAiCustomProvider, apiKey: 'active-key' }],
      selectedProviderId: exampleAiCustomProvider.id
    }
    renderSettings()
    await user.click(await screen.findByRole('button', { name: 'Saved secret' }))
    await user.click(screen.getByRole('button', { name: 'Manual key' }))
    expect(screen.getByLabelText('API key (optional)')).toHaveValue('active-key')
    expect(persistedLibrary.customProviders[0].apiKey).toBe('active-key')
  })

  it('user filters the provider rail when entering a name, then matches stay visible', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Search providers' }))
    await user.type(screen.getByRole('searchbox', { name: 'Search providers' }), 'ollama')

    expect(screen.getByRole('button', { name: 'Ollama' })).toBeVisible()
  })

  it('user opens the search when clicking it, then hovering does not reveal it', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.hover(await screen.findByRole('navigation', { name: 'Providers' }))

    expect(screen.queryByRole('searchbox', { name: 'Search providers' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Search providers' }))

    expect(screen.getByRole('searchbox', { hidden: true, name: 'Search providers' })).toBeVisible()
  })

  it('user collapses the rail when its search loses focus, then the search box goes', async () => {
    const user = userEvent.setup()

    renderSettings()

    const rail = await screen.findByRole('navigation', { name: 'Providers' })
    await user.click(screen.getByRole('button', { name: 'Search providers' }))
    await user.unhover(rail)
    await user.click(screen.getByLabelText('Base URL'))

    await waitFor(() => {
      expect(screen.queryByRole('searchbox', { name: 'Search providers' })).not.toBeInTheDocument()
    })
  })

  it('user lands on the new custom provider when adding it, then the dialog closes and its models appear', async () => {
    const user = userEvent.setup()
    renderSettings()

    await addExampleAiProvider(user)

    expect(screen.queryByRole('dialog', { name: 'Add custom provider' })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Example AI' })).toHaveAttribute(
      'aria-current',
      'page'
    )

    await user.click(screen.getByRole('button', { name: 'Fetch Example AI models' }))

    expect(await screen.findByText('granite4.2:3b')).toBeVisible()
  })

  it('user edits a custom provider when opening it, then the API key can be revealed', async () => {
    const user = userEvent.setup()
    renderSettings()

    await addExampleAiProvider(user)

    const apiKey = screen.getByLabelText('API key (optional)')
    expect(apiKey).toHaveAttribute('type', 'password')
    expect(apiKey).toHaveValue('')
    expect(screen.getByRole('button', { name: 'API format' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Custom headers & secrets/ }))
    expect(screen.getByLabelText('Custom headers')).toHaveValue('')

    await user.click(screen.getByRole('button', { name: 'Show API key' }))

    expect(apiKey).toHaveAttribute('type', 'text')
  })

  it('user removes a provider when confirming, then it disappears from the sidebar', async () => {
    const user = userEvent.setup()

    renderSettings()

    await addExampleAiProvider(user)

    await user.click(screen.getByRole('button', { name: 'Delete Example AI' }))
    await user.click(screen.getByRole('button', { name: 'Delete provider' }))

    expect(screen.queryByRole('button', { name: 'Example AI' })).not.toBeInTheDocument()
  })

  it('user selects a provider icon when choosing from the menu, then it is applied', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Add provider' }))
    await user.click(screen.getByRole('button', { name: 'Default icon' }))

    const lmStudioOption = screen.getByRole('menuitemradio', { name: 'LM Studio' })
    expect(lmStudioOption).toHaveAttribute('aria-checked', 'false')

    await user.click(lmStudioOption)

    expect(screen.getByRole('button', { name: 'LM Studio' })).toBeVisible()
  })

  it('user selects an API format when choosing from its menu, then it is applied', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Add provider' }))
    const dialog = screen.getByRole('dialog', { name: 'Add custom provider' })
    await user.click(within(dialog).getByRole('button', { name: 'API format' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'OpenAI Responses' }))

    expect(within(dialog).getByRole('button', { name: 'API format' })).toHaveTextContent(
      'OpenAI Responses'
    )
  })

  it('user sees an icon name when hovering it, then a tooltip reveals the name', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Add provider' }))
    await user.click(screen.getByRole('button', { name: 'Default icon' }))

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    await user.hover(await screen.findByRole('menuitemradio', { name: 'OpenAI' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent('OpenAI')
  })

  it('user sees the custom action labeled when the rail expands, then the label shows', async () => {
    const user = userEvent.setup()

    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Search providers' }))

    expect(screen.getByText('Add provider')).toBeVisible()
  })

  it('user retries when provider loading fails, then editing resumes only after recovery', async () => {
    providerApi.getLibrary.mockRejectedValueOnce(new Error('Storage read failed'))

    renderSettings()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load providers')
    expect(screen.queryByLabelText('Base URL')).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    await waitForOllama()
    expect(screen.getByLabelText('Base URL')).toHaveValue('http://localhost:11434')
  })

  it('user changes endpoints when discovery is pending, then late results cannot replace the new catalog', async () => {
    const user = userEvent.setup()
    const old = Promise.withResolvers<Awaited<ReturnType<ProvidersAPI['discoverModels']>>>()
    providerApi.discoverModels.mockReturnValueOnce(old.promise)
    renderSettings()
    await waitForOllama()
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://new.example.com' }
    })
    await user.click(screen.getByRole('button', { name: 'Fetch Ollama models' }))
    await screen.findByText('granite4.2:3b')
    await act(async () => old.resolve([]))
    expect(screen.getByText('granite4.2:3b')).toBeVisible()
    expect(persistedLibrary.models).toHaveLength(1)
  })

  it('user enters invalid custom provider details when editing, then inline validation errors appear', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider],
      selectedProviderId: exampleAiCustomProvider.id
    }
    renderSettings()

    const nameInput = await screen.findByLabelText('Provider name')
    const baseUrlInput = screen.getByLabelText('Base URL')

    fireEvent.change(nameInput, { target: { value: '   ' } })
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Provider name is required.')).toBeVisible()

    fireEvent.change(baseUrlInput, { target: { value: 'not-a-url' } })
    expect(baseUrlInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getAllByRole('alert')).toHaveLength(2)

    fireEvent.change(nameInput, { target: { value: 'Recovered AI' } })
    fireEvent.change(baseUrlInput, { target: { value: 'https://valid.example.com/v1' } })

    expect(nameInput).not.toHaveAttribute('aria-invalid')
    expect(baseUrlInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user cancels the custom provider dialog when inputs are filled, then reopening shows a clean form', async () => {
    const user = userEvent.setup()
    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Add provider' }))
    const dialog = screen.getByRole('dialog', { name: 'Add custom provider' })
    await user.type(within(dialog).getByLabelText('Provider name'), 'Draft Provider')
    await user.type(within(dialog).getByLabelText('Base URL'), 'not-valid')
    await user.click(within(dialog).getByRole('button', { name: 'Add provider' }))
    expect(within(dialog).getByRole('alert')).toBeVisible()

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Add provider' }))
    const reopened = screen.getByRole('dialog', { name: 'Add custom provider' })

    expect(within(reopened).getByLabelText('Provider name')).toHaveValue('')
    expect(within(reopened).getByLabelText('Base URL')).toHaveValue('')
    expect(within(reopened).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user views monochrome and colored vendor icons when listed in the sidebar, then monochrome icons invert in dark mode', async () => {
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [
        {
          ...exampleAiCustomProvider,
          id: 'openai-provider',
          name: 'OpenAI Provider',
          icon: 'openai'
        },
        {
          ...exampleAiCustomProvider,
          id: 'claude-provider',
          name: 'Claude Provider',
          icon: 'claude'
        }
      ]
    }
    renderSettings()

    const openAiButton = await screen.findByRole('button', { name: 'OpenAI Provider' })
    const claudeButton = screen.getByRole('button', { name: 'Claude Provider' })

    await waitFor(() => {
      const openAiLogo = openAiButton.querySelector('[data-provider-logo="monochrome"]')
      const claudeImg = claudeButton.querySelector('img')

      expect(openAiLogo).not.toBeNull()
      expect(claudeImg).not.toBeNull()
      expect(claudeImg).not.toHaveClass('dark:invert')
    })
  })

  it('user toggles models in sequence when provider is disabled, then rows stay stationary and Test stays accessible', async () => {
    const user = userEvent.setup()
    persistedLibrary = {
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: false }],
      customProviders: [],
      enabledProviderIds: [],
      models: [
        {
          displayName: 'Alpha model',
          enabled: false,
          id: 'ollama:alpha',
          modelId: 'alpha',
          provider: 'ollama'
        },
        {
          displayName: 'Beta model',
          enabled: false,
          id: 'ollama:beta',
          modelId: 'beta',
          provider: 'ollama'
        }
      ],
      selectedModelId: 'ollama:alpha',
      selectedProviderId: 'ollama'
    }

    renderSettings()
    await waitForOllama()

    expect(screen.getByRole('button', { name: 'Test Ollama model' })).toBeEnabled()
    expect(screen.getByText('0 enabled / 2 models')).toBeVisible()
    expect(screen.getByText('Default unavailable')).toBeVisible()

    await user.click(screen.getByRole('switch', { name: 'Enable Beta model' }))

    await waitFor(() => {
      expect(screen.getByText('1 enabled / 2 models')).toBeVisible()
    })
    expect(screen.queryByRole('button', { name: 'Set Beta model as default' })).toBeNull()
    const modelSwitches = within(screen.getByLabelText('Ollama fetched models')).getAllByRole(
      'switch'
    )
    expect(modelSwitches.map((node) => node.getAttribute('aria-label'))).toEqual([
      'Enable Alpha model',
      'Enable Beta model'
    ])

    await user.click(screen.getByRole('button', { name: 'Enabled' }))
    expect(screen.getByText('Beta model')).toBeVisible()
    expect(screen.queryByText('Alpha model')).not.toBeInTheDocument()
  })

  it('user picks a quick template when adding a custom provider, then connection fields and format prefill', async () => {
    const user = userEvent.setup()
    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Add provider' }))
    const dialog = screen.getByRole('dialog', { name: 'Add custom provider' })
    await user.click(within(dialog).getByRole('button', { name: 'Use Anthropic template' }))

    expect(within(dialog).getByLabelText('Provider name')).toHaveValue('Anthropic')
    expect(within(dialog).getByLabelText('Base URL')).toHaveValue('https://api.anthropic.com/v1')
    expect(within(dialog).getByRole('button', { name: 'API format' })).toHaveTextContent(
      'Anthropic Messages'
    )
  })

  it('user moves focus to detail pane when provider search has text, then query stays active', async () => {
    const user = userEvent.setup()
    persistedLibrary = {
      ...persistedLibrary,
      customProviders: [exampleAiCustomProvider]
    }
    renderSettings()

    await user.click(await screen.findByRole('button', { name: 'Search providers' }))
    const searchBox = screen.getByRole('searchbox', { name: 'Search providers' })
    await user.type(searchBox, 'Example')
    await user.click(screen.getByLabelText('Base URL'))

    expect(screen.getByRole('searchbox', { name: 'Search providers' })).toHaveValue('Example')
  })

  it('user selects a collapsed field twice when staying on one page, then the field reopens and receives focus', async () => {
    const user = userEvent.setup()
    const target = settingsDeepHits.find((hit) => hit.id === 'providers-headers')
    const view = (selected: boolean) => (
      <ProviderLibraryProvider>
        <SettingsMain page="providers" target={selected ? target : null} />
      </ProviderLibraryProvider>
    )
    const { rerender } = render(view(true))
    await waitForOllama()
    expect(await screen.findByLabelText('Custom headers')).toHaveFocus()
    rerender(view(false))
    await user.click(screen.getByRole('button', { name: /Custom headers & secrets/ }))
    expect(screen.queryByLabelText('Custom headers')).not.toBeInTheDocument()
    rerender(view(true))
    expect(await screen.findByLabelText('Custom headers')).toHaveFocus()
  })

  it('user resumes editing when a search result loads late, then it cannot steal focus', async () => {
    const pending = Promise.withResolvers<PersistedProviderLibrary>()
    providerApi.getLibrary.mockReturnValueOnce(pending.promise)
    const onAnchorConsumed = vi.fn<() => void>()
    render(
      <ProviderLibraryProvider>
        <input aria-label="New search" />
        <SettingsMain
          onAnchorConsumed={onAnchorConsumed}
          page="providers"
          target={settingsDeepHits.find((hit) => hit.id === 'providers-headers')}
        />
      </ProviderLibraryProvider>
    )
    const search = screen.getByLabelText('New search')
    await userEvent.setup().click(search)
    expect(onAnchorConsumed).toHaveBeenCalledOnce()
    await act(async () => pending.resolve(persistedLibrary))
    await waitForOllama()
    expect(search).toHaveFocus()
  })

  it('user jumps to a deep settings anchor when SettingsMain opens that page, then the target card scrolls and highlights', async () => {
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(() => undefined)
    const onAnchorConsumed = vi.fn<() => void>()

    try {
      render(
        <SettingsMain
          target={settingsDeepHits.find((hit) => hit.id === 'appearance-code')}
          onAnchorConsumed={onAnchorConsumed}
          page="appearance"
        />
      )

      await screen.findByRole('heading', { level: 1, name: 'Appearance' })
      await waitFor(() => {
        const target = document.querySelector('[data-settings-anchor="settings-appearance-code"]')
        expect(target).not.toBeNull()
        expect(target).toHaveAttribute('data-anchor-highlight', 'true')
        expect(target).toHaveFocus()
        expect(scrollIntoView).toHaveBeenCalled()
        expect(onAnchorConsumed).toHaveBeenCalledOnce()
      })
    } finally {
      scrollIntoView.mockRestore()
    }
  })

  it('user jumps to a preset or row hit when searching Appearance, then that control receives focus and highlights', async () => {
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(() => undefined)

    try {
      const presetHit = searchSettings('tokyo night').deepHits.find(
        (hit) => hit.id === 'appearance-presets'
      )
      expect(presetHit).toBeDefined()

      const { rerender } = render(<SettingsMain page="appearance" target={presetHit} />)

      await screen.findByRole('heading', { level: 1, name: 'Appearance' })
      await waitFor(() => {
        const presetsSection = document.querySelector(
          '[data-settings-anchor="settings-appearance-presets"]'
        )
        expect(presetsSection).toHaveAttribute('data-anchor-highlight', 'true')
        const focused = document.activeElement
        expect(focused).toHaveAttribute('role', 'radio')
        expect(presetsSection?.contains(focused)).toBe(true)
      })

      const widthHit = searchSettings('chat width').deepHits.find(
        (hit) => hit.id === 'appearance-chat-width'
      )
      expect(widthHit).toBeDefined()

      rerender(<SettingsMain page="appearance" target={widthHit} />)

      await waitFor(() => {
        const widthGroup = screen.getByRole('group', { name: 'Chat width' })
        const activeButton = widthGroup.querySelector<HTMLElement>('[aria-pressed="true"]')
        expect(activeButton).not.toBeNull()
        expect(activeButton).toHaveFocus()
        expect(widthGroup.closest('.settings-row')).toHaveAttribute('data-row-highlight', 'true')
      })
    } finally {
      scrollIntoView.mockRestore()
    }
  })

  it('user presses Escape when provider search is empty, then focus returns to Search and enabled state stays announced', async () => {
    const user = userEvent.setup()
    renderSettings()

    const ollamaButton = await screen.findByRole('button', { name: 'Ollama' })
    expect(ollamaButton).toHaveAttribute('aria-description', 'Enabled')

    await user.click(screen.getByRole('button', { name: 'Search providers' }))
    const searchBox = screen.getByRole('searchbox', { name: 'Search providers' })
    expect(searchBox).toHaveFocus()

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('searchbox', { name: 'Search providers' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search providers' })).toHaveFocus()
  })
})
