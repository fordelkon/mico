import '@testing-library/jest-dom/vitest'

import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { ChatAPI, ProvidersAPI, WindowControlsAPI } from '@shared/ipc/contracts'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { ChatSettings } from './chat-settings'

it('user switches models when choosing thinking depth, then only compatible choices appear', async () => {
  const user = userEvent.setup()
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
