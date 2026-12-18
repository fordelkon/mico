import { StepLimitError, type AgentEvent } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse, fauxText, fauxToolCall } from '@mico/ai-providers'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { defineExtension } from '../extensions'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { createMinimalHarness } from './minimal'

afterEach(removeTemporaryPaths)

describe('createMinimalHarness', () => {
  it('user starts a new session when resetting, then step hooks see the new tree ID', async () => {
    const sessions: (string | undefined)[] = []
    const harness = createMinimalHarness({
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
    const first = harness.getTree().header.id
    await harness.prompt('First')
    harness.reset()
    const second = harness.getTree().header.id
    await harness.prompt('Second')

    expect(second).not.toBe(first)
    expect(sessions).toEqual([first, second])
  })

  it('user runs minimal harness in a workspace when ambient guidance exists, then disk discovery is skipped unless provided', async () => {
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
    const harness = createMinimalHarness({
      provider,
      cwd,
      projectGuidance: 'EXPLICIT_GUIDANCE',
      appendSystemPrompt: 'APPENDED_HINT'
    })

    expect(harness.getActiveTools()).toEqual(['Read', 'Write', 'Edit', 'Bash'])
    const result = await harness.prompt('Hello')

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
    expect(JSON.stringify(harness.getMessages())).not.toContain('EXPLICIT_GUIDANCE')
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

    const harness = createMinimalHarness({ provider, cwd, cacheRetention: 'short' })
    const result = await harness.prompt('Update app.ts and verify.')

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
    expect(harness.getTotalUsage()).toEqual(result.usage)
    expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toBe('export const value = 2\n')
    expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('updated\n')
    expect(harness.getTree().size).toBe(10)
    expect(harness.getMessages()).toHaveLength(10)
  })

  it('user sets deny-all or acceptEdits approval when mutating tools run, then authorization policy is enforced', async () => {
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
    const deniedHarness = createMinimalHarness({
      provider: denyProvider,
      cwd,
      approval: 'deny-all'
    })
    const deniedResult = await deniedHarness.prompt('Try writing')

    expect(deniedResult.toolTraces[0]?.isError).toBe(false)
    expect(deniedResult.toolTraces[1]?.isError).toBe(true)
    expect(deniedResult.toolTraces[1]?.errorKind).toBe('denied')
    expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('original\n')

    const approvalCalls: string[] = []
    const acceptEditsProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Write', { file_path: 'file.txt', content: 'accepted\n' }, 'c-write-2'),
          fauxToolCall('Bash', { command: 'echo blocked' }, 'c-bash-2')
        ]),
        fauxResponse('Finished with acceptEdits.')
      ]
    })
    const acceptEditsHarness = createMinimalHarness({
      provider: acceptEditsProvider,
      cwd,
      permissionMode: 'acceptEdits',
      approval: async (request) => {
        approvalCalls.push(request.toolName)
        return false
      }
    })
    const acceptResult = await acceptEditsHarness.prompt('Write and run bash')

    expect(approvalCalls).toEqual(['Bash'])
    expect(acceptResult.toolTraces[0]?.isError).toBe(false)
    expect(acceptResult.toolTraces[1]?.isError).toBe(true)
    expect(acceptResult.toolTraces[1]?.errorKind).toBe('denied')
    expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('accepted\n')
  })

  it('user updates active tools dynamically when setActiveTools is called, then provider tools and system prompt update', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-tools-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First.'), fauxResponse('Second.'), fauxResponse('Third.')]
    })
    const harness = createMinimalHarness({ provider, cwd })

    harness.setActiveTools(['Read'])
    expect(harness.getActiveTools()).toEqual(['Read'])
    await harness.prompt('Step 1')

    harness.setActiveTools(['Read', 'Write'])
    expect(harness.getActiveTools()).toEqual(['Read', 'Write'])
    await harness.prompt('Step 2')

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
    const harness = createMinimalHarness({
      provider,
      cwd,
      steeringMode: 'all',
      followUpMode: 'one-at-a-time'
    })

    const observedEvents: AgentEvent[] = []
    let queued = false
    const unsubscribe = harness.subscribe((event) => {
      observedEvents.push(event)
      if (event.type === 'tool_execution_end' && !queued) {
        queued = true
        harness.steer('Use uppercase.')
        harness.followUp('Now summarize.')
      }
    })
    // Confirm faulty subscribers do not break execution.
    harness.subscribe(() => {
      throw new Error('subscriber bug')
    })

    const result = await harness.prompt('Read a.txt')
    unsubscribe()

    expect(result.text).toBe('Follow-up reply.')
    expect(result.steps).toHaveLength(3)
    expect(observedEvents.some((event) => event.type === 'steering_applied')).toBe(true)
    const userTexts = harness
      .getMessages()
      .filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(userTexts).toEqual(['Read a.txt', 'Use uppercase.', 'Now summarize.'])
  })

  it('user aborts resets or exceeds maxSteps when running minimal harness, then lifecycle invariants hold', async () => {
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
    const abortHarness = createMinimalHarness({
      provider: abortProvider,
      cwd: null,
      extensions: [
        defineExtension({
          name: 'custom-ext',
          setup(api) {
            api.registerTool(customTool)
          }
        })
      ]
    })

    abortHarness.subscribe((event) => {
      if (event.type === 'tool_execution_end') {
        abortHarness.abort()
      }
    })
    const abortedResult = await abortHarness.prompt('Run custom tool')
    await abortHarness.waitForIdle()

    expect(abortedResult.aborted).toBe(true)
    expect(abortedResult.toolTraces).toHaveLength(1)
    expect(abortedResult.toolTraces[0]?.output).toBe('ok')

    abortHarness.reset()
    expect(abortHarness.getMessages()).toEqual([])
    expect(abortHarness.getTotalUsage().totalTokens).toBe(0)

    const stepLimitProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' })]),
        fauxResponse([fauxText('Step 2')])
      ]
    })
    const limitedHarness = createMinimalHarness({
      provider: stepLimitProvider,
      cwd,
      maxSteps: 1
    })

    await expect(limitedHarness.prompt('Exceed limit')).rejects.toThrow(StepLimitError)
  })

  it('user hits repeated tool failures when running minimal harness, then continuation prompts persist and toolsAllowed turns false', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-tools-allowed-')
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

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-1')]),
        fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-2')]),
        fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-3')]),
        fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-4')]),
        fauxResponse([fauxToolCall('AlwaysFail', { target: 'a' }, 'call-5')]),
        fauxResponse('Summarizing after tools disabled.')
      ]
    })
    const harness = createMinimalHarness({
      provider,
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
      ]
    })

    const result = await harness.prompt('Retry tool')

    expect(result.text).toBe('Summarizing after tools disabled.')
    expect(observedSteps).toEqual([
      { step: 1, toolsAllowed: true },
      { step: 2, toolsAllowed: true },
      { step: 3, toolsAllowed: true },
      { step: 4, toolsAllowed: true },
      { step: 5, toolsAllowed: true },
      { step: 6, toolsAllowed: false }
    ])

    const persisted = harness.getMessages()
    const continuationIndices = persisted
      .map((message, index) => ({ message, index }))
      .filter(
        ({ message }) =>
          message.role === 'user' &&
          message.parts[0]?.type === 'text' &&
          message.parts[0].text.includes('The same tool requests failed repeatedly.')
      )
    expect(continuationIndices).toHaveLength(2)
    expect(persisted[continuationIndices[0].index - 1]?.role).toBe('tool')
    expect(persisted[continuationIndices[1].index - 1]?.role).toBe('tool')
    const secondPrompt = continuationIndices[1].message.parts[0]
    expect(secondPrompt?.type === 'text' ? secondPrompt.text : '').toContain('Tools are disabled')
  })

  it('user hits output token limit when running minimal harness, then recovery continuation prompt persists in session tree', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-length-continue-')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('First truncated chunk.', { finishReason: 'length' }),
        fauxResponse('Continued remainder.')
      ]
    })
    const harness = createMinimalHarness({ provider, cwd })

    const result = await harness.prompt('Write a long response')

    expect(result.text).toBe('Continued remainder.')
    const messages = harness.getMessages()
    expect(messages).toHaveLength(4)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[2]?.role).toBe('user')
    const recoveryPart = messages[2]?.parts[0]
    expect(recoveryPart?.type === 'text' ? recoveryPart.text : '').toContain(
      'Output token limit hit.'
    )
    expect(messages[3]?.role).toBe('assistant')
  })

  it('user resets and steers again when aborting during prepareNextStep, then stale steering never consumes fresh steering', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-steer-gen-')
    await writeFile(join(cwd, 'a.txt'), 'hello', 'utf8')
    let shouldAbortTransform = true

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'c-1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'c-2')]),
        fauxResponse('Applied fresh steering.')
      ]
    })
    const harness = createMinimalHarness({
      provider,
      cwd,
      extensions: [
        defineExtension({
          name: 'abort-on-step-2',
          setup(api) {
            api.onTransformContext(({ messages }) => {
              if (shouldAbortTransform && messages.length > 1) {
                shouldAbortTransform = false
                harness.abort()
              }
              return undefined
            })
          }
        })
      ]
    })

    let queuedStale = false
    harness.subscribe((event) => {
      if (event.type === 'tool_execution_end' && !queuedStale) {
        queuedStale = true
        harness.steer('stale steering')
      }
    })

    const abortedTurn = await harness.prompt('First attempt')
    expect(abortedTurn.aborted).toBe(true)

    harness.reset()
    harness.steer('fresh steering')
    const secondTurn = await harness.prompt('Second attempt')

    expect(secondTurn.aborted).toBe(false)
    expect(secondTurn.text).toBe('Applied fresh steering.')
    const userTexts = harness
      .getMessages()
      .filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(userTexts).toEqual(['Second attempt', 'fresh steering'])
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

    const harness = createMinimalHarness({ provider, cwd, cacheRetention: 'short' })
    expect(harness.getActiveTools()).toEqual(['Read', 'Write', 'Edit', 'Bash'])

    await harness.prompt('Turn 1')
    harness.setActiveTools(['Read'])
    expect(harness.getActiveTools()).toEqual(['Read'])

    const turn2 = await harness.prompt('Turn 2 read and attempt write')
    expect(turn2.toolTraces[0]?.toolName).toBe('Read')
    expect(turn2.toolTraces[0]?.isError).toBe(false)
    expect(turn2.toolTraces[1]?.toolName).toBe('Write')
    expect(turn2.toolTraces[1]?.isError).toBe(true)
    expect(turn2.toolTraces[1]?.errorKind).toBe('blocked')
    expect(turn2.toolTraces[1]?.output).toContain('Tool "Write" is currently disabled.')
    expect(turn2.toolTraces[1]?.output).toContain('Currently active tools: Read.')
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('original\n')

    // Re-enable Write without rebuilding Token-0 prefix.
    harness.setActiveTools(['Read', 'Write'])
    expect(harness.getActiveTools()).toEqual(['Read', 'Write'])
    const turn3 = await harness.prompt('Turn 3 write after re-enable')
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
    harness.setActiveTools(['Read'], { rebuildPrefix: true })
    await harness.prompt('Turn 4 with explicit rebuild')
    const rebuiltReq = provider.getState().requests[5]
    expect(rebuiltReq?.tools?.map((tool) => tool.name)).toEqual(['Read'])
    const rebuiltSystem = rebuiltReq?.messages[0]?.parts[0]
    expect(rebuiltSystem?.type === 'text' ? rebuiltSystem.text : '').not.toContain('- Write:')
  })

  it('user runs turns with a custom approval callback when no tools change, then denials reset per turn without rebuilding system prompt', async () => {
    const cwd = await createTemporaryWorkspace('mico-min-custom-approval-')
    let shouldApprove = false
    const approvalCalls: string[] = []
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'out.txt', content: 'v1' }, 'w1')]),
        fauxResponse([fauxToolCall('Write', { file_path: 'out.txt', content: 'v1' }, 'w2')]),
        fauxResponse('Turn 1 denied.'),
        fauxResponse([fauxToolCall('Write', { file_path: 'out.txt', content: 'v1' }, 'w3')]),
        fauxResponse('Turn 2 approved.')
      ]
    })

    const harness = createMinimalHarness({
      provider,
      cwd,
      approval: async (req) => {
        approvalCalls.push(`${req.toolCallId}:${shouldApprove}`)
        return shouldApprove
      }
    })

    const turn1 = await harness.prompt('Attempt write twice')
    expect(turn1.toolTraces.every((trace) => trace.errorKind === 'denied')).toBe(true)
    // Remembered denial suppresses second prompt within the same turn.
    expect(approvalCalls).toEqual(['w1:false'])

    shouldApprove = true
    const turn2 = await harness.prompt('Retry write on next turn')
    expect(turn2.toolTraces[0]?.isError).toBe(false)
    expect(approvalCalls).toEqual(['w1:false', 'w3:true'])

    const reqs = provider.getState().requests
    expect(JSON.stringify(reqs[3]?.messages[0])).toBe(JSON.stringify(reqs[0]?.messages[0]))
    expect(JSON.stringify(reqs[3]?.tools)).toBe(JSON.stringify(reqs[0]?.tools))
  })
})
