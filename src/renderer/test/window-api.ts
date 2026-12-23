import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { DesktopApi } from '@shared/ipc/contracts'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

type WindowApiOverrides = {
  [K in keyof DesktopApi]?: Partial<DesktopApi[K]>
}

const savedDescriptors: (PropertyDescriptor | undefined)[] = []

afterEach(async () => {
  cleanup()
  // Allow multi-hop unmount effects (e.g., ProviderLibraryProvider draft flush) to
  // finish reading `window.api` on microtasks before restoring its prior descriptor.
  for (let tick = 0; tick < 16; tick += 1) await Promise.resolve()
  while (savedDescriptors.length > 0) {
    const previous = savedDescriptors.pop()
    if (previous) Object.defineProperty(window, 'api', previous)
    else Reflect.deleteProperty(window, 'api')
  }
})

/**
 * Replaces `window.api` for the current test and restores its prior property
 * descriptor automatically in `afterEach`.
 */
export function stubWindowApi(api: WindowApiOverrides): void {
  savedDescriptors.push(Object.getOwnPropertyDescriptor(window, 'api'))
  Object.defineProperty(window, 'api', { configurable: true, value: api })
}

/** Builds a contract-valid provider library fixture with one enabled Ollama model. */
export function createProviderLibraryFixture(
  overrides?: Partial<ProviderLibrary>
): ProviderLibrary {
  return {
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
    customProviders: [],
    enabledProviderIds: ['ollama'],
    models: [
      {
        id: 'ollama:qwen3',
        provider: 'ollama',
        modelId: 'qwen3:8b',
        displayName: 'Qwen 3 8B',
        enabled: true
      }
    ],
    selectedModelId: 'ollama:qwen3',
    selectedProviderId: 'ollama',
    ...overrides
  }
}
