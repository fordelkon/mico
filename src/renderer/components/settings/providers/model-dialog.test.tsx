import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import { stubWindowApi } from '@renderer/test/window-api'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { ProvidersAPI, WindowControlsAPI } from '@shared/ipc/contracts'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ModelDialog } from './model-dialog'

function setupDialog({
  protocol = 'openai-compatible',
  model
}: {
  protocol?: 'openai-compatible' | 'openai-responses' | 'anthropic-compatible' | 'ollama'
  model?: ProviderLibrary['models'][number]
} = {}) {
  const providerId = protocol === 'ollama' ? 'ollama' : 'custom-1'
  let library: ProviderLibrary = {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders:
      protocol === 'ollama'
        ? []
        : [
            {
              id: 'custom-1',
              name: 'Gateway',
              apiFormat: protocol,
              baseUrl: 'https://api.example.com/v1',
              headers: {},
              icon: 'cloud',
              enabled: true
            }
          ],
    enabledProviderIds: [providerId],
    models: model ? [model] : [],
    selectedModelId: model?.id ?? null,
    selectedProviderId: providerId
  }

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
  stubWindowApi({
    providers: {
      addModel,
      discoverModels: vi.fn<ProvidersAPI['discoverModels']>(async () => []),
      getLibrary: vi.fn<ProvidersAPI['getLibrary']>(async () => library),
      saveLibrary,
      syncModels: vi.fn<ProvidersAPI['syncModels']>(async () => undefined),
      testModel: vi.fn<ProvidersAPI['testModel']>(async () => ({ durationMs: 10 }))
    },
    windowControls: {
      onProviderDraftFlush: vi.fn<WindowControlsAPI['onProviderDraftFlush']>(() => () => undefined)
    }
  })

  const onClose = vi.fn<() => void>()
  const onSaved = vi.fn<() => void>()

  const catalogModel = model
    ? {
        id: model.id,
        providerId: model.provider,
        modelId: model.modelId,
        name: model.displayName,
        enabled: model.enabled,
        manual: model.manual,
        parameters: model.parameters,
        capabilities: model.capabilities,
        pricing: model.pricing
      }
    : undefined

  render(
    <ProviderLibraryProvider>
      <ModelDialog
        editor={{ model: catalogModel }}
        models={catalogModel ? [catalogModel] : []}
        onClose={onClose}
        onSaved={onSaved}
        protocol={protocol}
        providerId={providerId}
        providerLabel={protocol === 'ollama' ? 'Ollama' : 'Gateway'}
      />
    </ProviderLibraryProvider>
  )

  return { addModel, getLibrary: () => library, onClose, onSaved, saveLibrary }
}

describe('ModelDialog', () => {
  it('user configures parameters capabilities and advanced overrides across tabs when editing, then all fields persist cleanly', async () => {
    const user = userEvent.setup()
    const ctx = setupDialog({
      protocol: 'openai-compatible',
      model: {
        id: 'custom-1:gpt-5',
        provider: 'custom-1',
        modelId: 'gpt-5',
        displayName: 'GPT-5',
        enabled: true
      }
    })

    // Wait for ProviderLibraryProvider hydration before editing
    await waitFor(() => expect(screen.getByRole('dialog')).toBeVisible())

    await user.click(screen.getByRole('button', { name: 'Precise / Coding' }))
    expect(screen.getByLabelText('Temperature')).toHaveValue(0.2)
    expect(screen.getByLabelText('Top P')).toHaveValue(0.9)

    await user.click(screen.getByRole('button', { name: 'Context window 128K' }))
    await user.click(screen.getByRole('button', { name: 'Output limit 16K' }))
    await user.type(screen.getByLabelText('Stop sequences'), 'END, STOP')
    expect(screen.getByText('END')).toBeVisible()
    expect(screen.getByText('STOP')).toBeVisible()

    // Switch to Capabilities tab
    await user.click(screen.getByRole('tab', { name: /Capabilities/ }))
    await user.click(screen.getByRole('switch', { name: 'Vision capability' }))
    await user.click(screen.getByRole('switch', { name: 'Tool calling capability' }))
    // Deselect XHigh -> snapping table should map XHigh -> High
    await user.click(screen.getByRole('button', { name: 'XHigh' }))
    expect(screen.getByText('Level snapping')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Thinking budget 16K' }))

    // Prevent disabling the last remaining level
    await user.click(screen.getByRole('button', { name: 'Low' }))
    await user.click(screen.getByRole('button', { name: 'Medium' }))
    expect(screen.getByRole('button', { name: 'High' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Low' }))

    // Switch to Advanced tab
    await user.click(screen.getByRole('tab', { name: /Advanced/ }))
    await user.type(screen.getByLabelText('Input'), '3')
    await user.type(screen.getByLabelText('Output'), '15')
    await user.click(screen.getByRole('switch', { name: 'Use max_completion_tokens' }))
    fireEvent.change(screen.getByLabelText('Per-model custom headers (JSON)'), {
      target: { value: '{"X-Route":"fast"}' }
    })
    fireEvent.change(screen.getByLabelText('Extra request body (JSON)'), {
      target: { value: '{"chat_template_kwargs":{"enable_thinking":false}}' }
    })

    await user.click(screen.getByRole('button', { name: 'Save model' }))

    await waitFor(() => expect(ctx.onSaved).toHaveBeenCalledOnce())
    expect(ctx.getLibrary().models[0]).toMatchObject({
      parameters: {
        contextWindow: 131_072,
        maxTokens: 16_384,
        temperature: 0.2,
        topP: 0.9,
        stopSequences: ['END', 'STOP'],
        useMaxCompletionTokens: true,
        thinkingBudget: 16_384,
        customHeaders: { 'X-Route': 'fast' },
        extraBody: { chat_template_kwargs: { enable_thinking: false } }
      },
      capabilities: {
        vision: true,
        toolCalling: true,
        reasoningLevels: ['low', 'high']
      },
      pricing: {
        inputPerMTok: 3,
        outputPerMTok: 15
      }
    })
  })

  it('user enters invalid JSON in Advanced tab when saving, then validation blocks submission with an error', async () => {
    const user = userEvent.setup()
    const ctx = setupDialog({
      protocol: 'anthropic-compatible',
      model: {
        id: 'custom-1:claude',
        provider: 'custom-1',
        modelId: 'claude',
        displayName: 'Claude',
        enabled: true
      }
    })

    await user.click(screen.getByRole('button', { name: 'Balanced' }))
    expect(screen.getByText(/Anthropic rejects sending both Temperature and Top P/)).toBeVisible()

    await user.click(screen.getByRole('tab', { name: /Advanced/ }))
    fireEvent.change(screen.getByLabelText('Extra request body (JSON)'), {
      target: { value: 'not-json' }
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Extra request body must be valid JSON.')

    await user.click(screen.getByRole('button', { name: 'Save model' }))
    expect(ctx.onSaved).not.toHaveBeenCalled()
  })

  it('user clicks Reset all when a model has overrides, then every override returns to default', async () => {
    const user = userEvent.setup()
    const ctx = setupDialog({
      protocol: 'ollama',
      model: {
        id: 'ollama:qwen3',
        provider: 'ollama',
        modelId: 'qwen3',
        displayName: 'Qwen 3',
        enabled: true,
        parameters: { contextWindow: 32_768, temperature: 0.5, topK: 40 },
        capabilities: { vision: true, reasoning: false },
        pricing: { inputPerMTok: 1 }
      }
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Reset all' })).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Reset all' }))
    expect(screen.queryByRole('button', { name: 'Reset all' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save model' }))
    await waitFor(() => expect(ctx.onSaved).toHaveBeenCalledOnce())
    const saved = ctx.getLibrary().models[0]
    expect(saved.parameters).toBeUndefined()
    expect(saved.capabilities).toBeUndefined()
    expect(saved.pricing).toBeUndefined()
  })
})
