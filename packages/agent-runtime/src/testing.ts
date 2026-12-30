import type { AgentEvent, ToolExecutionTrace } from '@mico/agent-core'
import {
  createFauxChatProvider,
  type FauxChatProvider,
  type FauxChatProviderOptions
} from '@mico/ai-providers/testing'
import { mkdir, mkdtemp, readFile, rm, writeFile as writeFsFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  createKernelTestHarness,
  type KernelTestHarness,
  type KernelTestHarnessOptions
} from '@mico/coding-agent/testing'
import { createAgentSession, type SessionOptions } from './presets'
import type { AgentSession } from './runtime/agent-session'

interface TestHarnessOptions
  extends Omit<SessionOptions, 'provider' | 'cwd'>,
    FauxChatProviderOptions {
  files?: Record<string, string>
}

interface TestHarness
  extends Pick<AgentSession, 'prompt' | 'getTotalUsage'>,
    Pick<FauxChatProvider, 'setResponses' | 'appendResponses'> {
  readonly cwd: string
  readonly provider: FauxChatProvider
  readonly session: AgentSession
  readonly events: readonly AgentEvent[]
  eventsOfType<T extends AgentEvent['type']>(type: T): readonly Extract<AgentEvent, { type: T }>[]
  readFile(relPath: string): Promise<string>
  writeFile(relPath: string, content: string): Promise<void>
  getAssistantTexts(): string[]
  getToolTraces(): readonly ToolExecutionTrace[]
  cleanup(): Promise<void>
}

/** Run trusted fixtures in a temporary workspace. Only this helper defaults to auto-approval. */
async function createTestHarness({
  files,
  responses,
  capabilities,
  defaultChunkSize,
  simulatePromptCache = true,
  policy,
  ...options
}: TestHarnessOptions = {}): Promise<TestHarness> {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-session-'))
  const writeFile = async (relPath: string, content: string): Promise<void> => {
    const target = join(cwd, relPath)
    await mkdir(dirname(target), { recursive: true })
    await writeFsFile(target, content, 'utf8')
  }
  const removeWorkspace = () => rm(cwd, { recursive: true, force: true })

  try {
    for (const [path, content] of Object.entries(files ?? {})) await writeFile(path, content)
    const provider = createFauxChatProvider({
      responses,
      capabilities,
      defaultChunkSize,
      simulatePromptCache
    })
    const session = await createAgentSession({
      ...options,
      provider,
      cwd,
      policy: { ...policy, approval: policy?.approval ?? 'auto-approve' }
    })
    const events: AgentEvent[] = []
    const unsubscribe = session.subscribe((event) => events.push(event))
    let cleanedUp = false

    return {
      cwd,
      provider,
      session,
      events,
      eventsOfType<T extends AgentEvent['type']>(type: T) {
        return events.filter(
          (event): event is Extract<AgentEvent, { type: T }> => event.type === type
        )
      },
      setResponses: (steps) => provider.setResponses(steps),
      appendResponses: (steps) => provider.appendResponses(steps),
      prompt: (text, promptOptions) => session.prompt(text, promptOptions),
      readFile: (relPath) => readFile(join(cwd, relPath), 'utf8'),
      writeFile,
      getAssistantTexts() {
        return session.history
          .messages()
          .filter((message) => message.role === 'assistant')
          .map((message) =>
            message.parts
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          )
          .filter((text) => text.length > 0)
      },
      getToolTraces: () =>
        events
          .filter((event) => event.type === 'tool_execution_end')
          .map((event) => event.execution.trace),
      getTotalUsage: () => session.getTotalUsage(),
      async cleanup() {
        if (cleanedUp) return
        cleanedUp = true
        unsubscribe()
        try {
          await session.dispose()
        } finally {
          await removeWorkspace()
        }
      }
    }
  } catch (error) {
    await removeWorkspace()
    throw error
  }
}

export { createKernelTestHarness, createTestHarness }
export type { KernelTestHarness, KernelTestHarnessOptions, TestHarness, TestHarnessOptions }
