import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ProviderCatalog } from '@renderer/components/providers/provider-library'
import { describe, expect, it } from 'vitest'

import { ChatModelSelector } from './chat-model-selector'

const library: ProviderCatalog = {
  configurations: {
    ollama: { apiKey: '', baseUrl: 'http://localhost:11434', enabled: true }
  },
  customProviders: [
    {
      id: 'example-ai',
      name: 'Example AI',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      headers: {},
      icon: 'zhipu',
      enabled: true
    }
  ],
  enabledProviderIds: ['ollama', 'example-ai'],
  enabledModelIds: ['ollama:qwen3', 'example-ai:chat'],
  models: [
    {
      enabled: true,
      id: 'ollama:qwen3',
      modelId: 'qwen3:8b',
      name: 'Qwen 3 8B',
      providerId: 'ollama'
    },
    {
      enabled: false,
      id: 'ollama:disabled',
      modelId: 'disabled',
      name: 'Disabled model',
      providerId: 'ollama'
    },
    {
      enabled: true,
      id: 'example-ai:chat',
      modelId: 'example-chat',
      name: 'Example Chat',
      providerId: 'example-ai'
    }
  ],
  selectedModelId: 'ollama:qwen3',
  selectedProviderId: null
}

function renderSelector(): void {
  render(<ChatModelSelector library={library} onSelect={() => undefined} />)
}

describe('ChatModelSelector', () => {
  it('user sees provider-grouped models when opening the selector, then disabled ones stay hidden', async () => {
    const user = userEvent.setup()
    renderSelector()

    await user.click(screen.getByRole('button', { name: 'Qwen 3 8B' }))

    expect(screen.getByText('Ollama')).toBeVisible()
    expect(screen.getByText('Example AI')).toBeVisible()
    const qwenOption = screen.getByRole('option', { name: 'Qwen 3 8B' })
    const exampleOption = screen.getByRole('option', { name: 'Example Chat' })
    expect(qwenOption).toBeVisible()
    expect(exampleOption).toBeVisible()
    expect(qwenOption).toHaveAttribute('title', 'qwen3:8b')
    expect(exampleOption).toHaveAttribute('title', 'example-chat')
    expect(screen.queryByText('qwen3:8b')).toBeNull()
    expect(screen.queryByText('example-chat')).toBeNull()
    expect(screen.queryByText('Disabled model')).toBeNull()
  })

  it('user narrows the menu to eligible models when typing, then only matches remain', async () => {
    const user = userEvent.setup()
    renderSelector()

    await user.click(screen.getByRole('button', { name: 'Qwen 3 8B' }))
    const search = screen.getByPlaceholderText('Search models')
    await user.type(search, 'example')

    expect(search).toHaveValue('example')

    expect(screen.getByRole('option', { name: 'Example Chat' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'Qwen 3 8B' })).toBeNull()
  })

  it('user searches for an unmatched model when models are enabled, then search-empty copy appears', async () => {
    const user = userEvent.setup()
    renderSelector()

    await user.click(screen.getByRole('button', { name: 'Qwen 3 8B' }))
    await user.type(screen.getByPlaceholderText('Search models'), 'nonexistent-model')

    expect(screen.getByText('No models match your search.')).toBeVisible()
    expect(screen.queryByText('Enable a provider and model in Settings to chat.')).toBeNull()
  })

  it('user opens the selector when no models are enabled, then setup guidance appears', async () => {
    const user = userEvent.setup()
    render(
      <ChatModelSelector
        library={{ ...library, enabledModelIds: [], models: [], selectedModelId: null }}
        onSelect={() => undefined}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Select model' }))

    expect(screen.getByText('Enable a provider and model in Settings to chat.')).toBeVisible()
  })

  it('user closes the selector when a model is chosen, then the listbox disappears', async () => {
    const user = userEvent.setup()
    renderSelector()

    await user.click(screen.getByRole('button', { name: 'Qwen 3 8B' }))
    await user.click(screen.getByRole('option', { name: 'Example Chat' }))

    expect(screen.queryByRole('listbox', { name: 'Available models' })).toBeNull()
  })

  it('user cannot open or choose models when the selector is disabled, then the trigger stays unavailable', () => {
    render(<ChatModelSelector library={library} disabled onSelect={() => undefined} />)

    expect(screen.getByRole('button', { name: 'Qwen 3 8B' })).toBeDisabled()
  })

  it('user navigates models when pressing arrows and ends, then focus reaches the list edges', async () => {
    const user = userEvent.setup()
    renderSelector()

    await user.click(screen.getByRole('button', { name: 'Qwen 3 8B' }))
    // Start in the query explicitly; opening also schedules its focus on the next frame.
    await user.click(screen.getByRole('textbox', { name: 'Search models' }))
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: 'Qwen 3 8B' })).toHaveFocus()

    await user.keyboard('{End}')
    expect(screen.getByRole('option', { name: 'Example Chat' })).toHaveFocus()

    await user.keyboard('{Home}')
    expect(screen.getByRole('option', { name: 'Qwen 3 8B' })).toHaveFocus()
  })

  it('user opens an outline selector with built-in providers when configuring settings, then readable provider labels and tooltips appear', async () => {
    const user = userEvent.setup()
    render(
      <ChatModelSelector
        library={{
          ...library,
          enabledProviderIds: ['openai-responses'],
          enabledModelIds: ['openai-responses:gpt'],
          models: [
            {
              enabled: true,
              id: 'openai-responses:gpt',
              modelId: 'gpt-5',
              name: 'GPT-5',
              providerId: 'openai-responses'
            }
          ],
          selectedModelId: 'openai-responses:gpt'
        }}
        onSelect={() => undefined}
        triggerVariant="outline"
      />
    )

    const trigger = screen.getByRole('button', { name: 'GPT-5' })
    expect(trigger).toHaveClass('h-9', 'border-input')
    await user.click(trigger)

    expect(screen.getByText('OpenAI Responses')).toBeVisible()
    expect(screen.getByRole('option', { name: 'GPT-5' })).toHaveAttribute('title', 'gpt-5')
  })
})
