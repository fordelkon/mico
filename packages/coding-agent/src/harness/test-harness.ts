import type { AgentEvent, AggregatedUsage, ToolExecutionTrace } from '@mico/agent-core'
import { createFauxChatProvider, type FauxChatProviderOptions } from '@mico/ai-providers'
import {
  mkdir,
  mkdtemp,
  readFile as readFsFile,
  rm,
  writeFile as writeFsFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  HarnessPromptOptions,
  HarnessTurnResult,
  TestHarness,
  TestHarnessOptions,
  WorkspaceHarnessOptions
} from './types'
import { createWorkspaceHarness } from './workspace-harness'

/** Level-5 deterministic eval and test harness over an isolated temporary workspace. */
async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-harness-'))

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

    const harnessOptions: WorkspaceHarnessOptions = {
      ...restOptions,
      provider,
      cwd,
      discoverGuidance: options.discoverGuidance ?? false,
      discoverSkills: options.discoverSkills ?? false,
      approval: options.approval ?? 'auto-approve',
      toolProfile: options.toolProfile ?? 'minimal'
    }

    const harness = await createWorkspaceHarness(harnessOptions)
    const recordedEvents: AgentEvent[] = []
    const recordedToolTraces: ToolExecutionTrace[] = []
    const unsubscribe = harness.subscribe((event) => {
      recordedEvents.push(event)
      if (event.type === 'tool_execution_end') {
        recordedToolTraces.push(event.execution.trace)
      }
    })

    let cleanedUp = false

    return {
      cwd,
      provider,
      harness,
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

      prompt(text: string, promptOptions?: HarnessPromptOptions): Promise<HarnessTurnResult> {
        return harness.prompt(text, promptOptions)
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
        return harness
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
        return harness.getTotalUsage()
      },

      async cleanup(): Promise<void> {
        if (cleanedUp) return
        cleanedUp = true
        unsubscribe()
        try {
          await harness.dispose()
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

export { createTestHarness }
