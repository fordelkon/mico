import {
  mkdir,
  mkdtemp,
  readFile as readFsFile,
  rm,
  writeFile as writeFsFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentEvent, AggregatedUsage, ToolExecutionTrace } from '@mico/agent-core'
import type { ModelReasoningCapabilities } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  type FauxChatProvider,
  type FauxChatProviderOptions,
  type FauxTurnStep
} from '@mico/ai-providers/testing'
import {
  type AgentSession,
  type AgentSessionOptions,
  type AgentSessionPromptOptions,
  type AgentSessionTurnResult,
  createAgentSession
} from '@mico/coding-agent'

interface TestHarnessOptions
  extends Omit<AgentSessionOptions, 'provider' | 'cwd' | 'tree' | 'jsonlStore'> {
  files?: Record<string, string>
  responses?: readonly FauxTurnStep[]
  capabilities?: ModelReasoningCapabilities | null
  defaultChunkSize?: number
  simulatePromptCache?: boolean
}

interface TestHarness {
  readonly cwd: string
  readonly provider: FauxChatProvider
  readonly session: AgentSession
  readonly events: readonly AgentEvent[]
  eventsOfType<T extends AgentEvent['type']>(type: T): readonly Extract<AgentEvent, { type: T }>[]
  setResponses(steps: readonly FauxTurnStep[]): void
  appendResponses(steps: readonly FauxTurnStep[]): void
  prompt(text: string, options?: AgentSessionPromptOptions): Promise<AgentSessionTurnResult>
  readFile(relPath: string): Promise<string>
  writeFile(relPath: string, content: string): Promise<void>
  getAssistantTexts(): string[]
  getToolTraces(): readonly ToolExecutionTrace[]
  getTotalUsage(): AggregatedUsage
  cleanup(): Promise<void>
}

/**
 * Deterministic eval and test harness over an isolated temporary workspace backed by the
 * unified production `createAgentSession` engine and `createFauxChatProvider`.
 *
 * Defaults to `approval: 'auto-approve'` exclusively for test/eval ergonomics while
 * production presets remain fail-closed (`'deny-all'`).
 */
async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-eval-harness-'))

  try {
    if (options.files) {
      for (const [relPath, content] of Object.entries(options.files)) {
        const targetPath = join(cwd, relPath)
        await mkdir(dirname(targetPath), { recursive: true })
        await writeFsFile(targetPath, content, 'utf8')
      }
    }

    const providerOptions: FauxChatProviderOptions = {
      simulatePromptCache: options.simulatePromptCache ?? true
    }
    if (options.responses !== undefined) providerOptions.responses = options.responses
    if (options.capabilities !== undefined) providerOptions.capabilities = options.capabilities
    if (options.defaultChunkSize !== undefined) {
      providerOptions.defaultChunkSize = options.defaultChunkSize
    }
    const provider = createFauxChatProvider(providerOptions)

    const {
      files: _files,
      responses: _responses,
      capabilities: _capabilities,
      defaultChunkSize: _defaultChunkSize,
      simulatePromptCache: _simulatePromptCache,
      ...restOptions
    } = options

    const sessionOptions: AgentSessionOptions = {
      ...restOptions,
      provider,
      cwd,
      discoverGuidance: options.discoverGuidance ?? false,
      discoverSkills: options.discoverSkills ?? false,
      approval: options.approval ?? 'auto-approve',
      toolProfile: options.toolProfile ?? 'minimal',
      promptPreset: options.promptPreset ?? 'minimal'
    }

    const session = await createAgentSession(sessionOptions)
    const recordedEvents: AgentEvent[] = []
    const recordedToolTraces: ToolExecutionTrace[] = []
    const unsubscribe = session.subscribe((event) => {
      recordedEvents.push(event)
      if (event.type === 'tool_execution_end') {
        recordedToolTraces.push(event.execution.trace)
      }
    })

    let cleanedUp = false

    return {
      cwd,
      provider,
      session,
      events: recordedEvents,

      eventsOfType<T extends AgentEvent['type']>(
        type: T
      ): readonly Extract<AgentEvent, { type: T }>[] {
        const matched: Extract<AgentEvent, { type: T }>[] = []
        for (const event of recordedEvents) {
          if (event.type === type) {
            // SAFETY: exact discriminant equality `event.type === type` narrows event to the requested variant.
            matched.push(event as Extract<AgentEvent, { type: T }>)
          }
        }
        return matched
      },

      setResponses(steps) {
        provider.setResponses(steps)
      },

      appendResponses(steps) {
        provider.appendResponses(steps)
      },

      prompt(
        text: string,
        promptOptions?: AgentSessionPromptOptions
      ): Promise<AgentSessionTurnResult> {
        return session.prompt(text, promptOptions)
      },

      readFile(relPath: string): Promise<string> {
        return readFsFile(join(cwd, relPath), 'utf8')
      },

      async writeFile(relPath: string, content: string): Promise<void> {
        const targetPath = join(cwd, relPath)
        await mkdir(dirname(targetPath), { recursive: true })
        await writeFsFile(targetPath, content, 'utf8')
      },

      getAssistantTexts(): string[] {
        return session
          .getMessages()
          .filter((message) => message.role === 'assistant')
          .map((message) =>
            message.parts
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          )
          .filter((text) => text.length > 0)
      },

      getToolTraces(): readonly ToolExecutionTrace[] {
        return [...recordedToolTraces]
      },

      getTotalUsage(): AggregatedUsage {
        return session.getTotalUsage()
      },

      async cleanup(): Promise<void> {
        if (cleanedUp) return
        cleanedUp = true
        unsubscribe()
        try {
          await session.dispose()
        } finally {
          await rm(cwd, { recursive: true, force: true })
        }
      }
    }
  } catch (error) {
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
}

export type { TestHarness, TestHarnessOptions }
export { createTestHarness }
