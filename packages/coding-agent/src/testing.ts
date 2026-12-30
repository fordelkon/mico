import type { ToolExecutionTrace } from '@mico/agent-core'
import {
  createFauxChatProvider,
  type FauxChatProvider,
  type FauxChatProviderOptions
} from '@mico/ai-providers/testing'
import { mkdir, mkdtemp, readFile, rm, writeFile as writeFsFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  createSession,
  type CreateSessionOptions,
  type KernelAgentSession,
  type SessionEvent
} from './kernel'

interface KernelTestHarnessOptions
  extends Omit<CreateSessionOptions, 'provider' | 'cwd'>,
    FauxChatProviderOptions {
  readonly files?: Record<string, string>
}

interface KernelTestHarness
  extends Pick<KernelAgentSession, 'prompt' | 'getUsage'>,
    Pick<FauxChatProvider, 'setResponses' | 'appendResponses'> {
  readonly cwd: string
  readonly provider: FauxChatProvider
  readonly session: KernelAgentSession
  readonly events: readonly SessionEvent[]
  readFile(relPath: string): Promise<string>
  writeFile(relPath: string, content: string): Promise<void>
  getAssistantTexts(): Promise<string[]>
  getToolTraces(): readonly ToolExecutionTrace[]
  cleanup(): Promise<void>
}

/**
 * Lightweight test harness over the minimal 6-concept `@mico/coding-agent` kernel.
 * Defaults to `'auto-approve'` for trusted fixtures; zero assembled `CodingAgent` overhead.
 */
async function createKernelTestHarness({
  files,
  responses,
  capabilities,
  protocolCapabilities,
  provider: providerKind,
  modelId,
  defaultChunkSize,
  simulatePromptCache = true,
  policy = 'auto-approve',
  ...options
}: KernelTestHarnessOptions = {}): Promise<KernelTestHarness> {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-kernel-session-'))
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
      protocolCapabilities,
      provider: providerKind,
      modelId,
      defaultChunkSize,
      simulatePromptCache
    })
    const session = await createSession({
      ...options,
      provider,
      cwd,
      policy
    })
    const events: SessionEvent[] = []
    const unsubscribe = session.subscribe((event) => events.push(event))
    let cleanedUp = false

    return {
      cwd,
      provider,
      session,
      events,
      setResponses: (steps) => provider.setResponses(steps),
      appendResponses: (steps) => provider.appendResponses(steps),
      prompt: (input, promptOptions) => session.prompt(input, promptOptions),
      getUsage: () => session.getUsage(),
      readFile: (relPath) => readFile(join(cwd, relPath), 'utf8'),
      writeFile,
      async getAssistantTexts() {
        const messages = await session.history.messages()
        return messages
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

export { createKernelTestHarness }
export type { KernelTestHarness, KernelTestHarnessOptions }
