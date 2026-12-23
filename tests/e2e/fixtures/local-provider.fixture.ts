import { test as electronTest, expect } from './electron.fixture'
import { startLocalProvider } from '../utils/local-provider'
import { configureProvider, type ProviderEndpoint, seedLocalProvider } from '../utils/provider'
import { selectChatModel } from '../utils/chat'

type LocalProvider = Awaited<ReturnType<typeof startLocalProvider>>
type ProviderSetupMode = 'seed' | 'ui'

export const test = electronTest.extend<{
  provider: LocalProvider
  providerSetup: ProviderSetupMode
  configuredApp: void
}>({
  provider: async ({}, use, testInfo) => {
    const provider = await startLocalProvider()
    try {
      await use(provider)
      expect(
        provider.errors,
        'The local provider received an invalid or unexpected request'
      ).toEqual([])
    } finally {
      try {
        if (provider.errors.length > 0) {
          await testInfo.attach('local-provider-errors.txt', {
            body: provider.errors.join('\n'),
            contentType: 'text/plain'
          })
        }
      } finally {
        await provider.close()
      }
    }
  },
  providerSetup: ['seed', { option: true }],
  configuredApp: [
    async ({ app, provider, providerSetup }, use, testInfo) => {
      const endpoint: ProviderEndpoint = {
        baseUrl: provider.baseUrl,
        modelId: provider.modelId,
        providerName: 'E2E Local',
        apiFormat: 'openai-compatible'
      }
      if (providerSetup === 'ui' || testInfo.project.name === 'packaged-smoke') {
        await configureProvider(app.window, endpoint)
        await selectChatModel(app.window, provider.modelId)
      } else {
        await seedLocalProvider(app.window, endpoint)
      }
      await use()
    },
    { auto: true }
  ]
})

export { expect } from '@playwright/test'
