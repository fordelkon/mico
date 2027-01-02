import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Models } from '@main/ai/models'
import { ProviderDatabase } from '@main/data/providers/database'
import { SessionDatabase } from '@main/data/sessions/database'
import {
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderMessage,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import type { CodingAgent } from '@mico/coding-agent'
import type {
  ExecutionProfileSnapshot,
  SkillSource,
  TurnStartRequest,
  TurnStreamEvent
} from '@mico/protocol'
import Database from 'better-sqlite3'
import { SqliteSessionStore } from '../store/sqlite-session-store'

const temporaryPaths: string[] = []
const connections: Database.Database[] = []

const TEST_PROFILE: ExecutionProfileSnapshot = {
  modelEntryId: 'ollama:qwen3',
  providerId: 'ollama',
  modelId: 'qwen3:8b',
  thinkingEffort: 'default',
  configurationDigest: 'configuration-digest'
}

const toolCallAssistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
  role: 'assistant',
  parts: [
    { type: 'tool-call', toolCallId: 'read', toolName: 'Read', argumentsJson: '{"file_path":"a"}' }
  ]
}
const toolCallResult = {
  type: 'tool-result' as const,
  toolCallId: 'read',
  toolName: 'Read',
  output: 'contents',
  isError: false
}
const toolCallTrace = {
  toolCallId: 'read',
  toolName: 'Read',
  input: { file_path: 'a' },
  output: 'contents',
  isError: false,
  startedAt: 1,
  finishedAt: 2
}
const TOOL_CALL_FIXTURE = {
  assistant: toolCallAssistant,
  result: toolCallResult,
  trace: toolCallTrace,
  settlement: { index: 1, result: toolCallResult, trace: toolCallTrace }
} as const

const USER_SKILL_SOURCES = [
  'user-agents',
  'user-claude',
  'user-config-agents',
  'user-codex',
  'user-cursor',
  'user-gemini'
] as const satisfies readonly SkillSource[]

const isolatedSkillPreferences = () => ({
  disabledSources: USER_SKILL_SOURCES,
  disabledSkills: []
})

const disableTitles = () => ({ enabled: false, instructions: '' })

async function createTemporaryWorkspace(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporaryPaths.push(path)
  return path
}

async function openSessionDatabase(directory = ':memory:'): Promise<SessionDatabase> {
  const database = new SessionDatabase({ getUserDataPath: () => directory })
  await database.initialize()
  connections.push(database.connection)
  return database
}

async function removeTemporaryPaths(): Promise<void> {
  for (const connection of connections.splice(0)) {
    if (connection.open) connection.close()
  }
  await Promise.all(
    temporaryPaths.splice(0).map((path) =>
      rm(path, {
        force: true,
        recursive: true,
        maxRetries: process.platform === 'win32' ? 10 : 0,
        retryDelay: 100
      })
    )
  )
}

const defaultConfiguration: ChatProviderConfiguration = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3:8b'
}

/** Real model selection and persistence with only the external provider stream replaced. */
async function createModels(
  createChatProvider: (configuration: ChatProviderConfiguration) => ChatProvider,
  configuration: ChatProviderConfiguration = defaultConfiguration,
  modelEntryId = 'ollama:qwen3'
): Promise<Models> {
  const directory = await createTemporaryWorkspace('mico-conversation-models-')
  const database = new ProviderDatabase({
    getUserDataPath: () => directory,
    openDatabase: () => new Database(':memory:')
  })
  const models = new Models({ database, createChatProvider })
  await models.initialize()
  connections.push(database.connection)
  const { modelId, ...providerConfiguration } = configuration
  await models.saveLibrary({
    configurations: [{ ...providerConfiguration, enabled: true }],
    customProviders: [],
    enabledProviderIds: [configuration.provider],
    models: [
      {
        id: modelEntryId,
        provider: configuration.provider,
        modelId,
        displayName: modelId,
        enabled: true
      }
    ],
    selectedModelId: modelEntryId,
    selectedProviderId: configuration.provider
  })
  return models
}

interface SessionStoreOptions {
  directory?: string
  createId?: () => string
  now?: () => number
  assertSessionIdle?: (sessionId: string) => void
}

async function createSessionStore(options: SessionStoreOptions = {}): Promise<{
  database: SessionDatabase
  runtime: SqliteSessionStore
}> {
  const database = await openSessionDatabase(options.directory)
  const runtime = new SqliteSessionStore({
    database,
    createId: options.createId,
    now: options.now,
    assertSessionIdle: options.assertSessionIdle
  })
  return { database, runtime }
}

function streamFrom(parts: readonly ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
      yield* parts
    }
  }
}

function textReply(text: string): AsyncIterable<ProviderStreamPart> {
  return streamFrom([
    { type: 'text-delta', id: 'answer', delta: text },
    providerFinish({ reason: 'stop' })
  ])
}

function runTurn(
  agent: Pick<CodingAgent, 'startTurn'>,
  request: TurnStartRequest,
  onEvent?: (event: TurnStreamEvent) => void
): Promise<TurnStreamEvent[]> {
  return new Promise((resolve) => {
    const events: TurnStreamEvent[] = []
    agent.startTurn({ ownerId: 'window', request }, (event) => {
      events.push(event)
      onEvent?.(event)
      if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled')
        resolve(events)
    })
  })
}

/** A provider request is a title request when it uses the documented one-line title contract. */
function isTitleStream(input: Parameters<ChatProvider['stream']>[0]): boolean {
  const firstPart = input.messages[0]?.parts[0]
  return (
    input.messages[0]?.role === 'system' &&
    firstPart?.type === 'text' &&
    firstPart.text.includes('Output exactly one title on one line only.')
  )
}

export {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  isTitleStream,
  openSessionDatabase,
  removeTemporaryPaths,
  runTurn,
  streamFrom,
  TEST_PROFILE,
  TOOL_CALL_FIXTURE,
  textReply
}
