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
