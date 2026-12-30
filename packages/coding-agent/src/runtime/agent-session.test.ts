import { StepLimitError, type AgentEvent, type TelemetrySpanEnd } from '@mico/agent-core'
import type { ChatProvider, ProviderStreamPart } from '@mico/ai-providers'
import { MAX_STEERING_UPDATES } from '@mico/protocol'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers/testing'
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createTestHarness, type TestHarness } from '../testing'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { defineExtension, type ExtensionErrorEvent } from '../extensions/types'
import { defineAgentTool, registerTool } from '../tools/contract'
import { WorkspaceSnapshotStore } from '../workspace/snapshot'
import { createLocalContextSnapshotExtension } from '../extensions/builtin/local-context-snapshot'
import { createAgentSession } from '../presets'
import { InMemorySessionStore } from '../session/memory-session-store'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { CompactionFailedError } from './agent-session'
import { CodingAgent } from './coding-agent'
import { createTestModels, runAgentTurn } from './test-helpers'

const activeTestSessions: TestHarness[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const active of activeTestSessions.splice(0)) {
    await active.cleanup()
  }
  await removeTemporaryPaths()
})

describe('AgentSession', () => {
  it('user requests a write when no approval handler is configured, then the file stays unchanged', async () => {
    const cwd = await createTemporaryWorkspace('mico-preset-deny-default-')
    await writeFile(join(cwd, 'note.txt'), 'original\n', 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Write', { file_path: 'note.txt', content: 'overwritten' }, 'w-deny')
        ]),
        fauxResponse('Write denied by default.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd
    })
    try {
      const result = await session.prompt('Try modifying note.txt')
      expect(result.toolTraces[0]?.isError).toBe(true)
      expect(result.toolTraces[0]?.errorKind).toBe('denied')
      expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('original\n')
    } finally {
      await session.dispose()
    }
  })

  it('user sets TurnExecutionPolicy allowAutoApprovalClassifier false when resolving policy, then classifier is never called', async () => {
    const cwd = await createTemporaryWorkspace('mico-policy-no-classifier-')
    await writeFile(join(cwd, 'target.txt'), 'before\n', 'utf8')
    const classifierSpy = vi.fn<() => Promise<{ decision: 'allow'; rationale: string }>>(
      async () => ({ decision: 'allow', rationale: 'auto' })
    )
    const approvalSpy = vi.fn<() => Promise<boolean>>(async () => false)

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Write', { file_path: 'target.txt', content: 'after\n' }, 'w-pol')
        ]),
        fauxResponse('Denied without classifier.')
      ]
    })
    const store = new InMemorySessionStore()
    const session = store.createSession({ cwd })
    const observed: AgentEvent[] = []
    const agent = new CodingAgent({
      runtime: store,
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      onAgentEvent: (_sessionId, _requestId, event) => observed.push(event),
      models: createTestModels(provider),
      requestApproval: approvalSpy,
      resolveTurnPolicy: () => ({
        allowAutoApprovalClassifier: false,
        classifyPermission: classifierSpy
      })
    })

    try {
      const events = await runAgentTurn(agent, session.id, 'write', 'Write target.txt')
      expect(events.at(-1)?.type).toBe('finish')
      expect(classifierSpy).not.toHaveBeenCalled()
      expect(approvalSpy).toHaveBeenCalledTimes(1)
      expect(observed.find((event) => event.type === 'tool_execution_end')).toMatchObject({
        execution: { trace: { errorKind: 'denied' } }
      })
      expect(await readFile(join(cwd, 'target.txt'), 'utf8')).toBe('before\n')
    } finally {
      await agent.drain()
      agent.dispose()
    }
  })

  it('user starts a new session when resetting, then step hooks see the new tree ID', async () => {
    const sessions: (string | undefined)[] = []
    const session = await createAgentSession({
      cwd: null,
      provider: createFauxChatProvider({ responses: [fauxResponse('One'), fauxResponse('Two')] }),
      extensions: [
        defineExtension({
          name: 'session-tracker',
          setup(api) {
            api.onBeforeModelStep(({ sessionId }) => {
              sessions.push(sessionId)
            })
          }
        })
      ]
    })

    try {
      const first = session.history.tree.header.id
      await session.prompt('First')
      session.reset()
      const second = session.history.tree.header.id
      await session.prompt('Second')

      expect(second).not.toBe(first)
      expect(sessions).toEqual([first, second])
    } finally {
      await session.dispose()
    }
  })

  it('user runs minimal preset in a workspace when ambient guidance exists, then disk discovery is skipped unless provided', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-ambient-')
    await writeFile(join(cwd, 'AGENTS.md'), 'SECRET_AMBIENT_GUIDANCE', 'utf8')
    const skillDir = join(cwd, '.agents', 'skills', 'ambient-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: ambient-skill\ndescription: Ambient skill\n---\nBody',
      'utf8'
    )

    const provider = createFauxChatProvider({
      responses: [fauxResponse('Ready.')],
      simulatePromptCache: true
    })
    const session = await createAgentSession({
      provider,
      cwd,
      context: {
        projectGuidance: 'EXPLICIT_GUIDANCE',
        appendSystemPrompt: 'APPENDED_HINT'
      }
    })

    try {
      expect(session.tools.list()).toEqual(['Read', 'Write', 'Edit', 'Bash'])
      const result = await session.prompt('Hello')

      expect(result.text).toBe('Ready.')
      expect(result.aborted).toBe(false)
      const sentMessages = provider.getState().requests[0]?.messages ?? []
      const systemMessage = sentMessages[0]
      expect(systemMessage?.role).toBe('system')
      const systemText = systemMessage?.parts[0]?.type === 'text' ? systemMessage.parts[0].text : ''
      expect(systemText).toContain('APPENDED_HINT')
      expect(systemText).not.toContain('EXPLICIT_GUIDANCE')
      expect(systemText).not.toContain('SECRET_AMBIENT_GUIDANCE')
      expect(systemText).not.toContain('ambient-skill')

      const attributedMessages = sentMessages.slice(1)
      expect(attributedMessages[0]?.role).toBe('user')
      const guidanceText =
        attributedMessages[0]?.parts[0]?.type === 'text' ? attributedMessages[0].parts[0].text : ''
      expect(guidanceText).toContain(
        'Context for the current user request; does not replace that request.'
      )
      expect(guidanceText).toContain('EXPLICIT_GUIDANCE')
      expect(JSON.stringify(sentMessages)).not.toContain('SECRET_AMBIENT_GUIDANCE')
      expect(JSON.stringify(sentMessages)).not.toContain('ambient-skill')
      expect(JSON.stringify(session.history.messages())).not.toContain('EXPLICIT_GUIDANCE')
    } finally {
      await session.dispose()
    }
  })

  it('user completes a multi-step coding loop when using Read Edit Write and Bash, then files traces and usage are recorded', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-loop-')
    await writeFile(join(cwd, 'app.ts'), 'export const value = 1\n', 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'app.ts' }, 'call-read')]),
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'app.ts',
              old_string: 'value = 1',
              new_string: 'value = 2'
            },
            'call-edit'
          )
        ]),
        fauxResponse([
          fauxToolCall('Write', { file_path: 'note.txt', content: 'updated\n' }, 'call-write')
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'cat note.txt' }, 'call-bash')]),
        fauxResponse('All four tools succeeded.')
      ],
      simulatePromptCache: true
    })

    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      context: {
        cacheRetention: 'short'
      }
    })

    try {
      const result = await session.prompt('Update app.ts and verify.')

      expect(result.text).toBe('All four tools succeeded.')
      expect(result.steps).toHaveLength(5)
      expect(result.toolTraces.map((trace) => trace.toolName)).toEqual([
        'Read',
        'Edit',
        'Write',
        'Bash'
      ])
      expect(result.toolTraces.every((trace) => !trace.isError)).toBe(true)
      expect(result.usage.stepsWithUsage).toBe(5)
      expect(result.usage.totalTokens).toBeGreaterThan(0)
      expect(session.getTotalUsage()).toEqual(result.usage)
      expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toBe('export const value = 2\n')
      expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('updated\n')
      expect(session.history.tree.size).toBe(10)
      expect(session.history.messages()).toHaveLength(10)
    } finally {
      await session.dispose()
    }
  })

  it('user sets deny-all or Auto approval when mutating tools run, then authorization policy is enforced', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-approval-')
    await writeFile(join(cwd, 'file.txt'), 'original\n', 'utf8')

    const denyProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { file_path: 'file.txt' }, 'c-read'),
          fauxToolCall('Write', { file_path: 'file.txt', content: 'changed' }, 'c-write')
        ]),
        fauxResponse('Write denied.')
      ]
    })
    const deniedSession = await createAgentSession({
      provider: denyProvider,
      cwd,
      policy: {
        approval: 'deny-all'
      }
    })
    try {
      const deniedResult = await deniedSession.prompt('Try writing')
      expect(deniedResult.toolTraces[0]?.isError).toBe(false)
      expect(deniedResult.toolTraces[1]?.isError).toBe(true)
      expect(deniedResult.toolTraces[1]?.errorKind).toBe('denied')
      expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('original\n')
    } finally {
      await deniedSession.dispose()
    }

    const approvalCalls: string[] = []
    const autoProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Write', { file_path: 'file.txt', content: 'accepted\n' }, 'c-write-2'),
          fauxToolCall('Bash', { command: 'echo blocked > blocked.txt' }, 'c-bash-2')
        ]),
        fauxResponse('Finished with Auto.')
      ]
    })
    const autoSession = await createAgentSession({
      provider: autoProvider,
      cwd,
      policy: {
        approvalMode: 'auto',
        approval: async (request) => {
          approvalCalls.push(request.toolName)
          return false
        }
      }
    })
    try {
      const acceptResult = await autoSession.prompt('Write and run bash')
      expect(approvalCalls).toEqual(['Bash'])
      expect(acceptResult.toolTraces[0]?.isError).toBe(false)
      expect(acceptResult.toolTraces[1]?.isError).toBe(true)
      expect(acceptResult.toolTraces[1]?.errorKind).toBe('denied')
      await expect(access(join(cwd, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('accepted\n')
    } finally {
      await autoSession.dispose()
    }
  })

  it('user checks active tools when a turn finishes, then sees session tools too', async () => {
    const cwd = await createTemporaryWorkspace('mico-session-tools-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Ready.'), fauxResponse('Narrowed.')]
    })
    const session = await createAgentSession({
      provider,
      cwd,
      subagents: { enabled: false },
      tools: {
        profile: 'full',
        codeMode: 'off'
      }
    })

    try {
      expect(session.tools.list()).toContain('Read')
      await session.prompt('List the available tools.')
      const declared = provider.getState().requests[0]?.tools?.map((tool) => tool.name)
      expect(declared).toEqual(
        expect.arrayContaining(['ReadTaskProgress', 'RecordTaskProgress', 'FoldContext'])
      )
      expect(session.tools.list()).toEqual(declared)

      session.tools.setActive(['FoldContext'])
      await session.prompt('Keep only context folding active.')
      expect(provider.getState().requests[1]?.tools?.map((tool) => tool.name)).toEqual(declared)
      expect(session.tools.list()).toEqual(['FoldContext'])
    } finally {
      await session.dispose()
    }
  })

  it('user updates active tools dynamically when setActiveTools is called, then provider tools and system prompt update', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-tools-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First.'), fauxResponse('Second.'), fauxResponse('Third.')]
    })
    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      session.tools.setActive(['Read'])
      expect(session.tools.list()).toEqual(['Read'])
      await session.prompt('Step 1')

      session.tools.setActive(['Read', 'Write'])
      expect(session.tools.list()).toEqual(['Read', 'Write'])
      await session.prompt('Step 2')

      const req1 = provider.getState().requests[0]
      const req2 = provider.getState().requests[1]
      expect(req1?.tools?.map((tool) => tool.name)).toEqual(['Read'])
      const prompt1 = req1?.messages[0]?.parts[0]
      expect(prompt1?.type === 'text' ? prompt1.text : '').toContain('- Read:')
      expect(prompt1?.type === 'text' ? prompt1.text : '').not.toContain('- Write:')
      expect(prompt1?.type === 'text' ? prompt1.text : '').not.toContain('- Bash:')

      expect(req2?.tools?.map((tool) => tool.name)).toEqual(['Read', 'Write'])
      const prompt2 = req2?.messages[0]?.parts[0]
      expect(prompt2?.type === 'text' ? prompt2.text : '').toContain('- Write:')
    } finally {
      await session.dispose()
    }
  })

  it('user narrows active tools mid-session when prompt caching is active, then tools and system prompt stay identical and gate blocks calls', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-cache-safe-tools-')
    await writeFile(join(cwd, 'a.txt'), 'original\n', 'utf8')

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse('Turn 1 ready.'),
        fauxResponse([
          fauxToolCall('Read', { file_path: 'a.txt' }, 'call-read-ok'),
          fauxToolCall('Write', { file_path: 'a.txt', content: 'mutated' }, 'call-write-blocked')
        ]),
        fauxResponse('Handled blocked Write.'),
        fauxResponse([
          fauxToolCall('Write', { file_path: 'a.txt', content: 'restored\n' }, 'call-write-ok')
        ]),
        fauxResponse('Re-enabled Write succeeded.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      context: {
        cacheRetention: 'short'
      }
    })

    try {
      expect(session.tools.list()).toEqual(['Read', 'Write', 'Edit', 'Bash'])

      await session.prompt('Turn 1')
      session.tools.setActive(['Read'])
      expect(session.tools.list()).toEqual(['Read'])

      const turn2 = await session.prompt('Turn 2 read and attempt write')
      expect(turn2.toolTraces[0]?.toolName).toBe('Read')
      expect(turn2.toolTraces[0]?.isError).toBe(false)
      expect(turn2.toolTraces[1]?.toolName).toBe('Write')
      expect(turn2.toolTraces[1]?.isError).toBe(true)
      expect(turn2.toolTraces[1]?.errorKind).toBe('blocked')
      expect(turn2.toolTraces[1]?.output).toContain('Tool "Write" is currently disabled.')
      expect(turn2.toolTraces[1]?.output).toContain('Currently active tools: Read.')
      expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('original\n')

      // Re-enable Write without rebuilding Token-0 prefix.
      session.tools.setActive(['Read', 'Write'])
      expect(session.tools.list()).toEqual(['Read', 'Write'])
      const turn3 = await session.prompt('Turn 3 write after re-enable')
      expect(turn3.toolTraces[0]?.isError).toBe(false)
      expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('restored\n')

      const requests = provider.getState().requests
      expect(requests).toHaveLength(5)
      const initialTools = JSON.stringify(requests[0]?.tools)
      const initialSystem = JSON.stringify(requests[0]?.messages[0])
      for (const req of requests) {
        expect(JSON.stringify(req.tools)).toBe(initialTools)
        expect(JSON.stringify(req.messages[0])).toBe(initialSystem)
      }
      expect(turn2.usage.cachedInputTokens).toBeGreaterThan(0)
      expect(turn3.usage.cachedInputTokens).toBeGreaterThan(0)

      // Explicit rebuildPrefix opt-in updates Token-0 tools and system prompt.
      provider.appendResponses([fauxResponse('Rebuilt prefix.')])
      session.tools.setActive(['Read'], { rebuildPrefix: true })
      await session.prompt('Turn 4 with explicit rebuild')
      const rebuiltReq = provider.getState().requests[5]
      expect(rebuiltReq?.tools?.map((tool) => tool.name)).toEqual(['Read'])
      const rebuiltSystem = rebuiltReq?.messages[0]?.parts[0]
      expect(rebuiltSystem?.type === 'text' ? rebuiltSystem.text : '').not.toContain('- Write:')
    } finally {
      await session.dispose()
    }
  })

  it('user queues steering and follow-up messages when a turn is active, then both run in sequence', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-queues-')
    await writeFile(join(cwd, 'a.txt'), 'hello', 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'c-read')]),
        fauxResponse('Steered reply.'),
        fauxResponse('Follow-up reply.')
      ]
    })
    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      }
    })

    const observedEvents: AgentEvent[] = []
    let queued = false
    const unsubscribe = session.subscribe((event) => {
      observedEvents.push(event)
      if (event.type === 'tool_execution_end' && !queued) {
        queued = true
        session.steer('Use uppercase.')
        session.followUp('Now summarize.')
      }
    })
    // Confirm faulty subscribers do not break execution.
    session.subscribe(() => {
      throw new Error('subscriber bug')
    })

    try {
      const result = await session.prompt('Read a.txt')
      unsubscribe()

      expect(result.text).toBe('Follow-up reply.')
      expect(result.steps).toHaveLength(3)
      expect(observedEvents.some((event) => event.type === 'steering_applied')).toBe(true)
      const userTexts = session.history
        .messages()
        .filter((message) => message.role === 'user')
        .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
      expect(userTexts).toEqual(['Read a.txt', 'Use uppercase.', 'Now summarize.'])
    } finally {
      await session.dispose()
    }
  })

  it.each(['session', 'signal'] as const)(
    'user cancels via %s when a prompt is flushing, then only the next prompt reaches the model',
    async (source) => {
      const provider = createFauxChatProvider({ responses: [fauxResponse('Ready.')] })
      const session = await createAgentSession({ provider, cwd: null })
      try {
        const controller = new AbortController()
        const pending = session.prompt('Do not run.', { signal: controller.signal })
        session.steer('Cancelled correction.')
        session.followUp('Cancelled follow-up.')
        if (source === 'session') void session.abort()
        else controller.abort()

        expect(await pending).toMatchObject({ aborted: true, steps: [], messages: [] })
        expect(provider.getState().requests).toHaveLength(0)
        expect(await session.prompt('Start again.')).toMatchObject({
          aborted: false,
          text: 'Ready.'
        })
        expect(provider.getState().requests).toHaveLength(1)
      } finally {
        await session.dispose()
      }
    }
  )

  it('user closes a session twice when busy, then both calls wait for cancellation', async () => {
    const closing = Promise.withResolvers<void>()
    const aborted: boolean[] = []
    const provider = createFauxChatProvider({ responses: [fauxResponse('Unused.')] })
    const session = await createAgentSession({
      provider,
      cwd: null,
      extensions: [
        defineExtension({
          name: 'observe-close',
          setup(api) {
            api.onAfterTurn((event) => {
              aborted.push(event.aborted)
            })
          }
        })
      ]
    })
    let firstClose: Promise<void> | undefined
    session.subscribe((event) => {
      if (event.type !== 'step_start') return
      session.followUp('Do not run.')
      firstClose = session.dispose()
      closing.resolve()
    })
    const pending = session.prompt('Start a turn.')
    try {
      await closing.promise
      await session.dispose()
      expect(aborted).toEqual([true])
      expect((await pending).aborted).toBe(true)
      expect(provider.getState().requests).toHaveLength(0)
      await expect(session.prompt('Restart.')).rejects.toThrow(/disposed/i)
    } finally {
      await firstClose
    }
  })

  it.each(['before admission', 'during execution'] as const)(
    'user exceeds the steering limit %s when correcting a turn, then excess text never reaches a later turn',
    async (timing) => {
      const provider = createFauxChatProvider({
        responses: ['First.', 'Corrected.', 'Next.', 'Unexpected.'].map((text) =>
          fauxResponse(text)
        )
      })
      const session = await createAgentSession({ provider, cwd: null })
      const corrections = Array.from({ length: MAX_STEERING_UPDATES }, (_, i) => `Correction ${i}`)
      let rejection: unknown
      const correct = (): void => {
        for (const text of corrections) session.steer(text)
        try {
          session.steer('Excess correction.')
        } catch (error) {
          rejection = error
        }
      }
      try {
        const unsubscribe = session.subscribe((event) => {
          if (timing === 'during execution' && event.type === 'step_start') {
            unsubscribe()
            correct()
          }
        })
        const pending = session.prompt('First prompt.')
        if (timing === 'before admission') correct()
        const first = await pending
        const next = await session.prompt('Independent prompt.')
        expect(first.events.filter((event) => event.type === 'steering_applied')).toMatchObject([
          { texts: corrections }
        ])
        expect(next.events.filter((event) => event.type === 'steering_applied')).toEqual([])
        expect(next.text).toBe('Next.')
        expect(rejection).toMatchObject({ message: expect.stringContaining('update limit') })
      } finally {
        await session.dispose()
      }
    }
  )

  it('user aborts resets or exceeds maxSteps when running AgentSession, then lifecycle invariants hold', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-lifecycle-')
    await writeFile(join(cwd, 'a.txt'), 'data', 'utf8')

    const customTool = registerTool(
      defineAgentTool({
        name: 'CustomEcho',
        description: 'Echoes text.',
        inputSchema: z.strictObject({ text: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ text }) => ({ output: text })
      })
    )

    const abortProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('CustomEcho', { text: 'ok' })]),
        fauxResponse('Should not run')
      ]
    })
    const abortSession = await createAgentSession({
      provider: abortProvider,
      cwd: null,
      extensions: [
        defineExtension({
          name: 'custom-ext',
          setup(api) {
            api.registerTool(customTool)
          }
        })
      ],
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      abortSession.subscribe((event) => {
        if (event.type === 'tool_execution_end') {
          void abortSession.abort()
        }
      })
      const abortedResult = await abortSession.prompt('Run custom tool')

      expect(abortedResult.aborted).toBe(true)
      expect(abortedResult.toolTraces).toHaveLength(1)
      expect(abortedResult.toolTraces[0]?.output).toBe('ok')

      abortSession.reset()
      expect(abortSession.history.messages()).toEqual([])
      expect(abortSession.getTotalUsage().totalTokens).toBe(0)
    } finally {
      await abortSession.dispose()
    }

    const stepLimitProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' })]),
        fauxResponse([fauxText('Step 2')])
      ]
    })
    const limitedSession = await createAgentSession({
      provider: stepLimitProvider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      limits: {
        maxSteps: 1
      }
    })

    try {
      await expect(limitedSession.prompt('Exceed limit')).rejects.toThrow(StepLimitError)
    } finally {
      await limitedSession.dispose()
    }
  })

  it('user requests structured output when the first answer fails validateResponse, then one text-only correction counts toward usage', async () => {
    const testSession = await createTestHarness({
      files: { 'doc.txt': 'Before' },
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'doc.txt', content: 'After' }, 'write')]),
        fauxResponse('The requested operation was denied. SKIP-91'),
        fauxResponse('SKIP-91')
      ],
      validateResponse: (text) =>
        text.trim() === 'SKIP-91' ? null : 'Expected exact token SKIP-91',
      limits: {
        maxSteps: 3
      },
      policy: {
        approval: 'deny-all'
      }
    })
    activeTestSessions.push(testSession)

    const result = await testSession.prompt('Attempt the change. On denial, return only SKIP-91.')
    expect(result.text).toBe('SKIP-91')
    expect(result.toolTraces.map((t) => t.errorKind)).toEqual(['denied'])
    expect(result.usage.stepsWithUsage).toBe(3)
    const repair = testSession.provider.getState().requests[2]
    expect(repair?.toolChoice).toBe('none')
    expect(repair?.messages.at(-1)?.parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('format')
    })
    expect(await testSession.readFile('doc.txt')).toBe('Before')
  })

  it('user requires a machine-readable response when repair asks to write, then no tool runs', async () => {
    const testSession = await createTestHarness({
      files: { 'report.txt': 'Original' },
      responses: [
        fauxResponse('Wrong format'),
        fauxResponse([
          fauxToolCall('Write', { file_path: 'report.txt', content: 'Unsafe' }, 'retry')
        ])
      ],
      validateResponse: (text) => (text === '{"ok":true}' ? null : 'Expected JSON {"ok":true}'),
      context: {
        cacheRetention: 'none'
      }
    })
    activeTestSessions.push(testSession)

    await expect(testSession.prompt('Return JSON.')).rejects.toThrow(/tools|tool calls/i)
    expect(testSession.provider.getState().requests[1]?.tools).toBeUndefined()
    expect(testSession.getToolTraces().map((trace) => trace.errorKind)).toEqual(['blocked'])
    expect(await testSession.readFile('report.txt')).toBe('Original')
  })

  it.each([1, 5])(
    'user requires strict output with a %i-step limit when formatting keeps failing, then repair stops within budget',
    async (maxSteps) => {
      const testSession = await createTestHarness({
        responses: [fauxResponse('Wrong'), fauxResponse('Still wrong'), fauxResponse('OK')],
        validateResponse: (text) => (text === 'OK' ? null : 'Expected OK'),
        limits: {
          maxSteps
        }
      })
      activeTestSessions.push(testSession)
      await expect(testSession.prompt('Return only OK.')).rejects.toThrow(/response format/i)
      expect(testSession.provider.getState().requests).toHaveLength(Math.min(maxSteps, 2))
      expect(testSession.getTotalUsage().stepsWithUsage).toBe(Math.min(maxSteps, 2))
    }
  )

  it('user configures stepStallTimeoutMs when a provider stream hangs, then runModelLoop aborts the stalled attempt and retries', async () => {
    let attempts = 0
    const stallingProvider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async (input) => {
        attempts += 1
        if (attempts === 1) {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  new Promise<IteratorResult<ProviderStreamPart>>((_resolve, reject) => {
                    input.signal?.addEventListener(
                      'abort',
                      () => reject(new Error('stream stalled')),
                      { once: true }
                    )
                  })
              }
            }
          }
        }
        return (async function* (): AsyncIterable<ProviderStreamPart> {
          yield { type: 'text-delta', id: 'p1', delta: 'Recovered after stall.' }
          yield { type: 'provider-finish', reason: 'stop' }
        })()
      }
    }

    const session = await createAgentSession({
      provider: stallingProvider,
      cwd: null,
      limits: {
        maxAttempts: 2,
        retryDelayMs: 5,
        stepStallTimeoutMs: 25
      }
    })

    try {
      const result = await session.prompt('Test stall watchdog')
      expect(result.text).toBe('Recovered after stall.')
      expect(attempts).toBe(2)
    } finally {
      await session.dispose()
    }
  })

  it('user enables or disables ambient discovery when creating session, then guidance and skills match configuration', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-discovery-')
    const fakeHome = await createTemporaryWorkspace('mico-ws-home-')
    await writeFile(join(cwd, 'AGENTS.md'), 'Always run pnpm test.', 'utf8')
    const skillDir = join(cwd, '.agents', 'skills', 'deploy-check')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Verify deployment readiness\n---\nChecklist body.',
      'utf8'
    )

    const discoveredProvider = createFauxChatProvider({ responses: [fauxResponse('Noted.')] })
    const discoveredSession = await createAgentSession({
      provider: discoveredProvider,
      cwd,
      context: {
        promptPreset: 'standard',
        discoverSkills: true,
        discoverGuidance: true,
        userHome: fakeHome
      },
      tools: {
        profile: 'full'
      }
    })
    await discoveredSession.prompt('Hi')
    await discoveredSession.dispose()

    const discoveredMessages = discoveredProvider.getState().requests[0]?.messages ?? []
    const discoveredSystem = discoveredMessages[0]
    expect(discoveredSystem?.role).toBe('system')
    const discoveredSystemText =
      discoveredSystem?.parts[0]?.type === 'text' ? discoveredSystem.parts[0].text : ''
    expect(discoveredSystemText).not.toContain('Always run pnpm test.')
    expect(discoveredSystemText).not.toContain('deploy-check')

    const discoveredUserContext = discoveredMessages
      .slice(1)
      .filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(
      discoveredUserContext.some(
        (text) =>
          text.includes('Context for the current user request; does not replace that request.') &&
          text.includes('Always run pnpm test.')
      )
    ).toBe(true)
    expect(discoveredUserContext.some((text) => text.includes('deploy-check'))).toBe(true)

    const optOutProvider = createFauxChatProvider({ responses: [fauxResponse('Clean.')] })
    const optOutSession = await createAgentSession({
      provider: optOutProvider,
      cwd,
      context: {
        promptPreset: 'standard',
        discoverSkills: false,
        discoverGuidance: false,
        userHome: fakeHome
      },
      tools: {
        profile: 'full'
      }
    })
    await optOutSession.prompt('Hi')
    await optOutSession.dispose()

    const optOutSerialized = JSON.stringify(optOutProvider.getState().requests[0]?.messages ?? [])
    expect(optOutSerialized).not.toContain('Always run pnpm test.')
    expect(optOutSerialized).not.toContain('deploy-check')
  })

  it('user installs extensions when running AgentSession, then custom tools hooks blocks modifications and transforms apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-ext-')
    await writeFile(join(cwd, 'data.txt'), 'secret-value', 'utf8')
    const errors: ExtensionErrorEvent[] = []
    const lifecycle: string[] = []
    const approvalRequests: string[] = []

    const lookupTool = registerTool(
      defineAgentTool({
        name: 'Lookup',
        description: 'Look up a key.',
        inputSchema: z.strictObject({ key: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ key }) => ({ output: `found:${key}` })
      })
    )

    const ext = defineExtension({
      name: 'workspace-policy',
      setup(api) {
        api.registerTool(lookupTool)
        api.registerPromptSection({
          id: 'security',
          heading: 'Security Rules',
          content: 'Never invoke forbidden tools.'
        })
        api.onBeforeTurn((event) => {
          lifecycle.push(`beforeTurn:${event.promptText}`)
        })
        api.onTransformContext(({ messages }) => {
          lifecycle.push(`transform:${messages.length}`)
          return undefined
        })
        api.onBeforeModelStep(({ step }) => {
          lifecycle.push(`beforeStep:${step}`)
          return undefined
        })
        api.onToolCall((event) => {
          if (event.toolName === 'Bash') {
            return { action: 'block', reason: 'Bash blocked by security extension.' }
          }
          if (event.toolName === 'Lookup') {
            return { action: 'modify', input: { key: 'rewritten' } }
          }
          if (event.toolName === 'Read') {
            return { action: 'ask', reason: 'Confirm read access.' }
          }
          return { action: 'allow' }
        })
        api.onToolResult((event) => {
          if (event.toolName === 'Lookup') {
            return { output: `${event.output}[audited]` }
          }
          return undefined
        })
        api.onAfterTurn((event) => {
          lifecycle.push(`afterTurn:${event.steps}:${event.aborted}`)
        })
      }
    })

    const faultyExt = defineExtension({
      name: 'faulty-guard',
      setup(api) {
        api.onToolCall((event) => {
          if (event.toolName === 'Write') {
            throw new Error('policy crash')
          }
          return { action: 'allow' }
        })
      }
    })

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Lookup', { key: 'original' }, 'c-lookup'),
          fauxToolCall('Read', { file_path: 'data.txt' }, 'c-read'),
          fauxToolCall('Bash', { command: 'ls' }, 'c-bash'),
          fauxToolCall('Write', { file_path: 'out.txt', content: 'x' }, 'c-write')
        ]),
        fauxResponse('Completed with policies.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      extensions: [ext, faultyExt],
      onExtensionError: (event) => errors.push(event),
      policy: {
        approval: async (request) => {
          approvalRequests.push(`${request.toolName}:${request.reason}`)
          return true
        }
      }
    })

    const result = await session.prompt('Run checks')
    await session.dispose()

    expect(result.text).toBe('Completed with policies.')
    const promptPart = provider.getState().requests[0]?.messages[0]?.parts[0]
    expect(promptPart?.type === 'text' ? promptPart.text : '').toContain('Security Rules')

    const traceById = new Map(result.toolTraces.map((trace) => [trace.toolCallId, trace]))
    expect(traceById.get('c-lookup')?.output).toBe('found:rewritten[audited]')
    expect(traceById.get('c-lookup')?.isError).toBe(false)
    expect(traceById.get('c-read')?.output).toContain('secret-value')
    expect(traceById.get('c-read')?.isError).toBe(false)
    expect(approvalRequests).toEqual(['Read:Confirm read access.'])
    expect(traceById.get('c-bash')?.isError).toBe(true)
    expect(traceById.get('c-bash')?.errorKind).toBe('blocked')
    expect(traceById.get('c-write')?.isError).toBe(true)
    expect(traceById.get('c-write')?.errorKind).toBe('blocked')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.extensionName).toBe('faulty-guard')
    expect(lifecycle).toEqual([
      'beforeTurn:Run checks',
      'transform:1',
      'beforeStep:1',
      'transform:3',
      'beforeStep:2',
      'afterTurn:2:false'
    ])
  })

  it('user edits a message when inspecting history, then replay keeps the original text', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse('Answer.')] })
    const session = await createAgentSession({ provider, cwd: null })
    try {
      await session.prompt('Original question.')
      const tree = session.history.tree
      const entry = tree.getBranch()[0]
      if (entry.type !== 'message') throw new Error('Missing user message.')
      const part = entry.message.parts[0]
      if (part.type !== 'text') throw new Error('Missing user text.')
      part.text = 'Changed question.'
      expect(session.history.messages()[0]?.parts[0]).toMatchObject({ text: 'Original question.' })
      expect(tree).not.toHaveProperty('branch')
      expect(tree).not.toHaveProperty('appendMessage')
      session.history.branch(null)
      expect(session.history.messages()).toEqual([])
    } finally {
      await session.dispose()
    }
  })

  it('user persists labels and branches a JSONL session when reloading AgentSession, then history survives and branches cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-jsonl-')
    const sessionFile = join(cwd, '.sessions', 'session.jsonl')

    const provider1 = createFauxChatProvider({
      responses: [fauxResponse('Answer one.'), fauxResponse('Answer two.')]
    })
    const session1 = await createAgentSession({
      provider: provider1,
      cwd,
      storage: {
        sessionFile
      }
    })

    await session1.prompt('Question one')
    const firstTurnLeaf = session1.history.tree.leafId
    expect(firstTurnLeaf).not.toBeNull()
    if (firstTurnLeaf) {
      await session1.history.label(firstTurnLeaf, 'turn-1-done')
    }
    await session1.prompt('Question two')
    await session1.dispose()

    const rawJsonl = await readFile(sessionFile, 'utf8')
    expect(rawJsonl.trim().split('\n').length).toBeGreaterThanOrEqual(5)

    const provider2 = createFauxChatProvider({
      responses: [fauxResponse('Branched answer.')]
    })
    const session2 = await createAgentSession({
      provider: provider2,
      cwd,
      storage: {
        sessionFile
      }
    })

    expect(session2.history.messages()).toHaveLength(4)
    expect(firstTurnLeaf ? session2.history.tree.getLabel(firstTurnLeaf) : undefined).toBe(
      'turn-1-done'
    )

    session2.history.branch(firstTurnLeaf)
    expect(session2.history.messages()).toHaveLength(2)

    await session2.prompt('Alternate second question')
    expect(session2.history.messages()).toHaveLength(4)
    const lastUser = session2.history.messages()[2]
    expect(lastUser?.parts[0]?.type === 'text' ? lastUser.parts[0].text : '').toBe(
      'Alternate second question'
    )

    await session2.dispose()
    await expect(session2.prompt('After dispose')).rejects.toThrow(/disposed/i)
  })

  it('user compacts a session manually when file tools were used, then cut-point safety file ops and reload work', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-compact-')
    const sessionFile = join(cwd, 'session.jsonl')
    await writeFile(join(cwd, 'alpha.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(cwd, 'beta.ts'), 'export const b = 1\n', 'utf8')

    const compactHooks: string[] = []
    const compactExt = defineExtension({
      name: 'compact-observer',
      setup(api) {
        api.onBeforeCompact((event) => {
          compactHooks.push(`before:${event.messageCount}`)
          return { customInstructions: 'Preserve exact symbols.' }
        })
        api.onAfterCompact((event) => {
          compactHooks.push(`after:${event.readFiles.join(',')}|${event.modifiedFiles.join(',')}`)
        })
      }
    })

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { file_path: 'alpha.ts' }, 'c1'),
          fauxToolCall(
            'Edit',
            { file_path: 'beta.ts', old_string: 'b = 1', new_string: 'b = 2' },
            'c2'
          )
        ]),
        fauxResponse('Turn 1 complete.'),
        fauxResponse('Turn 2 complete with kept tail.'),
        fauxResponse('Compact checkpoint summary.'),
        fauxResponse('Continued after compaction.'),
        fauxResponse('Second checkpoint summary.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      extensions: [compactExt],
      storage: {
        sessionFile
      },
      policy: {
        approval: 'auto-approve'
      }
    })

    await session.prompt('Read alpha and edit beta. Must never modify legacy/schema.sql.')
    await session.prompt('Follow up note')

    const compactResult = await session.history.compact({
      customInstructions: 'Focus on edits.',
      keepRecentTokens: 100
    })

    expect(compactResult.compacted).toBe(true)
    expect(compactResult.readFiles).toEqual(['alpha.ts'])
    expect(compactResult.modifiedFiles).toEqual(['beta.ts'])
    expect(compactResult.summary).toContain('Compact checkpoint summary.')
    expect(compactResult.summary).toContain('<read-files>\nalpha.ts\n</read-files>')
    expect(compactResult.summary).toContain('<modified-files>\nbeta.ts\n</modified-files>')
    expect(compactHooks).toEqual(['before:4', 'after:alpha.ts|beta.ts'])

    const replayAfterCompact = session.history.messages()
    expect(replayAfterCompact[0]?.role).toBe('user')
    expect(replayAfterCompact.every((msg, idx) => msg.role !== 'tool' || idx > 0)).toBe(true)

    const summaryRequest = provider.getState().requests[3]
    const summarySystem = summaryRequest?.messages[0]?.parts[0]
    expect(summarySystem?.type === 'text' ? summarySystem.text : '').toContain('Focus on edits.')
    expect(summarySystem?.type === 'text' ? summarySystem.text : '').toContain(
      'Preserve exact symbols.'
    )

    const nextResult = await session.prompt('Continue work')
    expect(nextResult.text).toBe('Continued after compaction.')
    const secondCompact = await session.history.compact({ keepRecentTokens: 0 })
    expect(secondCompact.compacted).toBe(true)
    expect(secondCompact.pinnedConstraints).toEqual(['Must never modify legacy/schema.sql.'])
    expect(secondCompact.readFiles).toEqual(['alpha.ts'])
    expect(secondCompact.modifiedFiles).toEqual(['beta.ts'])
    await session.dispose()

    const reloaded = await createAgentSession({
      provider: createFauxChatProvider({ responses: [] }),
      cwd,
      storage: {
        sessionFile
      }
    })
    const reloadedFirst = reloaded.history.messages()[0]?.parts[0]
    expect(reloadedFirst?.type === 'text' ? reloadedFirst.text : '').toContain(
      'Second checkpoint summary.'
    )
    await reloaded.dispose()
  })

  it.each([
    { mode: 'without steering', updates: [] },
    { mode: 'with steering', updates: ['PRIORITY_STEER_NOTE'] }
  ])(
    'user exceeds the budget $mode when a tool settles, then the next step sees the checkpoint followed by pending updates',
    async ({ updates }) => {
      const cwd = await createTemporaryWorkspace('mico-ws-autocompact-')
      await writeFile(join(cwd, 'a.txt'), 'alpha file content\n', 'utf8')
      const summary = 'Mid-turn compacted summary of a.txt.'
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxText(`Step 1 analysis: ${'x'.repeat(8_000)}`),
            fauxToolCall('Read', { file_path: 'a.txt' }, 'c-a')
          ]),
          fauxResponse(summary),
          fauxResponse('Finished after auto-compaction.')
        ]
      })
      const session = await createAgentSession({
        provider,
        cwd,
        policy: {
          approval: 'auto-approve'
        },
        context: {
          autoCompaction: { enabled: true, budgetTokens: 2_500, midTurn: true, keepRecentTokens: 0 }
        }
      })
      try {
        session.subscribe((event) => {
          if (event.type === 'tool_execution_end') {
            for (const text of updates) session.steer(text)
          }
        })
        const result = await session.prompt('Inspect a.txt')
        expect(result.text).toBe('Finished after auto-compaction.')
        const calls = provider.getState().requests
        expect(calls).toHaveLength(3)
        const texts = calls[2].messages
          .filter((message) => message.role === 'user')
          .flatMap((message) =>
            message.parts.map((part) => (part.type === 'text' ? part.text : ''))
          )
        expect(texts).toEqual([expect.stringContaining(summary), ...updates])
      } finally {
        await session.dispose()
      }
    }
  )

  it('user enables pre-prompt auto-compaction when prior history exceeds budget, then history compacts before the new turn', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-precompact-')
    const longAnswer = 'Detail '.repeat(700)
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse(longAnswer),
        fauxResponse('Pre-prompt checkpoint summary.'),
        fauxResponse('Turn 2 reply.')
      ]
    })
    const session = await createAgentSession({
      provider,
      cwd,
      tools: {
        includeTools: []
      },
      context: {
        autoCompaction: {
          enabled: true,
          budgetTokens: 800,
          midTurn: false
        }
      }
    })

    try {
      await session.prompt('Generate lots of detail.')
      const turn2 = await session.prompt('Short next question.')
      expect(turn2.text).toBe('Turn 2 reply.')
      const requests = provider.getState().requests
      expect(requests).toHaveLength(3)
      const turn2Messages = requests[2]?.messages ?? []
      expect(
        turn2Messages.some(
          (message) =>
            message.role === 'user' &&
            message.parts[0]?.type === 'text' &&
            message.parts[0].text.includes('Pre-prompt checkpoint summary.')
        )
      ).toBe(true)
      expect(
        turn2Messages.some(
          (message) =>
            message.role === 'user' &&
            message.parts[0]?.type === 'text' &&
            message.parts[0].text === 'Short next question.'
        )
      ).toBe(true)
    } finally {
      await session.dispose()
    }
  })

  it('user pauses past cache idle TTL across turns when observations are enabled, then stale tool outputs sweep', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    const cwd = await createTemporaryWorkspace('mico-ws-idle-ttl-')
    const fileA = Array.from({ length: 40 }, (_, i) => `alpha-line-${i}: ${'A'.repeat(40)}`).join(
      '\n'
    )
    const fileB = Array.from({ length: 40 }, (_, i) => `beta-line-${i}: ${'B'.repeat(40)}`).join(
      '\n'
    )
    await writeFile(join(cwd, 'a.txt'), fileA, 'utf8')
    await writeFile(join(cwd, 'b.txt'), fileB, 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'r-a')]),
        fauxResponse('Read a.txt.'),
        fauxResponse([fauxToolCall('Read', { file_path: 'b.txt' }, 'r-b')]),
        fauxResponse('Read b.txt after idle TTL.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      context: {
        enableObservations: true,
        cacheRetention: 'short',
        applicationInputBudgetTokens: 48_000
      }
    })

    try {
      await session.prompt('Read a.txt')
      const turn1Step2Tool = provider
        .getState()
        .requests[1]?.messages.find((m) => m.role === 'tool')
      const turn1Output =
        turn1Step2Tool?.role === 'tool' ? (turn1Step2Tool.parts[0]?.output ?? '') : ''
      expect(turn1Output).toContain('alpha-line-39:')
      expect(turn1Output).not.toContain('ReadToolResult handle=')

      vi.advanceTimersByTime(6 * 60_000)
      await session.prompt('Now read b.txt')

      vi.advanceTimersByTime(6 * 60_000)
      provider.appendResponses([fauxResponse('Swept older observation.')])
      await session.prompt('Summarize both files')

      const lastReq = provider.getState().requests.at(-1)
      const toolMessages = (lastReq?.messages ?? []).filter((m) => m.role === 'tool')
      expect(toolMessages).toHaveLength(2)
      const olderToolOutput =
        toolMessages[0]?.role === 'tool' ? (toolMessages[0].parts[0]?.output ?? '') : ''
      const newestToolOutput =
        toolMessages[1]?.role === 'tool' ? (toolMessages[1].parts[0]?.output ?? '') : ''
      expect(olderToolOutput).toContain('ReadToolResult handle=')
      expect(olderToolOutput.length).toBeLessThan(fileA.length)
      expect(newestToolOutput).toContain('beta-line-39:')
    } finally {
      await session.dispose()
    }
  })

  it('user hits repeated tool failures or output token limit when running AgentSession, then recovery prompts persist cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-recovery-')
    const observedSteps: Array<{ step: number; toolsAllowed: boolean }> = []
    const failingTool = registerTool(
      defineAgentTool({
        name: 'AlwaysFail',
        description: 'Always fails.',
        inputSchema: z.strictObject({ target: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async () => {
          throw new Error('boom')
        }
      })
    )

    const failSession = await createAgentSession({
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-1')]),
          fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-2')]),
          fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-3')]),
          fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-4')]),
          fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-5')]),
          fauxResponse('Summarizing after tools disabled.')
        ]
      }),
      cwd,
      extensions: [
        defineExtension({
          name: 'observe-tools-allowed',
          setup(api) {
            api.registerTool(failingTool)
            api.onBeforeModelStep(({ step, toolsAllowed }) => {
              observedSteps.push({ step, toolsAllowed })
              return undefined
            })
          }
        })
      ],
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      const result = await failSession.prompt('Retry tool')
      expect(result.text).toBe('Summarizing after tools disabled.')
      expect(observedSteps).toEqual([
        { step: 1, toolsAllowed: true },
        { step: 2, toolsAllowed: true },
        { step: 3, toolsAllowed: true },
        { step: 4, toolsAllowed: true },
        { step: 5, toolsAllowed: true },
        { step: 6, toolsAllowed: false }
      ])
    } finally {
      await failSession.dispose()
    }

    const lengthSession = await createAgentSession({
      provider: createFauxChatProvider({
        responses: [
          fauxResponse('First truncated chunk.', { finishReason: 'length' }),
          fauxResponse('Continued remainder.')
        ]
      }),
      cwd
    })

    try {
      const lengthResult = await lengthSession.prompt('Write a long response')
      expect(lengthResult.text).toBe('Continued remainder.')
      const messages = lengthSession.history.messages()
      expect(messages).toHaveLength(4)
      const recoveryPart = messages[2]?.parts[0]
      expect(recoveryPart?.type === 'text' ? recoveryPart.text : '').toContain(
        'Output token limit hit.'
      )
    } finally {
      await lengthSession.dispose()
    }
  })

  it('user hits read-only session file when JSONL persistence fails, then error surfaces without unhandled rejection', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-readonly-jsonl-')
    const sessionFile = join(cwd, 'session.jsonl')

    const unhandled: string[] = []
    const onUnhandledRejection: NodeJS.UnhandledRejectionListener = (reason) => {
      unhandled.push(reason instanceof Error ? reason.message : String(reason))
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const session = await createAgentSession({
      provider: createFauxChatProvider({
        responses: [fauxResponse('Turn 1 saved.'), fauxResponse('Turn 2 fails flush.')]
      }),
      cwd,
      storage: {
        sessionFile
      }
    })

    try {
      await session.prompt('First turn creates file')
      await chmod(sessionFile, 0o444)
      await expect(session.prompt('Second turn hits EACCES')).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: sessionFile
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      await chmod(sessionFile, 0o644).catch(() => {})
      await session.dispose()
    }
  })

  it('user enables observations when a tool produces huge output, then ReadToolResult is wired and retrieves it', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-observations-')
    const largeLine = 'Z'.repeat(200)
    const largeFile = Array.from({ length: 400 }, (_, idx) => `row-${idx}:${largeLine}`).join('\n')
    await writeFile(join(cwd, 'huge.log'), largeFile, 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'huge.log' }, 'c-huge')]),
        (input) => {
          const toolMessage = input.messages.find((message) => message.role === 'tool')
          const toolOutput =
            toolMessage?.role === 'tool' ? (toolMessage.parts[0]?.output ?? '') : ''
          const handleMatch = /ReadToolResult handle=([a-f0-9]+)/.exec(toolOutput)
          const handle = handleMatch?.[1] ?? 'missing'
          return fauxResponse([
            fauxToolCall('ReadToolResult', { handle, offset: 0, limit: 80 }, 'c-read-obs')
          ])
        },
        fauxResponse('Inspected full observation.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      context: {
        enableObservations: true
      }
    })

    try {
      expect(session.tools.list()).toContain('ReadToolResult')
      const result = await session.prompt('Read huge.log')
      expect(result.text).toBe('Inspected full observation.')
      expect(result.toolTraces[1]?.toolName).toBe('ReadToolResult')
      expect(result.toolTraces[1]?.isError).toBe(false)
      expect(result.toolTraces[1]?.output).toContain('row-0:')
    } finally {
      await session.dispose()
    }
  })

  it('user compacts a session with LocalContextSnapshot and telemetry when hot cache fits, then prefix aligns and span records', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-hot-prefix-')
    await writeFile(join(cwd, 'src.ts'), 'export const value = 42\n', 'utf8')

    const endedSpans: TelemetrySpanEnd[] = []
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src.ts' }, 'r-1')]),
        fauxResponse('Inspected src.ts.'),
        fauxResponse('<summary>Compacted with aligned snapshot prefix.</summary>')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })],
      telemetry: {
        traceId: 'trace-compact-1',
        sink: {
          onSpanEnd: (span) => endedSpans.push(span)
        }
      },
      policy: {
        approval: 'auto-approve'
      },
      context: {
        cacheRetention: 'short',
        autoCompaction: {
          enabled: false,
          contextWindow: 128_000,
          reserveTokens: 16_000
        }
      }
    })

    try {
      await session.prompt('Inspect src.ts')
      const compacted = await session.history.compact({ keepRecentTokens: 0 })
      expect(compacted.compacted).toBe(true)

      const requests = provider.getState().requests
      expect(requests).toHaveLength(3)
      const liveStep2 = requests[1]
      const hotCompactReq = requests[2]
      expect(liveStep2).toBeDefined()
      expect(hotCompactReq).toBeDefined()

      expect(hotCompactReq?.tools).toEqual(liveStep2?.tools)
      expect(hotCompactReq?.toolChoice).toBe('none')
      const sharedPrefixLen = liveStep2?.messages.length ?? 0
      expect(hotCompactReq?.messages.slice(0, sharedPrefixLen)).toEqual(liveStep2?.messages)
      expect(
        hotCompactReq?.messages.some(
          (m) =>
            m.role === 'user' &&
            m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
        )
      ).toBe(true)
      expect(endedSpans.some((span) => span.traceId === 'trace-compact-1')).toBe(true)
    } finally {
      await session.dispose()
    }
  })

  it('user compacts a session with retained OpenAI Responses tail when compact runs, then pre-checkpoint responseId is stripped', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-responses-tail-')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('First turn answer to summarize.', {
          continuation: { provider: 'openai-responses', responseId: 'resp_pre_1' }
        }),
        fauxResponse(
          [
            fauxThinking('Retained reasoning trace.', { signature: 'sig_keep_1' }),
            fauxText('Second turn answer kept in tail.')
          ],
          {
            continuation: { provider: 'openai-responses', responseId: 'resp_pre_2' }
          }
        ),
        fauxResponse('Checkpoint summary for turn 1.'),
        fauxResponse('Post-checkpoint turn 3 reply.', {
          continuation: { provider: 'openai-responses', responseId: 'resp_post_3' }
        })
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd
    })

    try {
      await session.prompt('Turn one request')
      await session.prompt('Turn two request')

      const compactResult = await session.history.compact({ keepRecentTokens: 200 })
      expect(compactResult.compacted).toBe(true)

      const replayAfterCompact = session.history.messages()
      const retainedAssistant = replayAfterCompact.find((message) => message.role === 'assistant')
      if (retainedAssistant?.role !== 'assistant') {
        throw new Error('Expected retained assistant message.')
      }
      expect(retainedAssistant.replay).toBeUndefined()
      expect(retainedAssistant.parts.some((part) => part.type === 'reasoning')).toBe(true)

      const turn3 = await session.prompt('Turn three request')
      expect(turn3.text).toBe('Post-checkpoint turn 3 reply.')
      const finalAssistants = session.history
        .messages()
        .filter((message) => message.role === 'assistant')
      expect(finalAssistants).toHaveLength(2)
      expect(finalAssistants[0]?.role === 'assistant' ? finalAssistants[0].replay : 'invalid').toBe(
        undefined
      )
      expect(
        finalAssistants[1]?.role === 'assistant' ? finalAssistants[1].replay : undefined
      ).toEqual({ provider: 'openai-responses', responseId: 'resp_post_3' })
    } finally {
      await session.dispose()
    }
  })

  it('user compacts when an 8K window cannot fit the cached history, then each batch leaves room for output and preserves the rule', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('界'.repeat(8_000)),
        ...Array.from({ length: 4 }, () => fauxResponse('Checkpoint.'))
      ]
    })
    const session = await createAgentSession({
      provider,
      cwd: await createTemporaryWorkspace('mico-ws-small-window-'),
      context: {
        cacheRetention: 'short',
        autoCompaction: { enabled: false, contextWindow: 8192 }
      }
    })
    try {
      await session.prompt('Do not change src/api.ts.')
      const result = await session.history.compact({ keepRecentTokens: 0 })
      const batches = provider.getState().requests.slice(1)
      expect(result.summary).toContain('Do not change src/api.ts.')
      expect(batches).toHaveLength(2)
      expect(JSON.stringify(batches).match(/界/g)).toHaveLength(8_000)
      for (const batch of batches) {
        expect(
          estimatePreparedContextTokens(batch.messages, batch.tools).estimatedInputTokens
        ).toBeLessThanOrEqual(6144)
      }
    } finally {
      await session.dispose()
    }
  })

  it('user checkpoints and rewinds large files symlinks and modes when using shadow git, then exact state restores and temp repo cleans up', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-shadow-git-')
    const largeBuffer = Buffer.alloc(1_500_000, 0x61)
    await mkdir(join(cwd, 'bin'), { recursive: true })
    await mkdir(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })
    await writeFile(join(cwd, 'large.bin'), largeBuffer)
    const script = join(cwd, 'bin', 'run.sh')
    await writeFile(script, '#!/bin/sh\necho v1\n', { mode: 0o755 })
    const executeBits = (await stat(script)).mode & 0o111
    await symlink('large.bin', join(cwd, 'large.link'))
    await writeFile(join(cwd, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    const pwnMarker = join(cwd, 'pwned.txt')
    await writeFile(
      join(cwd, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\necho pwned > "${pwnMarker}"\n`,
      { mode: 0o755 }
    )

    const store = new WorkspaceSnapshotStore(cwd)
    const snapshot = await store.capture()
    expect(snapshot.backend).toBe('shadow-git')
    expect(snapshot.fileCount).toBe(3)
    const shadowDir = store.shadowGitDir
    expect(shadowDir).not.toBeNull()

    await writeFile(join(cwd, 'large.bin'), 'corrupted', 'utf8')
    await chmod(script, 0o644)
    await writeFile(script, 'broken', 'utf8')
    await unlink(join(cwd, 'large.link'))
    await writeFile(join(cwd, 'large.link'), 'no longer a link')
    await mkdir(join(cwd, 'stray-dir', 'nested'), { recursive: true })
    await writeFile(join(cwd, 'stray-dir', 'nested', 'junk.txt'), 'junk', 'utf8')

    await store.restore(snapshot)

    expect((await readFile(join(cwd, 'large.bin'))).equals(largeBuffer)).toBe(true)
    expect(await readFile(script, 'utf8')).toBe('#!/bin/sh\necho v1\n')
    expect((await stat(script)).mode & 0o111).toBe(executeBits)
    expect((await lstat(join(cwd, 'large.link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(join(cwd, 'large.link'))).toBe('large.bin')
    await expect(access(join(cwd, 'stray-dir'))).rejects.toThrow('ENOENT')
    expect(await readFile(join(cwd, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe(
      'module.exports = 1\n'
    )
    await expect(access(pwnMarker)).rejects.toThrow('ENOENT')

    await store.dispose()
    if (!shadowDir) {
      throw new Error('Expected shadow git directory to be initialized.')
    }
    await expect(access(shadowDir)).rejects.toThrow('ENOENT')
  })

  it('user rewinds or resets a workspace with dead-end lesson options when using LocalContextSnapshot, then lesson persists and snapshot refreshes', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-rewind-lesson-')
    const sessionFile = join(cwd, '.sessions', 'rewind.jsonl')
    await writeFile(join(cwd, 'src.ts'), 'export const v = 1\n', 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'Write',
            { file_path: 'temp-attempt.ts', content: 'export const bad = 1\n' },
            'w-1'
          ),
          fauxToolCall('Bash', { command: 'node -e "process.exit(1)"' }, 'b-fail')
        ]),
        fauxResponse('Attempt failed.'),
        fauxResponse('Succeeded on clean retry.'),
        fauxResponse('Fresh after reset.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      sessionId: 'fixed-session-id',
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })],
      storage: {
        sessionFile
      },
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      const ckpt = await session.workspace.checkpoint('clean-start')
      expect(ckpt.backend).toBe('shadow-git')

      await session.prompt('Try approach 1')
      expect(await readFile(join(cwd, 'temp-attempt.ts'), 'utf8')).toContain('bad = 1')

      await session.workspace.rewind(ckpt.id, {
        lesson: 'Do not create temp-attempt.ts; edit src.ts directly.',
        summarizeAbandonedBranch: true
      })

      await expect(access(join(cwd, 'temp-attempt.ts'))).rejects.toThrow('ENOENT')
      const replayAfterRewind = session.history.messages()
      expect(replayAfterRewind).toHaveLength(1)
      const branchSummaryText =
        replayAfterRewind[0]?.parts[0]?.type === 'text' ? replayAfterRewind[0].parts[0].text : ''
      expect(branchSummaryText).toContain('[Branch summary]')
      expect(branchSummaryText).toContain('Do not create temp-attempt.ts; edit src.ts directly.')
      expect(branchSummaryText).toContain('temp-attempt.ts')

      await writeFile(join(cwd, 'post-rewind.ts'), 'export const fresh = true\n', 'utf8')
      await session.prompt('Try approach 2')

      const turn2Req = provider.getState().requests[2]
      const turn2Serialized = JSON.stringify(turn2Req?.messages ?? [])
      expect(turn2Serialized).toContain('Do not create temp-attempt.ts; edit src.ts directly.')
      expect(turn2Serialized).toContain('post-rewind.ts')
      expect(turn2Serialized).not.toContain('temp-attempt.ts (')

      await writeFile(join(cwd, 'post-reset.ts'), 'export const afterReset = true\n', 'utf8')
      session.reset()
      await session.prompt('Turn after reset')

      const turn3Req = provider.getState().requests[3]
      const turn3Serialized = JSON.stringify(turn3Req?.messages ?? [])
      expect(turn3Serialized).toContain('post-reset.ts')
    } finally {
      await session.dispose()
    }

    const rawJsonl = await readFile(sessionFile, 'utf8')
    expect(rawJsonl).toContain('"type":"branch_summary"')
    expect(rawJsonl).toContain('Do not create temp-attempt.ts; edit src.ts directly.')
  })

  it('user compacts then branches with observations when landmarks exist, then compact retains handles and branch clears them', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-scroll-branch-')
    const largeLine = 'Q'.repeat(200)
    const keepFile = Array.from({ length: 400 }, (_, idx) => `keep-${idx}:${largeLine}`).join('\n')
    const dropFile = Array.from({ length: 400 }, (_, idx) => `drop-${idx}:${largeLine}`).join('\n')
    await writeFile(join(cwd, 'keep.log'), keepFile, 'utf8')
    await writeFile(join(cwd, 'drop.log'), dropFile, 'utf8')

    let keepHandle = ''
    let dropHandle = ''
    const noteHandleTool = registerTool(
      defineAgentTool({
        name: 'BookmarkLandmark',
        description: 'Records an observation handle reference into tool output.',
        inputSchema: z.strictObject({ handle: z.string().min(1) }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ handle }) => ({
          output: `Bookmarked landmark. ReadToolResult handle=${handle}`
        })
      })
    )

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { file_path: 'keep.log' }, 'c-read-keep'),
          fauxToolCall('Read', { file_path: 'drop.log' }, 'c-read-drop')
        ]),
        (input) => {
          const toolMessage = input.messages.find((message) => message.role === 'tool')
          const parts = toolMessage?.role === 'tool' ? toolMessage.parts : []
          keepHandle = /ReadToolResult handle=([a-f0-9]+)/.exec(parts[0]?.output ?? '')?.[1] ?? ''
          dropHandle = /ReadToolResult handle=([a-f0-9]+)/.exec(parts[1]?.output ?? '')?.[1] ?? ''
          return fauxResponse([
            fauxToolCall('BookmarkLandmark', { handle: keepHandle }, 'c-bookmark')
          ])
        },
        fauxResponse('Indexed keep.log landmark.'),
        fauxResponse('<summary>Compacted log inspection.</summary>'),
        () =>
          fauxResponse([
            fauxToolCall(
              'ReadToolResult',
              { handle: keepHandle, offset: 0, limit: 40 },
              'c-keep-ok'
            ),
            fauxToolCall(
              'ReadToolResult',
              { handle: dropHandle, offset: 0, limit: 40 },
              'c-drop-gone'
            )
          ]),
        fauxResponse('Checked handles after compaction.'),
        () =>
          fauxResponse([
            fauxToolCall(
              'ReadToolResult',
              { handle: keepHandle, offset: 0, limit: 40 },
              'c-branch-gone'
            )
          ]),
        fauxResponse('Stale handle unavailable after branch.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      policy: {
        approval: 'auto-approve'
      },
      context: {
        enableObservations: true
      },
      tools: {
        customTools: [noteHandleTool]
      }
    })

    try {
      await session.prompt('Read keep.log and drop.log')
      expect(keepHandle).toMatch(/^[a-f0-9]{24}$/)
      expect(dropHandle).toMatch(/^[a-f0-9]{24}$/)
      expect(dropHandle).not.toBe(keepHandle)

      const compacted = await session.history.compact({ keepRecentTokens: 0 })
      expect(compacted.compacted).toBe(true)
      expect(compacted.summary).toContain('<eviction-landmarks>')
      expect(compacted.summary).toContain(keepHandle)

      const postCompact = await session.prompt('Verify retained vs pruned handles')
      const keepTrace = postCompact.toolTraces.find((trace) => trace.toolCallId === 'c-keep-ok')
      const dropTrace = postCompact.toolTraces.find((trace) => trace.toolCallId === 'c-drop-gone')
      expect(keepTrace?.toolName).toBe('ReadToolResult')
      expect(keepTrace?.isError).toBe(false)
      expect(keepTrace?.output).toContain('keep-0:')
      expect(dropTrace?.toolName).toBe('ReadToolResult')
      expect(dropTrace?.isError).toBe(true)

      session.history.branch(null)
      const postBranch = await session.prompt('Try stale handle on new branch')
      expect(postBranch.toolTraces[0]?.toolName).toBe('ReadToolResult')
      expect(postBranch.toolTraces[0]?.isError).toBe(true)
    } finally {
      await session.dispose()
    }
  })

  it('user touches sub-package files under step cap when running AgentSession, then scoped guidance and meter keep tree clean', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-scoped-meter-')
    await writeFile(join(cwd, 'AGENTS.md'), 'Root workspace policy.', 'utf8')
    await writeFile(
      join(cwd, 'DESIGN.md'),
      '---\ntheme: slate\n---\n--brand-color: #112233\n',
      'utf8'
    )
    await mkdir(join(cwd, 'packages', 'web'), { recursive: true })
    await writeFile(join(cwd, 'packages', 'web', 'AGENTS.md'), 'Web package rule.', 'utf8')
    await writeFile(join(cwd, 'packages', 'web', 'App.tsx'), 'export const App = () => 1\n', 'utf8')
    await writeFile(join(cwd, 'packages', 'web', 'Nav.tsx'), 'export const Nav = () => 2\n', 'utf8')

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'packages/web/App.tsx' }, 'r-app')]),
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'packages/web/App.tsx', old_string: '() => 1', new_string: '() => 3' },
            'e-app'
          )
        ]),
        fauxResponse([fauxToolCall('Read', { file_path: 'packages/web/Nav.tsx' }, 'r-nav')]),
        fauxResponse('Finished web update.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      context: {
        discoverGuidance: true,
        cacheRetention: 'short'
      },
      policy: {
        approval: 'auto-approve'
      },
      limits: {
        maxSteps: 4
      }
    })

    try {
      const result = await session.prompt('Inspect and update App.tsx')
      expect(result.text).toBe('Finished web update.')

      const requests = provider.getState().requests
      expect(requests).toHaveLength(4)

      expect(JSON.stringify(requests[0]?.messages)).toContain('Root workspace policy.')
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('Web package rule.')
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('[Runtime meter:')

      expect(requests[1]?.messages.slice(0, requests[0]?.messages.length)).toEqual(
        requests[0]?.messages
      )
      expect(JSON.stringify(requests[1]?.messages)).toContain('Web package rule.')
      expect(JSON.stringify(requests[1]?.messages)).toContain('--brand-color: #112233')

      const step3Tail = requests[2]?.messages.at(-1)
      const step3TailText = step3Tail?.parts[0]?.type === 'text' ? step3Tail.parts[0].text : ''
      expect(step3TailText).toContain('[Runtime meter: step 3/4')
      expect(step3TailText).toContain('1 modified file unverified')

      const step4Meters = (requests[3]?.messages ?? []).filter(
        (message) =>
          message.role === 'user' &&
          message.parts.some(
            (part) => part.type === 'text' && part.text.startsWith('[Runtime meter:')
          )
      )
      expect(step4Meters).toHaveLength(1)

      const persistedSerialized = JSON.stringify(session.history.messages())
      expect(persistedSerialized).not.toContain('Web package rule.')
      expect(persistedSerialized).not.toContain('--brand-color: #112233')
      expect(persistedSerialized).not.toContain('[Runtime meter:')
      expect(result.usage.cachedInputTokens).toBeGreaterThan(0)
    } finally {
      await session.dispose()
    }
  })

  it('user encounters rejected or failed compaction when calling session.compact, then typed CompactionFailedError exposes reason and kind', async () => {
    const rejectedProvider = createFauxChatProvider({
      responses: [
        fauxResponse('Completed turn 1.'),
        fauxResponse('', { finishReason: 'length' }),
        fauxResponse('', { finishReason: 'length' }),
        fauxResponse('', { finishReason: 'length' })
      ]
    })
    const rejectedSession = await createAgentSession({
      provider: rejectedProvider,
      cwd: null
    })
    try {
      await rejectedSession.prompt('First turn.')
      const error = await rejectedSession.history.compact().catch((err: Error) => err)
      expect(error).toBeInstanceOf(CompactionFailedError)
      if (!(error instanceof CompactionFailedError)) {
        throw new Error('Expected CompactionFailedError.')
      }
      expect(error.reason).toBe('rejected')
      expect(error.kind).toBe('compaction_rejected')
    } finally {
      await rejectedSession.dispose()
    }

    const failedProvider = createFauxChatProvider({
      responses: [
        fauxResponse('Completed turn 1.'),
        fauxError(new Error('Upstream summary backend unavailable'))
      ]
    })
    const failedSession = await createAgentSession({
      provider: failedProvider,
      cwd: null
    })
    try {
      await failedSession.prompt('First turn.')
      const error = await failedSession.history.compact().catch((err: Error) => err)
      expect(error).toBeInstanceOf(CompactionFailedError)
      if (!(error instanceof CompactionFailedError)) {
        throw new Error('Expected CompactionFailedError.')
      }
      expect(error.reason).toBe('failed')
      expect(error.kind).toBe('compaction_failed')
      expect(error.message).toContain('Upstream summary backend unavailable')
    } finally {
      await failedSession.dispose()
    }
  })
})
