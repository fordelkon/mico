import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type {
  ChatAPI,
  PreferencesAPI,
  ProvidersAPI,
  WindowControlsAPI
} from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { SettingsMain } from '../settings-main'
import type { NavigateSettings } from '../settings-navigation'
import { ChatSettings } from './chat-settings'

it('user switches models when choosing thinking depth, then only compatible choices appear', async () => {
  const user = userEvent.setup()
  let currentPrefs = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  const preferences: PreferencesAPI = {
    get: vi.fn<PreferencesAPI['get']>(async () => currentPrefs),
    update: vi.fn<PreferencesAPI['update']>(async (patch) => {
      currentPrefs = PreferencesSchema.parse({
        desktop: { ...currentPrefs.desktop, ...patch.desktop },
        skills: { ...currentPrefs.skills, ...patch.skills },
        agents: { ...currentPrefs.agents, ...patch.agents },
        workspace: { ...currentPrefs.workspace, ...patch.workspace }
      })
      return currentPrefs
    }),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => currentPrefs),
    onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
  }
  const library: ProviderLibrary = {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [
      { provider: 'ollama', id: 'a', modelId: 'a', displayName: 'First', enabled: true },
      { provider: 'ollama', id: 'b', modelId: 'b', displayName: 'Second', enabled: true }
    ],
    selectedModelId: 'a',
    selectedProviderId: null
  }
  const saveLibrary = vi
    .fn<ProvidersAPI['saveLibrary']>()
    .mockResolvedValue({ ...library, selectedModelId: 'b' })
  const getCapabilities = vi
    .fn<ChatAPI['getCapabilities']>()
    .mockResolvedValueOnce({ selectableEfforts: ['low', 'high'], defaultEffort: 'low' })
    .mockResolvedValueOnce({ selectableEfforts: ['none', 'auto'], defaultEffort: 'auto' })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      chat: { getCapabilities },
      preferences,
      providers: {
        getLibrary: vi.fn<ProvidersAPI['getLibrary']>().mockResolvedValue(library),
        saveLibrary
      },
      windowControls: {
        onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(
          () => () => undefined
        )
      }
    }
  })
  render(
    <ProviderLibraryProvider>
      <ChatSettings />
    </ProviderLibraryProvider>
  )
  await user.click(await screen.findByRole('button', { name: 'Thinking depth' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'High' }))
  await user.click(screen.getByRole('button', { name: 'First' }))
  await user.click(screen.getByRole('option', { name: 'Second' }))
  expect(await screen.findByRole('button', { name: 'Thinking depth' })).toHaveTextContent(
    'Model default'
  )
  expect(saveLibrary).toHaveBeenCalledWith(expect.objectContaining({ selectedModelId: 'b' }))
  await user.click(screen.getByRole('button', { name: 'Thinking depth' }))
  expect(screen.queryByRole('menuitemradio', { name: 'High' })).toBeNull()
  expect(screen.getByRole('menuitemradio', { name: 'On' })).toBeVisible()
})

it('user adjusts custom input budget cap when opening advanced context settings, then changes save without inline Save button shifts', async () => {
  const user = userEvent.setup()
  let currentPrefs = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  const preferences: PreferencesAPI = {
    get: vi.fn<PreferencesAPI['get']>(async () => currentPrefs),
    update: vi.fn<PreferencesAPI['update']>(async (patch) => {
      currentPrefs = PreferencesSchema.parse({
        desktop: { ...currentPrefs.desktop, ...patch.desktop },
        skills: { ...currentPrefs.skills, ...patch.skills },
        agents: { ...currentPrefs.agents, ...patch.agents },
        workspace: { ...currentPrefs.workspace, ...patch.workspace }
      })
      return currentPrefs
    }),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => currentPrefs),
    onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
  }
  const library: ProviderLibrary = {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [{ provider: 'ollama', id: 'a', modelId: 'a', displayName: 'First', enabled: true }],
    selectedModelId: 'a',
    selectedProviderId: null
  }
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      chat: {
        getCapabilities: vi
          .fn<ChatAPI['getCapabilities']>()
          .mockResolvedValue({ selectableEfforts: ['low'], defaultEffort: 'low' })
      },
      preferences,
      providers: {
        getLibrary: vi.fn<ProvidersAPI['getLibrary']>().mockResolvedValue(library),
        saveLibrary: vi.fn<ProvidersAPI['saveLibrary']>().mockResolvedValue(library)
      },
      windowControls: {
        onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(
          () => () => undefined
        )
      }
    }
  })

  render(
    <ProviderLibraryProvider>
      <ChatSettings />
    </ProviderLibraryProvider>
  )

  await user.click(await screen.findByRole('button', { name: /Advanced context & caching/ }))
  const budgetInput = screen.getByRole('spinbutton', {
    name: 'Input token limit in tokens'
  })
  expect(budgetInput).toHaveValue('')

  await user.click(screen.getByRole('button', { name: 'Increase Input token limit in tokens' }))
  expect(currentPrefs.desktop.applicationInputBudgetTokens).toBe(48_000)
  expect(budgetInput).toHaveValue('48000')
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Reset input token limit to Auto' }))
  expect(currentPrefs.desktop.applicationInputBudgetTokens).toBeNull()
  expect(budgetInput).toHaveValue('')
})

it('user opens chat settings when model lacks reasoning support, then thinking depth hides and Permissions is reachable', async () => {
  const user = userEvent.setup()
  let currentPrefs = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  const preferences: PreferencesAPI = {
    get: vi.fn<PreferencesAPI['get']>(async () => currentPrefs),
    update: vi.fn<PreferencesAPI['update']>(async (patch) => {
      currentPrefs = PreferencesSchema.parse({
        desktop: { ...currentPrefs.desktop, ...patch.desktop },
        skills: { ...currentPrefs.skills, ...patch.skills },
        agents: { ...currentPrefs.agents, ...patch.agents },
        workspace: { ...currentPrefs.workspace, ...patch.workspace }
      })
      return currentPrefs
    }),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => currentPrefs),
    onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
  }
  const library: ProviderLibrary = {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [{ provider: 'ollama', id: 'a', modelId: 'a', displayName: 'First', enabled: true }],
    selectedModelId: 'a',
    selectedProviderId: null
  }
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      chat: {
        getCapabilities: vi.fn<ChatAPI['getCapabilities']>().mockResolvedValue(null)
      },
      preferences,
      providers: {
        getLibrary: vi.fn<ProvidersAPI['getLibrary']>().mockResolvedValue(library),
        saveLibrary: vi.fn<ProvidersAPI['saveLibrary']>().mockResolvedValue(library)
      },
      windowControls: {
        onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(
          () => () => undefined
        )
      }
    }
  })

  const navigate = vi.fn<NavigateSettings>()
  render(
    <ProviderLibraryProvider>
      <SettingsMain onNavigatePage={navigate} page="chat" />
    </ProviderLibraryProvider>
  )

  await user.click(await screen.findByRole('button', { name: 'Manage permissions' }))
  expect(navigate).toHaveBeenCalledWith('permissions')
  expect(screen.queryByRole('button', { name: 'Thinking depth' })).toBeNull()
  expect(screen.queryByText('Not supported')).toBeNull()
})
