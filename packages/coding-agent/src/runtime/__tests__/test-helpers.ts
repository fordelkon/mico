import type { ChatProvider } from '@mico/ai-providers'
import type { ExecutionProfileSnapshot, TurnStreamEvent } from '@mico/protocol'
import { vi } from 'vitest'
import type { TurnRunHandle } from '../../ports/session-store'
import type { CodingAgent } from '../coding-agent'
import type { SessionModels } from '../session/model-profile'
import type { TurnExecutionHooks } from '../turn/executor'

export const TEST_PROFILE: ExecutionProfileSnapshot = {
  modelEntryId: 'model',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'default',
  configurationDigest: 'configuration'
}

export const TEST_CONFIGURATION = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3'
}

export function createTestModels(provider: ChatProvider): SessionModels {
  const getConfiguration = () => TEST_CONFIGURATION
  const resolve = () => ({
    provider,
    configuration: getConfiguration(),
    modelEntryId: TEST_PROFILE.modelEntryId
  })
  return {
    resolveForSession: resolve,
    resolveForProfile: resolve,
    getCapabilities: () => provider.getModelCapabilities(),
    getChatConfigurationForModelEntry: getConfiguration,
    toProfile: (_configuration, _modelEntryId, thinkingEffort) => ({
      ...TEST_PROFILE,
      thinkingEffort
    })
  }
}

export function collectTurnEvents() {
  const events: TurnStreamEvent[] = []
  const terminal = Promise.withResolvers<void>()
  return {
    events,
    terminal: terminal.promise,
    emit: (event: TurnStreamEvent): void => {
      events.push(event)
      if (event.type === 'cancelled' || event.type === 'error' || event.type === 'finish') {
        terminal.resolve()
      }
    }
  }
}

export async function runAgentTurn(
  agent: CodingAgent,
  sessionId: string,
  requestId: string,
  text: string,
  hooks?: TurnExecutionHooks
): Promise<TurnStreamEvent[]> {
  const recorded = collectTurnEvents()
  agent.startTurn(
    {
      ownerId: 'window-1',
      request: {
        sessionId,
        requestId,
        userMessage: { role: 'user', parts: [{ type: 'text', text }] }
      }
    },
    recorded.emit,
    undefined,
    hooks
  )
  await recorded.terminal
  return recorded.events
}

export function createMockTurnHandle(cwd: string | null): TurnRunHandle {
  return {
    turnId: 'turn-1',
    runId: 'run-1',
    cwd,
    projectId: cwd ? 'project' : null,
    replayMessages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect files' }] }],
    contextMessages: undefined,
    profile: { ...TEST_PROFILE, thinkingEffort: 'none' },
    shouldGenerateTitle: false,
    recordModelStep: vi.fn<TurnRunHandle['recordModelStep']>(),
    recordToolExecutionStarted: vi.fn<TurnRunHandle['recordToolExecutionStarted']>(),
    recordToolExecutionSettled: vi.fn<TurnRunHandle['recordToolExecutionSettled']>(),
    recordContext: vi.fn<TurnRunHandle['recordContext']>(),
    complete: vi.fn<TurnRunHandle['complete']>(),
    fail: vi.fn<TurnRunHandle['fail']>(),
    cancel: vi.fn<TurnRunHandle['cancel']>()
  }
}
