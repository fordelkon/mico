import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProviderDatabase } from '@main/data/providers/database'
import type { SecretResolver } from '@main/security/contracts'
import type {
  ChatProvider,
  ChatProviderConfiguration,
  DiscoveredModel,
  ModelReasoningCapabilities
} from '@mico/ai-providers'
import { ModelSelectionError } from '@mico/coding-agent'
import type { ProviderConfiguration, ProviderLibrary } from '@shared/data/schemas/provider'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { Models } from './models'

type CreatedProvider = Pick<ChatProvider, 'getModelCapabilities' | 'stream'>

const openModels: Models[] = []
afterEach(() => {
  for (const instance of openModels.splice(0)) instance.close()
})

function createFakeProvider(
  capabilities: ModelReasoningCapabilities | null = null
): CreatedProvider {
  return {
    getModelCapabilities: async () => capabilities,
    stream: async () => ({ async *[Symbol.asyncIterator]() {} })
  }
}

type CreateModelsOptions = {
  createChatProvider?: (configuration: ChatProviderConfiguration) => CreatedProvider
  database?: ProviderDatabase
  discoverModels?: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  secretResolver?: SecretResolver
  userDataPath?: string
}

async function createModels(options: CreateModelsOptions = {}): Promise<Models> {
  let nextEntryId = 0
  const { userDataPath } = options
  const database =
    options.database ??
    (userDataPath
      ? new ProviderDatabase({
          getUserDataPath: () => userDataPath,
          openDatabase: () => new Database(':memory:')
        })
      : new ProviderDatabase({
          getUserDataPath: () => ':memory:'
        }))
  const models = new Models({
    createChatProvider: options.createChatProvider ?? (() => createFakeProvider()),
    createId: () => `entry-${++nextEntryId}`,
    database,
    discoverModels:
      options.discoverModels ?? (async () => [{ modelId: 'gpt-5.6', displayName: 'GPT-5.6' }]),
    secretResolver: options.secretResolver
  })
  await models.initialize()
  openModels.push(models)
  return models
}

async function createPersistentModels(userDataPath: string): Promise<Models> {
  const database = new ProviderDatabase({
    getUserDataPath: () => userDataPath,
    openDatabase: (path) => new Database(path)
  })
  return createModels({ database, userDataPath })
}

async function enableOllama(models: Models, enabled = true): Promise<void> {
  await models.saveLibrary({
    ...models.getLibrary(),
    configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled }]
  })
}

async function setModelEnabled(models: Models, modelId: string, enabled: boolean): Promise<void> {
  await models.saveLibrary({
    ...models.getLibrary(),
    models: models
      .getLibrary()
      .models.map((model) => (model.id === modelId ? { ...model, enabled } : model))
  })
}

/** Enables the provider, adds and enables the model, and selects it globally. */
async function selectOllamaModel(models: Models, modelId: string) {
  await enableOllama(models, true)
  const entry = await models.addModel({ provider: 'ollama', modelId, displayName: modelId })
  await models.saveLibrary({
    ...models.getLibrary(),
    models: models.getLibrary().models.map((model) => ({ ...model, enabled: true })),
    selectedModelId: entry.id
  })
  return entry
}

describe('Models', () => {
  it('user unlocks a keychain when a library read failed, then the manual key survives', async () => {
    let locked = false
    const models = new Models({
      database: new ProviderDatabase({
        getUserDataPath: () => ':memory:'
      }),
      secretCodec: {
        isEncryptionAvailable: () => !locked,
        isEncrypted: (stored) => stored.startsWith('enc:v1:'),
        encrypt: (key) => 'enc:v1:' + key,
        decrypt: (key) => {
          if (locked) throw new Error('locked')
          return key.slice(7)
        }
      }
    })
    openModels.push(models)
    await models.initialize()
    await models.saveLibrary({
      ...models.getLibrary(),
      customProviders: [
        {
          id: 'remote',
          name: 'Remote',
          icon: 'cloud',
          apiFormat: 'openai-compatible',
          baseUrl: 'https://example.com',
          headers: {},
          apiKey: 'private'
        }
      ]
    })
    locked = true
    expect(() => models.getLibrary()).toThrow(/unlock/i)
    locked = false
    expect(models.getLibrary().customProviders[0].apiKey).toBe('private')
  })

  it('user initializes with a codec when plaintext keys exist, then only unencrypted keys are encrypted once', async () => {
    const database = new ProviderDatabase({ getUserDataPath: () => ':memory:' })
    await database.initialize()
    const legacy = new Models({ database })
    await legacy.saveLibrary({
      ...legacy.getLibrary(),
      customProviders: [
        {
          id: 'plain',
          name: 'Plain',
          icon: 'cloud',
          apiFormat: 'openai-compatible',
          baseUrl: 'https://plain.example.com',
          headers: {},
          apiKey: 'legacy-plain-key'
        }
      ]
    })

    const encryptedInputs: string[] = []
    const models = new Models({
      database,
      secretCodec: {
        isEncryptionAvailable: () => true,
        isEncrypted: (stored) => stored.startsWith('enc:v1:'),
        encrypt: (key) => {
          encryptedInputs.push(key)
          return `enc:v1:${key}`
        },
        decrypt: (stored) => (stored.startsWith('enc:v1:') ? stored.slice(7) : stored)
      }
    })
    openModels.push(models)

    await models.initialize()
    expect(encryptedInputs).toEqual(['legacy-plain-key'])
    expect(models.getLibrary().customProviders[0]?.apiKey).toBe('legacy-plain-key')

    await models.initialize()
    expect(encryptedInputs).toEqual(['legacy-plain-key'])
  })

  it('user tunes a model when adding it, then refresh keeps the settings and a later edit invalidates retries', async () => {
    const models = await createModels()
    await enableOllama(models)
    const parameters = { contextWindow: 8192, maxTokens: 1024, temperature: 0 }
    const model = await models.addModel({
      provider: 'ollama',
      modelId: 'local',
      displayName: 'My model',
      parameters
    })
    await setModelEnabled(models, model.id, true)
    await models.syncModels({
      provider: 'ollama',
      models: [{ modelId: 'local', displayName: 'Local model' }]
    })
    const configuration = models.getChatConfigurationForModelEntry(model.id)
    expect(configuration?.parameters).toEqual(parameters)
    if (!configuration) throw new Error('Missing enabled model')
    const profile = models.toProfile(configuration, model.id, 'none')
    const library = models.getLibrary()
    expect(library.models[0].displayName).toBe('My model')
    await models.saveLibrary({
      ...library,
      models: library.models.map(({ parameters: _parameters, ...entry }) => entry)
    })
    expect(models.resolveForSession(profile).configuration.parameters).toBeUndefined()
    expect(() => models.resolveForProfile(profile)).toThrow(/configuration changed/)
  })

  it('user sends a first turn when no profile is stored, then the globally selected model answers', async () => {
    const providersByModelId = new Map<string, CreatedProvider>()
    const models = await createModels({
      createChatProvider: (configuration) => {
        const provider = createFakeProvider()
        providersByModelId.set(configuration.modelId, provider)
        return provider
      }
    })
    const entry = await selectOllamaModel(models, 'qwen3:8b')

    const selection = models.resolveForSession(null)

    expect(selection.modelEntryId).toBe(entry.id)
    expect(selection.configuration).toEqual({
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      modelId: 'qwen3:8b'
    })
    expect(selection.provider).toBe(providersByModelId.get('qwen3:8b'))
  })

  it('user sends when the stored model entry no longer exists, then selection fails without falling back', async () => {
    const models = await createModels()
    await selectOllamaModel(models, 'qwen3:8b')
    const storedProfile = models.toProfile(
      { provider: 'ollama', baseUrl: 'http://localhost:11434', modelId: 'gone-model' },
      'gone-entry',
      'default'
    )

    expect(() => models.resolveForSession(storedProfile)).toThrow(ModelSelectionError)
    expect(() => models.resolveForProfile(storedProfile)).toThrow(
      'The original model is unavailable. Restore its provider settings before retrying this turn.'
    )
  })

  it('user changes the global model when a profile is stored, then the original model still answers', async () => {
    const models = await createModels()
    const originalEntry = await selectOllamaModel(models, 'original-model')
    const originalSelection = models.resolveForSession(null)
    const storedProfile = models.toProfile(
      originalSelection.configuration,
      originalEntry.id,
      'none'
    )
    const replacementEntry = await selectOllamaModel(models, 'replacement-model')

    const sessionSelection = models.resolveForSession(storedProfile)
    const retrySelection = models.resolveForProfile(storedProfile)

    expect(models.getLibrary().selectedModelId).toBe(replacementEntry.id)
    expect(sessionSelection.modelEntryId).toBe(originalEntry.id)
    expect(sessionSelection.configuration.modelId).toBe('original-model')
    expect(retrySelection.modelEntryId).toBe(originalEntry.id)
    expect(retrySelection.configuration.modelId).toBe('original-model')
    expect(() =>
      models.resolveForProfile({ ...storedProfile, providerId: 'different-provider' })
    ).toThrow(
      'The original provider configuration changed. Restore its endpoint and model settings before retrying this turn.'
    )
    expect(() =>
      models.resolveForProfile({ ...storedProfile, modelId: 'different-model' })
    ).toThrow(
      'The original provider configuration changed. Restore its endpoint and model settings before retrying this turn.'
    )
  })

  it('user retries when the endpoint has changed, then recovery is blocked', async () => {
    const models = await createModels()
    const entry = await selectOllamaModel(models, 'qwen3:8b')
    const original = models.toProfile(
      { provider: 'ollama', baseUrl: 'http://localhost:11434', modelId: 'qwen3:8b' },
      entry.id,
      'default'
    )
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ provider: 'ollama', baseUrl: 'http://changed:11434', enabled: true }]
    })

    expect(() => models.resolveForProfile(original)).toThrow(
      'The original provider configuration changed. Restore its endpoint and model settings before retrying this turn.'
    )
  })

  it('user corrects the API key when retrying the original endpoint, then the repaired credentials are accepted', async () => {
    const models = await createModels()
    const configuration = {
      provider: 'openai-compatible' as const,
      baseUrl: 'https://example.test/v1',
      apiKey: 'old-test-key'
    }
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ ...configuration, enabled: true }]
    })
    const entry = await models.addModel({ provider: 'openai-compatible', modelId: 'gpt-5.6' })
    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((model) => ({ ...model, enabled: true })),
      selectedModelId: entry.id
    })
    const original = models.toProfile({ ...configuration, modelId: 'gpt-5.6' }, entry.id, 'default')
    // Fixed bytes from the persisted SHA-256 contract, excluding only apiKey.
    expect(original).toEqual({
      modelEntryId: entry.id,
      providerId: 'openai-compatible',
      modelId: 'gpt-5.6',
      thinkingEffort: 'default',
      configurationDigest: 'f39acf05dd4a66191d29aef56d4aae32b3feb26bd7dfa433a4cd66b8d567b1cc'
    })
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ ...configuration, apiKey: 'corrected-test-key', enabled: true }]
    })

    const selection = models.resolveForProfile(original)

    expect(selection.configuration).toEqual({
      provider: 'openai-compatible',
      baseUrl: 'https://example.test/v1',
      apiKey: 'corrected-test-key',
      modelId: 'gpt-5.6'
    })
  })

  it('user rotates the API key when resolving the same model, then a fresh provider is built and reverting reuses cache', async () => {
    const models = await createModels()
    const base = {
      provider: 'openai-compatible' as const,
      baseUrl: 'https://example.test/v1',
      enabled: true
    }
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ ...base, apiKey: 'key-v1' }]
    })
    const entry = await models.addModel({ provider: 'openai-compatible', modelId: 'gpt-5.6' })
    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((model) => ({ ...model, enabled: true })),
      selectedModelId: entry.id
    })

    const first = models.resolveForSession(null)
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ ...base, apiKey: 'key-v2' }]
    })
    const rotated = models.resolveForSession(null)
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ ...base, apiKey: 'key-v1' }]
    })
    const reverted = models.resolveForSession(null)

    expect(rotated.provider).not.toBe(first.provider)
    expect(reverted.provider).toBe(first.provider)
  })

  it('user sends again when connection settings match, then the cached provider survives unrelated library edits', async () => {
    const models = await createModels()
    await selectOllamaModel(models, 'qwen3:8b')
    const first = models.resolveForSession(null)
    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((entry) => ({ ...entry, displayName: 'Renamed' }))
    })

    const renamed = models.resolveForSession(null)
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ provider: 'ollama', baseUrl: 'http://changed:11434', enabled: true }]
    })
    const changed = models.resolveForSession(null)
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }]
    })
    const restored = models.resolveForSession(null)

    expect(renamed.provider).toBe(first.provider)
    expect(changed.provider).not.toBe(first.provider)
    expect(restored.provider).toBe(first.provider)
  })

  it('user switches across more than thirty-two models when resolving, then the least recently used provider is evicted', async () => {
    let createdCount = 0
    const models = await createModels({
      createChatProvider: () => {
        createdCount += 1
        return createFakeProvider()
      }
    })
    const modelList = Array.from({ length: 33 }, (_, index) => ({
      id: `model-${index + 1}`,
      provider: 'ollama',
      modelId: `qwen3:${index + 1}`,
      displayName: `Qwen ${index + 1}`,
      enabled: true
    }))
    await models.saveLibrary({
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
      customProviders: [],
      enabledProviderIds: ['ollama'],
      models: modelList,
      selectedModelId: 'model-1',
      selectedProviderId: 'ollama'
    })

    const resolveId = (id: string) =>
      models.resolveForSession({
        modelEntryId: id,
        providerId: 'ollama',
        modelId: id,
        thinkingEffort: 'default',
        configurationDigest: 'unused'
      }).provider

    const initialProviders = modelList.slice(0, 32).map((model) => resolveId(model.id))
    expect(createdCount).toBe(32)

    // Promote model-1 so model-2 becomes the least recently used entry.
    expect(resolveId('model-1')).toBe(initialProviders[0])
    expect(createdCount).toBe(32)

    // Adding the 33rd distinct configuration evicts model-2, keeping model-1 cached.
    resolveId('model-33')
    expect(createdCount).toBe(33)
    expect(resolveId('model-1')).toBe(initialProviders[0])
    expect(createdCount).toBe(33)

    const recreatedSecond = resolveId('model-2')
    expect(recreatedSecond).not.toBe(initialProviders[1])
    expect(createdCount).toBe(34)
  })

  it('user checks thinking capabilities when no session model is supplied, then the globally selected model answers', async () => {
    const capabilities: ModelReasoningCapabilities = {
      selectableEfforts: ['medium', 'high'],
      defaultEffort: 'medium'
    }
    const models = await createModels({
      createChatProvider: (configuration) =>
        createFakeProvider(configuration.modelId === 'qwen3:8b' ? capabilities : null)
    })
    const selectedEntry = await selectOllamaModel(models, 'qwen3:8b')
    const otherEntry = await selectOllamaModel(models, 'other-model')
    await models.saveLibrary({ ...models.getLibrary(), selectedModelId: selectedEntry.id })

    expect(await models.getCapabilities()).toEqual(capabilities)
    expect(await models.getCapabilities(null)).toEqual(capabilities)
    expect(await models.getCapabilities(otherEntry.id)).toBeNull()
    expect(await models.getCapabilities('missing-entry')).toBeNull()
  })

  it('user gets a provider when a model entry changes or is removed, then resolution updates and clears', async () => {
    const firstProvider = createFakeProvider({
      selectableEfforts: ['medium'],
      defaultEffort: 'medium'
    })
    const secondProvider = createFakeProvider({
      selectableEfforts: ['high'],
      defaultEffort: 'high'
    })
    const models = await createModels({
      createChatProvider: ({ modelId }) => (modelId === 'qwen3:8b' ? firstProvider : secondProvider)
    })
    const entry = await selectOllamaModel(models, 'qwen3:8b')

    expect(models.resolveForSession(null).provider).toBe(firstProvider)

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((item) => ({ ...item, modelId: 'llama3.2' }))
    })
    expect(models.resolveForSession(null).provider).toBe(secondProvider)

    await models.saveLibrary({
      ...models.getLibrary(),
      models: []
    })
    expect(models.getChatConfigurationForModelEntry(entry.id)).toBeNull()
    expect(await models.getCapabilities(entry.id)).toBeNull()
    expect(() => models.resolveForSession(null)).toThrow(ModelSelectionError)
  })

  it('user sees only a disabled Ollama built-in when opening an empty library, then nothing else exists', async () => {
    const models = await createModels()

    expect(models.getLibrary()).toEqual({
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: false }],
      customProviders: [],
      enabledProviderIds: [],
      models: [],
      selectedModelId: null,
      selectedProviderId: null
    })
  })

  it('user gets the whole library replaced when saving a snapshot, then the state matches it exactly', async () => {
    const models = await createModels()
    await models.addModel({ provider: 'ollama', modelId: 'stale-model' })

    const snapshot: ProviderLibrary = {
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
      customProviders: [
        {
          apiFormat: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          enabled: true,
          headers: {},
          icon: 'cloud',
          id: 'example-ai',
          name: 'Example AI'
        }
      ],
      enabledProviderIds: ['ollama', 'example-ai'],
      models: [
        {
          id: 'model-1',
          provider: 'ollama',
          modelId: 'qwen3',
          displayName: 'Qwen 3',
          enabled: true
        }
      ],
      selectedModelId: 'model-1',
      selectedProviderId: 'ollama'
    }

    await models.saveLibrary(snapshot)

    expect(models.getLibrary()).toEqual(snapshot)
  })

  it('user sees dangling selections cleared when a snapshot outlives its own removal, then the state stays coherent', async () => {
    const models = await createModels()

    const library: ProviderLibrary = {
      ...models.getLibrary(),
      selectedProviderId: 'removed-provider',
      selectedModelId: 'removed-model'
    }
    await models.saveLibrary(library)

    expect(models.getLibrary().selectedProviderId).toBeNull()
    expect(models.getLibrary().selectedModelId).toBeNull()
  })

  it('user reopens the library when providers are enabled and selected, then enabled order and selection persist', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'mico-provider-reopen-'))
    try {
      const initial = await createPersistentModels(userDataPath)
      await initial.saveLibrary({
        ...initial.getLibrary(),
        configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
        customProviders: [
          {
            apiFormat: 'openai-compatible',
            baseUrl: 'https://api.example.com/v1',
            enabled: true,
            headers: {},
            icon: 'cloud',
            id: 'example-ai',
            name: 'Example AI'
          }
        ],
        enabledProviderIds: ['ollama', 'example-ai'],
        selectedProviderId: 'example-ai'
      })

      expect(initial.getLibrary()).toMatchObject({
        enabledProviderIds: ['ollama', 'example-ai'],
        selectedProviderId: 'example-ai'
      })

      initial.close()
      const restarted = await createPersistentModels(userDataPath)

      expect(restarted.getLibrary()).toMatchObject({
        enabledProviderIds: ['ollama', 'example-ai'],
        selectedProviderId: 'example-ai'
      })
    } finally {
      for (const instance of openModels.splice(0)) instance.close()
      await rm(userDataPath, { force: true, recursive: true })
    }
  })

  it('user sees fetched models added when syncing, then existing models stay enabled', async () => {
    const models = await createModels()
    await models.addModel({ provider: 'ollama', modelId: 'llama3.2', displayName: 'Llama 3.2' })
    await setModelEnabled(models, 'entry-1', true)

    await models.syncModels({
      provider: 'ollama',
      models: [
        { modelId: 'llama3.2', displayName: 'Llama 3.2' },
        { modelId: 'qwen3', displayName: 'Qwen 3' }
      ]
    })

    expect(models.getLibrary().models).toEqual([
      {
        id: 'entry-1',
        provider: 'ollama',
        modelId: 'llama3.2',
        displayName: 'Llama 3.2',
        enabled: true,
        manual: true
      },
      {
        id: 'entry-2',
        provider: 'ollama',
        modelId: 'qwen3',
        displayName: 'Qwen 3',
        enabled: false
      }
    ])
  })

  it('user syncs when providers share a model name, then only removing the selected entry clears selection', async () => {
    const models = await createModels()
    await enableOllama(models)
    await models.syncModels({
      provider: 'ollama',
      models: [{ modelId: 'shared-model', displayName: 'shared-model' }]
    })
    const selected = models.getLibrary().models[0]
    await setModelEnabled(models, selected.id, true)
    await models.saveLibrary({
      ...models.getLibrary(),
      selectedModelId: selected.id,
      configurations: [
        ...models.getLibrary().configurations,
        { provider: 'openai-compatible', baseUrl: 'https://example.test/v1', enabled: true }
      ]
    })
    await models.syncModels({
      provider: 'openai-compatible',
      models: [{ modelId: selected.modelId, displayName: selected.modelId }]
    })

    await models.syncModels({ provider: 'openai-compatible', models: [] })
    expect(models.getLibrary().selectedModelId).toBe(selected.id)
    expect(models.resolveForSession(null).configuration.provider).toBe('ollama')

    await models.syncModels({ provider: 'ollama', models: [] })
    expect(models.getLibrary().selectedModelId).toBeNull()
    expect(() => models.resolveForSession(null)).toThrow(ModelSelectionError)
  })

  it('user syncs an empty discovery list when manual models exist, then manual models stay preserved', async () => {
    const models = await createModels()
    await enableOllama(models)
    const manual = await models.addModel({
      provider: 'ollama',
      modelId: 'custom-local',
      displayName: 'Custom local'
    })
    await models.syncModels({ provider: 'ollama', models: [] })
    expect(models.getLibrary().models).toEqual([
      expect.objectContaining({ id: manual.id, modelId: 'custom-local', manual: true })
    ])
  })

  it('user sees manual models added when the library is synced, then they are disabled, first, and unique', async () => {
    const models = await createModels()
    await models.syncModels({
      provider: 'ollama',
      models: [{ modelId: 'fetched-model', displayName: 'Fetched model' }]
    })

    await models.addModel({
      provider: 'ollama',
      modelId: 'manual-model',
      displayName: 'Manual model'
    })
    const existing = await models.addModel({
      provider: 'ollama',
      modelId: 'manual-model',
      displayName: 'Changed manual model'
    })

    expect(existing).toEqual({
      displayName: 'Manual model',
      enabled: false,
      id: 'entry-2',
      manual: true,
      modelId: 'manual-model',
      provider: 'ollama'
    })
    expect(models.getLibrary().models.map(({ modelId }) => modelId)).toEqual([
      'manual-model',
      'fetched-model'
    ])
  })

  it('user gets a chat configuration when the model is enabled, then disabled states fail selection', async () => {
    const models = await createModels()
    await enableOllama(models)
    await models.addModel({ provider: 'ollama', modelId: 'qwen3:8b' })

    await setModelEnabled(models, 'entry-1', false)
    await models.saveLibrary({ ...models.getLibrary(), selectedModelId: 'entry-1' })
    expect(models.getChatConfigurationForModelEntry('entry-1')).toBeNull()
    expect(() => models.resolveForSession(null)).toThrow(ModelSelectionError)

    await setModelEnabled(models, 'entry-1', true)
    expect(models.resolveForSession(null).configuration).toEqual({
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      modelId: 'qwen3:8b'
    })

    await setModelEnabled(models, 'entry-1', false)
    expect(models.getChatConfigurationForModelEntry('entry-1')).toBeNull()
    expect(() => models.resolveForSession(null)).toThrow(ModelSelectionError)

    await setModelEnabled(models, 'entry-1', true)
    await enableOllama(models, false)
    expect(models.getChatConfigurationForModelEntry('entry-1')).toBeNull()
    expect(() => models.resolveForSession(null)).toThrow(ModelSelectionError)
  })

  it('user gets a chat configuration when selecting from a custom provider, then baseUrl and headers apply', async () => {
    const models = await createModels()
    await models.saveLibrary({
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: true }],
      customProviders: [
        {
          apiFormat: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          enabled: true,
          headers: { 'X-Client': 'Mico' },
          icon: 'cloud',
          id: 'example-ai',
          name: 'Example AI'
        }
      ],
      enabledProviderIds: ['ollama', 'example-ai'],
      models: [
        {
          id: 'entry-1',
          provider: 'example-ai',
          modelId: 'gpt-5.6',
          displayName: 'GPT-5.6',
          enabled: true
        }
      ],
      selectedModelId: 'entry-1',
      selectedProviderId: 'example-ai'
    })

    expect(models.resolveForSession(null).configuration).toEqual({
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      headers: { 'X-Client': 'Mico' },
      modelId: 'gpt-5.6'
    })
    expect(models.getChatConfigurationForModelEntry('entry-1')).toEqual({
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      headers: { 'X-Client': 'Mico' },
      modelId: 'gpt-5.6'
    })
  })

  it('user sees the legacy JSON deleted when the library initializes, then its providers are not imported', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'mico-provider-legacy-'))
    const legacyPath = join(userDataPath, 'providers.json')
    try {
      await writeFile(
        legacyPath,
        JSON.stringify({ configurations: [{ provider: 'openai-responses' }] })
      )

      const models = await createModels({ userDataPath })

      await expect(access(legacyPath)).rejects.toThrow(/ENOENT/)
      expect(models.getLibrary().configurations).not.toContainEqual(
        expect.objectContaining({ provider: 'openai-responses' })
      )
    } finally {
      for (const instance of openModels.splice(0)) instance.close()
      await rm(userDataPath, { force: true, recursive: true })
    }
  })

  it('user closes the model store when shutting down, then storage disconnects and cache resets on reopen', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'mico-provider-close-'))
    try {
      const database = new ProviderDatabase({
        getUserDataPath: () => userDataPath,
        openDatabase: (path) => new Database(path)
      })
      const models = await createModels({ database, userDataPath })
      // Calling initialize twice is idempotent and preserves open state.
      await models.initialize()
      await selectOllamaModel(models, 'qwen3:8b')
      const beforeClose = models.resolveForSession(null)

      models.close()
      models.close()
      expect(() => models.getLibrary()).toThrow('Provider database is not initialized.')

      await models.initialize()
      const afterReopen = models.resolveForSession(null)
      expect(afterReopen.provider).not.toBe(beforeClose.provider)
      expect(afterReopen.configuration.modelId).toBe('qwen3:8b')
    } finally {
      for (const instance of openModels.splice(0)) instance.close()
      await rm(userDataPath, { force: true, recursive: true })
    }
  })

  it('user edits pricing and display capability badges when a profile exists, then retry digest and provider cache stay intact', async () => {
    const models = await createModels()
    const entry = await selectOllamaModel(models, 'qwen3:8b')
    const first = models.resolveForSession(null)
    const profile = models.toProfile(first.configuration, entry.id, 'high')

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((item) =>
        item.id === entry.id
          ? {
              ...item,
              capabilities: { vision: true, toolCalling: true },
              pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 }
            }
          : item
      )
    })

    const afterMetadataEdit = models.resolveForProfile(profile)
    expect(afterMetadataEdit.provider).toBe(first.provider)
    expect(models.getLibrary().models[0]).toMatchObject({
      capabilities: { vision: true, toolCalling: true },
      pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 }
    })

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((item) =>
        item.id === entry.id
          ? {
              ...item,
              parameters: { topP: 0.9, thinkingBudget: 16_384, extraBody: { keep_alive: '5m' } },
              capabilities: { vision: true, toolCalling: true, reasoningLevels: ['low', 'high'] }
            }
          : item
      )
    })

    expect(() => models.resolveForProfile(profile)).toThrow(/configuration changed/)
    const afterWireEdit = models.resolveForSession(null)
    expect(afterWireEdit.provider).not.toBe(first.provider)
    expect(afterWireEdit.configuration.parameters).toEqual({
      topP: 0.9,
      thinkingBudget: 16_384,
      extraBody: { keep_alive: '5m' },
      reasoningLevels: ['low', 'high']
    })
  })

  it('user disables reasoning or restricts levels on a model when reading capabilities, then overrides apply', async () => {
    const baseCaps: ModelReasoningCapabilities = {
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium'
    }
    const models = await createModels({
      createChatProvider: () => createFakeProvider(baseCaps)
    })
    const entry = await selectOllamaModel(models, 'qwen3:8b')

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models
        .getLibrary()
        .models.map((item) =>
          item.id === entry.id
            ? { ...item, capabilities: { reasoning: true, reasoningLevels: ['low', 'high'] } }
            : item
        )
    })
    expect(await models.getCapabilities(entry.id)).toEqual({
      availability: 'supported',
      selectableEfforts: ['none', 'low', 'high'],
      defaultEffort: 'high'
    })

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models
        .getLibrary()
        .models.map((item) =>
          item.id === entry.id ? { ...item, capabilities: { reasoning: false } } : item
        )
    })
    expect(await models.getCapabilities(entry.id)).toBeNull()
  })

  it('user syncs models with discovered metadata when refreshing, then new models seed metadata and edited models keep overrides', async () => {
    const models = await createModels()
    await enableOllama(models)
    await models.syncModels({
      provider: 'ollama',
      models: [
        {
          modelId: 'claude-sonnet',
          displayName: 'Claude Sonnet',
          contextWindow: 200_000,
          maxTokens: 16_384,
          capabilities: { vision: true, toolCalling: true, reasoning: true },
          pricing: { inputPerMTok: 3, outputPerMTok: 15 }
        }
      ]
    })

    const initial = models.getLibrary().models[0]
    expect(initial).toMatchObject({
      parameters: { contextWindow: 200_000, maxTokens: 16_384 },
      capabilities: { vision: true, toolCalling: true, reasoning: true },
      pricing: { inputPerMTok: 3, outputPerMTok: 15 }
    })

    await models.saveLibrary({
      ...models.getLibrary(),
      models: models.getLibrary().models.map((item) => ({
        ...item,
        parameters: { ...item.parameters, temperature: 0.4 },
        capabilities: { vision: false, reasoning: true, reasoningLevels: ['high'] },
        pricing: { inputPerMTok: 5, outputPerMTok: 20 }
      }))
    })

    await models.syncModels({
      provider: 'ollama',
      models: [
        {
          modelId: 'claude-sonnet',
          displayName: 'Claude Sonnet',
          contextWindow: 128_000,
          capabilities: { vision: true },
          pricing: { inputPerMTok: 1, outputPerMTok: 2 }
        }
      ]
    })

    expect(models.getLibrary().models[0]).toMatchObject({
      parameters: { contextWindow: 200_000, maxTokens: 16_384, temperature: 0.4 },
      capabilities: { vision: false, reasoning: true, reasoningLevels: ['high'] },
      pricing: { inputPerMTok: 5, outputPerMTok: 20 }
    })
  })

  it('user resolves a fast Stage-1 model when configured or on the same provider, then third-party providers never leak prompts', async () => {
    const models = await createModels()
    await models.saveLibrary({
      configurations: [
        {
          provider: 'anthropic-compatible',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'anth-key',
          enabled: true
        },
        {
          provider: 'openai-responses',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'openai-key',
          enabled: true
        }
      ],
      customProviders: [
        {
          id: 'custom-gateway-a',
          name: 'Gateway A',
          apiFormat: 'openai-compatible',
          baseUrl: 'https://a.example.com/v1',
          apiKey: 'a-key',
          enabled: true,
          headers: {},
          icon: 'cloud'
        },
        {
          id: 'custom-gateway-b',
          name: 'Gateway B',
          apiFormat: 'openai-compatible',
          baseUrl: 'https://b.example.com/v1',
          apiKey: 'b-key',
          enabled: true,
          headers: {},
          icon: 'cloud'
        }
      ],
      enabledProviderIds: [
        'anthropic-compatible',
        'openai-responses',
        'custom-gateway-a',
        'custom-gateway-b'
      ],
      models: [
        {
          id: 'anth-sonnet',
          provider: 'anthropic-compatible',
          modelId: 'claude-sonnet-4-5',
          displayName: 'Claude Sonnet',
          enabled: true
        },
        {
          id: 'anth-haiku',
          provider: 'anthropic-compatible',
          modelId: 'claude-3-5-haiku-latest',
          displayName: 'Claude Haiku',
          enabled: true
        },
        {
          id: 'openai-pro',
          provider: 'openai-responses',
          modelId: 'gpt-5.2',
          displayName: 'GPT-5.2',
          enabled: true
        },
        {
          id: 'openai-mini-disabled',
          provider: 'openai-responses',
          modelId: 'gpt-4o-mini',
          displayName: 'GPT-4o Mini',
          enabled: false
        },
        {
          id: 'gw-a-large',
          provider: 'custom-gateway-a',
          modelId: 'frontier-large',
          displayName: 'Gateway A Large',
          enabled: true
        },
        {
          id: 'gw-b-flash',
          provider: 'custom-gateway-b',
          modelId: 'gemini-2.5-flash',
          displayName: 'Gateway B Flash',
          enabled: true
        }
      ],
      selectedModelId: 'anth-sonnet',
      selectedProviderId: 'anthropic-compatible'
    })

    const anthActive = models.getChatConfigurationForModelEntry('anth-sonnet') ?? undefined
    const openaiActive = models.getChatConfigurationForModelEntry('openai-pro') ?? undefined
    const gwAActive = models.getChatConfigurationForModelEntry('gw-a-large') ?? undefined

    // Priority 1: explicit preferredEntryId always resolves via resolveBackgroundModel.
    const explicit = models.resolveFastModel('gw-b-flash', anthActive)
    expect(explicit?.modelEntryId).toBe('gw-b-flash')
    expect(explicit?.configuration.modelId).toBe('gemini-2.5-flash')

    // Priority 2: enabled fast-tier model on the same provider is chosen automatically.
    const sameProvider = models.resolveFastModel(undefined, anthActive)
    expect(sameProvider?.modelEntryId).toBe('anth-haiku')
    expect(sameProvider?.configuration.provider).toBe('anthropic-compatible')

    // Priority 3: disabled fast model on same provider or fast model on ANOTHER provider returns undefined.
    expect(models.resolveFastModel(undefined, openaiActive)).toBeUndefined()
    expect(models.resolveFastModel(undefined, gwAActive)).toBeUndefined()
    expect(models.resolveFastModel(undefined, undefined)).toBeUndefined()
  })

  it('user binds secret headers when plain headers differ only in casing, then secret bindings replace the plain duplicates', async () => {
    const secretMap = new Map<string, string>([
      ['00000000-0000-4000-8000-000000000001', 'vault-auth-token-v1'],
      ['00000000-0000-4000-8000-000000000002', 'vault-api-key-v1']
    ])
    let discoveredConfig: ProviderConfiguration | undefined
    const models = await createModels({
      discoverModels: async (configuration) => {
        discoveredConfig = configuration
        return []
      },
      secretResolver: {
        isEncryptionAvailable: () => true,
        resolve: (id) => secretMap.get(id) ?? null
      }
    })

    const providerConfig: ProviderConfiguration = {
      provider: 'openai-compatible',
      baseUrl: 'https://gateway.example.test/v1',
      enabled: true,
      headers: {
        authorization: 'Bearer stale-plain-token',
        'X-API-KEY': 'stale-plain-key',
        'X-Tenant': 'acme'
      },
      secretHeaders: [
        {
          name: 'Authorization',
          secretId: '00000000-0000-4000-8000-000000000001',
          prefix: 'Bearer '
        },
        {
          name: 'x-api-key',
          secretId: '00000000-0000-4000-8000-000000000002',
          prefix: ''
        }
      ]
    }

    await models.discoverModels(providerConfig)
    expect(discoveredConfig?.headers).toEqual({
      'X-Tenant': 'acme',
      Authorization: 'Bearer vault-auth-token-v1',
      'x-api-key': 'vault-api-key-v1'
    })
    expect(Object.keys(discoveredConfig?.headers ?? {})).toEqual([
      'X-Tenant',
      'Authorization',
      'x-api-key'
    ])

    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [providerConfig],
      enabledProviderIds: ['openai-compatible'],
      models: [
        {
          id: 'entry-secret-hdr',
          provider: 'openai-compatible',
          modelId: 'gpt-5.6',
          displayName: 'GPT-5.6',
          enabled: true
        }
      ],
      selectedModelId: 'entry-secret-hdr',
      selectedProviderId: 'openai-compatible'
    })

    const resolvedBeforeRotation = models.resolveForSession(null)
    expect(resolvedBeforeRotation.configuration.headers).toEqual({
      'X-Tenant': 'acme',
      Authorization: 'Bearer vault-auth-token-v1',
      'x-api-key': 'vault-api-key-v1'
    })
    const profile = models.toProfile(
      resolvedBeforeRotation.configuration,
      'entry-secret-hdr',
      'default'
    )

    // Rotating the vaulted header secrets must keep the retry profile digest intact.
    secretMap.set('00000000-0000-4000-8000-000000000001', 'vault-auth-token-v2')
    secretMap.set('00000000-0000-4000-8000-000000000002', 'vault-api-key-v2')
    const resolvedAfterRotation = models.resolveForProfile(profile)
    expect(resolvedAfterRotation.configuration.headers).toEqual({
      'X-Tenant': 'acme',
      Authorization: 'Bearer vault-auth-token-v2',
      'x-api-key': 'vault-api-key-v2'
    })
  })

  it('user sees scrubbed errors when a provider rejects with raw, URL-encoded, or structured secrets, then clean errors stay intact', async () => {
    const apiSecret = 'vault/key+secret=987654321'
    const headerSecret = 'hdr-secret-alpha-1234'
    const cleanError = new TypeError('Endpoint unreachable')
    let nextError: Error = cleanError

    const models = await createModels({
      discoverModels: async () => {
        throw nextError
      },
      secretResolver: {
        isEncryptionAvailable: () => true,
        resolve: (id) => {
          if (id === '00000000-0000-4000-8000-000000000010') return apiSecret
          if (id === '00000000-0000-4000-8000-000000000011') return headerSecret
          return null
        }
      }
    })

    const configuration: ProviderConfiguration = {
      provider: 'openai-compatible',
      baseUrl: 'https://gateway.example.test/v1',
      apiKeySecretId: '00000000-0000-4000-8000-000000000010',
      secretHeaders: [
        {
          name: 'X-Custom-Auth',
          secretId: '00000000-0000-4000-8000-000000000011',
          prefix: 'Bearer '
        }
      ]
    }

    // Errors without secrets preserve the original Error instance untouched.
    await expect(models.discoverModels(configuration)).rejects.toBe(cleanError)

    // Raw, URL-percent-encoded, and structured bearer secrets are all redacted while preserving Error.name.
    const leaked = new Error(
      `Upstream rejected raw=${apiSecret} encoded=${encodeURIComponent(apiSecret)} header=${headerSecret} auth="Bearer sk-live-1234567890abcdef1234567890"`
    )
    leaked.name = 'ProviderError'
    nextError = leaked

    let caught: unknown
    try {
      await models.discoverModels(configuration)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    if (!(caught instanceof Error)) throw new Error('Expected sanitized Error')
    expect(caught.name).toBe('ProviderError')
    expect(caught.message).not.toContain(apiSecret)
    expect(caught.message).not.toContain(encodeURIComponent(apiSecret))
    expect(caught.message).not.toContain(headerSecret)
    expect(caught.message).not.toContain('sk-live-1234567890abcdef1234567890')
    expect(caught.message).toContain('[REDACTED_SECRET]')

    // Missing vault or missing secret still surfaces as ModelSelectionError.
    const withoutVault = await createModels()
    await expect(withoutVault.discoverModels(configuration)).rejects.toThrow(ModelSelectionError)
    const missingSecret = await createModels({
      secretResolver: {
        isEncryptionAvailable: () => true,
        resolve: () => null
      }
    })
    await expect(missingSecret.discoverModels(configuration)).rejects.toThrow(ModelSelectionError)
  })
})
