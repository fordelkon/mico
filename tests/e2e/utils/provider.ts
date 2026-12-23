import { expect, type Page } from '@playwright/test'
import type { DesktopApi } from '../../../src/shared/ipc/contracts'

export type ProviderEndpoint = {
  providerName: string
  baseUrl: string
  modelId: string
  apiFormat: 'openai-compatible' | 'anthropic-compatible'
}

const apiFormatLabels = {
  'openai-compatible': 'Chat Completions (/chat/completions)',
  'anthropic-compatible': 'Anthropic Messages (v1/messages)'
} as const

/**
 * Seed, enable, and select a provider and model through the real public
 * preload API (validated by main-process Zod schemas and persisted to SQLite),
 * then reload so the renderer hydrates with the selected model active.
 */
export async function seedLocalProvider(page: Page, endpoint: ProviderEndpoint): Promise<void> {
  const { apiFormat, baseUrl, modelId, providerName } = endpoint
  await page.evaluate(
    async (config) => {
      if (!('api' in window)) throw new Error('The renderer preload API is unavailable.')
      // SAFETY: The real renderer preload exposes the public DesktopApi at the checked window property.
      const api = window.api as DesktopApi
      const current = await api.providers.getLibrary()
      const providerId = crypto.randomUUID()
      await api.providers.saveLibrary({
        ...current,
        customProviders: [
          ...current.customProviders,
          {
            id: providerId,
            name: config.providerName,
            baseUrl: config.baseUrl,
            apiFormat: config.apiFormat,
            enabled: true,
            headers: {},
            icon: 'default'
          }
        ],
        enabledProviderIds: [...new Set([...current.enabledProviderIds, providerId])],
        selectedProviderId: providerId
      })
      const model = await api.providers.addModel({
        provider: providerId,
        modelId: config.modelId
      })
      const updated = await api.providers.getLibrary()
      await api.providers.saveLibrary({
        ...updated,
        models: updated.models.map((entry) =>
          entry.id === model.id ? { ...entry, enabled: true } : entry
        ),
        selectedModelId: model.id,
        selectedProviderId: providerId
      })
    },
    { apiFormat, baseUrl, modelId, providerName }
  )

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: modelId })).toBeVisible()
}

/**
 * Disables the default VerificationGate extension via the real preferences IPC API
 * for scripted E2E scenarios that test file-edit approvals, diffs, or crash recovery
 * without scripting a follow-up test command.
 */
export async function disableVerificationGate(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (!('api' in window)) throw new Error('The renderer preload API is unavailable.')
    // SAFETY: The real renderer preload exposes the public DesktopApi at the checked window property.
    const api = window.api as DesktopApi
    await api.preferences.update({
      agents: {
        harness: {
          verificationGate: { enabled: false }
        }
      }
    })
  })
}

/**
 * Create, enable, and give a model to a real provider entry — everything the
 * settings UI owns — then return to the chat page.
 */
export async function configureProvider(
  page: Page,
  endpoint: ProviderEndpoint,
  apiKey = ''
): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByRole('heading', { name: 'Ollama' })).toBeVisible()
  await page.getByRole('button', { name: 'Add custom provider' }).click()

  // The ollama section behind the dialog has its own "Base URL" field, so
  // scope every dialog field to the dialog itself.
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Provider name').fill(endpoint.providerName)
  await dialog.getByLabel('Base URL').fill(endpoint.baseUrl)
  const keyInput = dialog.getByLabel('API key (optional)')
  await expect(keyInput).toBeVisible()
  if (apiKey) {
    // Playwright renders fill(value) arguments in HTML reports. Evaluate does not
    // render its arguments; real-provider fixtures also disable raw context traces.
    // Use the native input setter so React still handles the real form update.
    await keyInput.evaluate((element, value) => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      if (!descriptor?.set) throw new Error('The provider API key field is unavailable.')
      descriptor.set.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }, apiKey)
  }

  if (endpoint.apiFormat !== 'openai-compatible') {
    // The dialog defaults to Chat Completions; switch the radio for Anthropic.
    await dialog.getByRole('button', { name: apiFormatLabels['openai-compatible'] }).click()
    await page.getByRole('menuitemradio', { name: apiFormatLabels[endpoint.apiFormat] }).click()
  }
  await dialog.getByRole('button', { name: 'Add Provider' }).click()

  await expect(page.getByRole('heading', { name: endpoint.providerName })).toBeVisible()
  await page.getByRole('switch', { name: `Enable ${endpoint.providerName}` }).click()

  await page.getByRole('button', { name: `Add ${endpoint.providerName} model` }).click()
  await dialog.getByLabel('Model ID').fill(endpoint.modelId)
  await dialog.getByRole('button', { name: 'Add model' }).click()
  await page.getByRole('switch', { name: `Enable ${endpoint.modelId}` }).click()

  await page.getByRole('button', { name: 'Back' }).click()
}
