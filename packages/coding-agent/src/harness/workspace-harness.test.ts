import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { defineExtension, type ExtensionErrorEvent } from '../extensions'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { createWorkspaceHarness } from './workspace-harness'

afterEach(removeTemporaryPaths)

describe('createWorkspaceHarness', () => {
  it('user enables or disables ambient discovery when creating workspace harness, then guidance and skills match configuration', async () => {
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
    const discoveredHarness = await createWorkspaceHarness({
      provider: discoveredProvider,
      cwd,
      userHome: fakeHome
    })
    await discoveredHarness.prompt('Hi')
    await discoveredHarness.dispose()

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
    expect(JSON.stringify(discoveredHarness.getMessages())).not.toContain('Always run pnpm test.')
    expect(JSON.stringify(discoveredHarness.getMessages())).not.toContain('deploy-check')

    const optOutProvider = createFauxChatProvider({ responses: [fauxResponse('Clean.')] })
    const optOutHarness = await createWorkspaceHarness({
      provider: optOutProvider,
      cwd,
      userHome: fakeHome,
      discoverGuidance: false,
      discoverSkills: false
    })
    await optOutHarness.prompt('Hi')
    await optOutHarness.dispose()

    const optOutSerialized = JSON.stringify(optOutProvider.getState().requests[0]?.messages ?? [])
    expect(optOutSerialized).not.toContain('Always run pnpm test.')
    expect(optOutSerialized).not.toContain('deploy-check')
  })

  it('user installs extensions when running workspace harness, then custom tools hooks blocks modifications and transforms apply', async () => {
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      extensions: [ext, faultyExt],
      onExtensionError: (event) => errors.push(event),
      approval: async (request) => {
        approvalRequests.push(`${request.toolName}:${request.reason}`)
        return true
      }
    })

    const result = await harness.prompt('Run checks')
    await harness.dispose()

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

  it('user persists labels and branches a JSONL session when reloading workspace harness, then history survives and branches cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-jsonl-')
    const sessionFile = join(cwd, '.sessions', 'session.jsonl')

    const provider1 = createFauxChatProvider({
      responses: [fauxResponse('Answer one.'), fauxResponse('Answer two.')]
    })
    const harness1 = await createWorkspaceHarness({
      provider: provider1,
      cwd,
      sessionFile,
      discoverGuidance: false,
      discoverSkills: false
    })

    await harness1.prompt('Question one')
    const firstTurnLeaf = harness1.getTree().leafId
    expect(firstTurnLeaf).not.toBeNull()
    if (firstTurnLeaf) {
      await harness1.label(firstTurnLeaf, 'turn-1-done')
    }
    await harness1.prompt('Question two')
    await harness1.dispose()

    const rawJsonl = await readFile(sessionFile, 'utf8')
    expect(rawJsonl.trim().split('\n').length).toBeGreaterThanOrEqual(5)

    const provider2 = createFauxChatProvider({
      responses: [fauxResponse('Branched answer.')]
    })
    const harness2 = await createWorkspaceHarness({
      provider: provider2,
      cwd,
      sessionFile,
      discoverGuidance: false,
      discoverSkills: false
    })

    expect(harness2.getMessages()).toHaveLength(4)
    expect(firstTurnLeaf ? harness2.getTree().getLabel(firstTurnLeaf) : undefined).toBe(
      'turn-1-done'
    )

    harness2.branch(firstTurnLeaf)
    expect(harness2.getMessages()).toHaveLength(2)

    await harness2.prompt('Alternate second question')
    expect(harness2.getMessages()).toHaveLength(4)
    const lastUser = harness2.getMessages()[2]
    expect(lastUser?.parts[0]?.type === 'text' ? lastUser.parts[0].text : '').toBe(
      'Alternate second question'
    )

    await harness2.dispose()
    await expect(harness2.prompt('After dispose')).rejects.toThrow(/disposed/i)
  })

  it('user compacts a workspace session manually when file tools were used, then cut-point safety file ops and reload work', async () => {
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
        fauxResponse('Continued after compaction.')
      ]
    })

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      sessionFile,
      discoverGuidance: false,
      discoverSkills: false,
      extensions: [compactExt]
    })

    await harness.prompt('Read alpha and edit beta')
    await harness.prompt('Follow up note')

    const compactResult = await harness.compact({
      customInstructions: 'Focus on edits.',
      keepRecentTokens: 12
    })

    expect(compactResult.compacted).toBe(true)
    expect(compactResult.readFiles).toEqual(['alpha.ts'])
    expect(compactResult.modifiedFiles).toEqual(['beta.ts'])
    expect(compactResult.summary).toContain('Compact checkpoint summary.')
    expect(compactResult.summary).toContain('<read-files>\nalpha.ts\n</read-files>')
    expect(compactResult.summary).toContain('<modified-files>\nbeta.ts\n</modified-files>')
    expect(compactHooks).toEqual(['before:6', 'after:alpha.ts|beta.ts'])

    // Verify tool call/result pairs were never split and kept tail remains intact.
    const replayAfterCompact = harness.getMessages()
    expect(replayAfterCompact[0]?.role).toBe('user')
    expect(replayAfterCompact.every((msg, idx) => msg.role !== 'tool' || idx > 0)).toBe(true)

    const summaryRequest = provider.getState().requests[3]
    const summarySystem = summaryRequest?.messages[0]?.parts[0]
    expect(summarySystem?.type === 'text' ? summarySystem.text : '').toContain('Focus on edits.')
    expect(summarySystem?.type === 'text' ? summarySystem.text : '').toContain(
      'Preserve exact symbols.'
    )

    const nextResult = await harness.prompt('Continue work')
    expect(nextResult.text).toBe('Continued after compaction.')
    await harness.dispose()

    const reloaded = await createWorkspaceHarness({
      provider: createFauxChatProvider({ responses: [] }),
      cwd,
      sessionFile,
      discoverGuidance: false,
      discoverSkills: false
    })
    const reloadedFirst = reloaded.getMessages()[0]?.parts[0]
    expect(reloadedFirst?.type === 'text' ? reloadedFirst.text : '').toContain(
      'Compact checkpoint summary.'
    )
    await reloaded.dispose()
  })

  it('user enables mid-turn auto-compaction when a tool output exceeds budget, then the next step receives compacted history', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-autocompact-')
    const largeText = Array.from({ length: 120 }, (_, i) => `line-${i}: ${'x'.repeat(20)}`).join(
      '\n'
    )
    await writeFile(join(cwd, 'big.txt'), largeText, 'utf8')

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'big.txt' }, 'c-big')]),
        // Auto-compaction summary response
        fauxResponse('Mid-turn compacted summary of big.txt.'),
        // Final model step after mid-turn compaction
        fauxResponse('Finished after auto-compaction.')
      ]
    })

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      autoCompaction: {
        enabled: true,
        budgetTokens: 200,
        keepRecentTokens: 0,
        midTurn: true
      }
    })

    const result = await harness.prompt('Inspect big.txt')
    await harness.dispose()

    expect(result.text).toBe('Finished after auto-compaction.')
    const calls = provider.getState().requests
    expect(calls).toHaveLength(3)
    const thirdCallMessages = calls[2]?.messages ?? []
    const checkpointMessage = thirdCallMessages.find(
      (message) =>
        message.role === 'user' &&
        message.parts[0]?.type === 'text' &&
        message.parts[0].text.includes('Mid-turn compacted summary of big.txt.')
    )
    expect(checkpointMessage).toBeDefined()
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      toolProfile: 'minimal',
      enableObservations: true
    })

    expect(harness.getActiveTools()).toContain('ReadToolResult')
    const result = await harness.prompt('Read huge.log')
    await harness.dispose()

    expect(result.text).toBe('Inspected full observation.')
    expect(result.toolTraces[1]?.toolName).toBe('ReadToolResult')
    expect(result.toolTraces[1]?.isError).toBe(false)
    expect(result.toolTraces[1]?.output).toContain('row-0:')
  })

  it('user cancels compaction via extension or compacts empty history when calling compact, then compacted is false', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-cancel-compact-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Turn one reply.')]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      extensions: [
        defineExtension({
          name: 'cancel-compact',
          setup(api) {
            api.onBeforeCompact(() => ({ cancel: true }))
          }
        })
      ]
    })

    const emptyCompact = await harness.compact()
    expect(emptyCompact).toEqual({
      compacted: false,
      tokensBefore: 0,
      readFiles: [],
      modifiedFiles: []
    })

    await harness.prompt('Hello')
    const cancelledCompact = await harness.compact()
    expect(cancelledCompact.compacted).toBe(false)
    expect(cancelledCompact.tokensBefore).toBeGreaterThan(0)
    await harness.dispose()
  })

  it('user enables pre-prompt auto-compaction when prior history exceeds budget, then history compacts before the new turn', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-precompact-')
    const longAnswer = 'Detail '.repeat(120)
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse(longAnswer),
        fauxResponse('Pre-prompt checkpoint summary.'),
        fauxResponse('Turn 2 reply.')
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      autoCompaction: {
        enabled: true,
        budgetTokens: 150,
        midTurn: false
      }
    })

    await harness.prompt('Generate lots of detail.')
    const turn2 = await harness.prompt('Short next question.')
    await harness.dispose()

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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false
    })

    await harness.prompt('Turn one request')
    await harness.prompt('Turn two request')

    const compactResult = await harness.compact({ keepRecentTokens: 16 })
    expect(compactResult.compacted).toBe(true)

    const replayAfterCompact = harness.getMessages()
    const retainedAssistant = replayAfterCompact.find((message) => message.role === 'assistant')
    if (retainedAssistant?.role !== 'assistant') {
      throw new Error('Expected retained assistant message.')
    }
    expect(retainedAssistant.replay).toBeUndefined()
    expect(retainedAssistant.parts.some((part) => part.type === 'reasoning')).toBe(true)

    const turn3 = await harness.prompt('Turn three request')
    expect(turn3.text).toBe('Post-checkpoint turn 3 reply.')

    const turn3Request = provider.getState().requests[3]
    const sentAssistants = (turn3Request?.messages ?? []).filter(
      (message) => message.role === 'assistant'
    )
    expect(sentAssistants).toHaveLength(1)
    expect(sentAssistants[0]?.role === 'assistant' ? sentAssistants[0].replay : 'invalid').toBe(
      undefined
    )

    const finalAssistants = harness.getMessages().filter((message) => message.role === 'assistant')
    expect(finalAssistants).toHaveLength(2)
    expect(finalAssistants[0]?.role === 'assistant' ? finalAssistants[0].replay : 'invalid').toBe(
      undefined
    )
    expect(
      finalAssistants[1]?.role === 'assistant' ? finalAssistants[1].replay : undefined
    ).toEqual({ provider: 'openai-responses', responseId: 'resp_post_3' })

    await harness.dispose()
  })

  it('user hits read-only session file during a tool step when JSONL persistence fails, then error surfaces without unhandled rejection', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-readonly-jsonl-')
    const sessionFile = join(cwd, 'session.jsonl')
    await writeFile(join(cwd, 'file.txt'), 'content', 'utf8')

    const unhandled: string[] = []
    const onUnhandledRejection: NodeJS.UnhandledRejectionListener = (reason) => {
      unhandled.push(reason instanceof Error ? reason.message : String(reason))
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const lockTool = registerTool(
      defineAgentTool({
        name: 'LockSessionFile',
        description: 'Makes the session JSONL file read-only.',
        inputSchema: z.strictObject({}),
        isConcurrencySafe: () => false,
        operation: () => ({ kind: 'read-only' }),
        execute: async () => {
          await chmod(sessionFile, 0o444)
          return { output: 'locked' }
        }
      })
    )

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('LockSessionFile', {}, 'call-lock')]),
        fauxResponse('Should not run after persistence error.')
      ]
    })

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      sessionFile,
      discoverGuidance: false,
      discoverSkills: false,
      customTools: [lockTool]
    })

    try {
      await expect(harness.prompt('Run lock tool')).rejects.toThrow(/EACCES|permission denied/i)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
      expect(provider.getState().callCount).toBe(1)
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      await chmod(sessionFile, 0o644).catch(() => {})
      await harness.dispose()
    }
  })

  it('user resets a disposed workspace harness when calling reset, then an error is thrown', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-reset-disposed-')
    const provider = createFauxChatProvider({ responses: [] })
    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false
    })

    await harness.dispose()
    expect(() => harness.reset()).toThrow(/disposed/i)
  })
})
