import type { TelemetrySpanEnd } from '@mico/agent-core'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers'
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
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { defineExtension, type ExtensionErrorEvent } from '../extensions'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { createLocalContextSnapshotExtension } from '../extensions/builtin'
import { createWorkspaceHarness } from './workspace'
import { WorkspaceSnapshotStore } from '../workspace/snapshot'

afterEach(async () => {
  vi.useRealTimers()
  await removeTemporaryPaths()
})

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
        fauxResponse('Continued after compaction.'),
        fauxResponse('Second checkpoint summary.')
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

    await harness.prompt('Read alpha and edit beta. Must never modify legacy/schema.sql.')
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
    const secondCompact = await harness.compact()
    expect(secondCompact.compacted).toBe(true)
    expect(secondCompact.pinnedConstraints).toEqual(['Must never modify legacy/schema.sql.'])
    expect(secondCompact.readFiles).toEqual(['alpha.ts'])
    expect(secondCompact.modifiedFiles).toEqual(['beta.ts'])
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
      'Second checkpoint summary.'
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

  it('user exceeds a soft budget with fixed instructions when the tail still fits, then no summary displaces that tail', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Retain this answer.'),
        fauxResponse('Next answer.'),
        fauxResponse('Extra call.')
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd: await createTemporaryWorkspace('mico-fixed-prefix-'),
      discoverSkills: false,
      discoverGuidance: false,
      includeTools: [],
      appendSystemPrompt: 'Fixed instructions. '.repeat(200),
      autoCompaction: { enabled: true, budgetTokens: 500, keepRecentTokens: 200, midTurn: false }
    })
    try {
      await harness.prompt('First question.')
      await harness.prompt('Continue.')
      expect(provider.getState().requests).toHaveLength(2)
      expect(JSON.stringify(provider.getState().requests[1].messages)).toContain(
        'Retain this answer.'
      )
    } finally {
      await harness.dispose()
    }
  })

  it('user returns to an earlier checkpoint when the prefix exceeds budget, then only an explicit rewrite runs', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Original.'),
        fauxResponse('Checkpoint. '.repeat(300)),
        fauxResponse('One branch.'),
        fauxResponse('Other branch.'),
        fauxResponse('Continued.'),
        fauxResponse('Custom rewrite.')
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd: await createTemporaryWorkspace('mico-checkpoint-branch-'),
      discoverSkills: false,
      discoverGuidance: false,
      includeTools: [],
      autoCompaction: { enabled: true, budgetTokens: 500, keepRecentTokens: 0, midTurn: false }
    })
    try {
      await harness.prompt('First.')
      await harness.compact()
      const checkpoint = harness.getTree().leafId
      await harness.prompt('Explore.')
      harness.branch(checkpoint)
      await harness.prompt('Try another way.')
      await harness.prompt('Continue.')
      expect(provider.getState().requests).toHaveLength(5)
      expect(JSON.stringify(provider.getState().requests.at(-1)?.messages)).not.toContain(
        'One branch.'
      )
      const rewritten = await harness.compact({
        customInstructions: 'Focus on the chosen approach.'
      })
      expect(rewritten.summary).toContain('Custom rewrite.')
    } finally {
      await harness.dispose()
    }
  })

  it('user exceeds the hard input limit when the whole history is retained, then a summary frees the window', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('x'.repeat(13_000)),
        fauxResponse('Source condensed.'),
        fauxResponse('Done.')
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd: await createTemporaryWorkspace('mico-hard-window-'),
      discoverSkills: false,
      discoverGuidance: false,
      includeTools: [],
      autoCompaction: {
        enabled: true,
        budgetTokens: 500,
        contextWindow: 8192,
        keepRecentTokens: 8192,
        midTurn: false
      }
    })
    try {
      await harness.prompt('Generate details.')
      const next = await harness.prompt('y'.repeat(13_000))
      expect(next.text).toBe('Done.')
      expect(JSON.stringify(provider.getState().requests.at(-1)?.messages)).toContain(
        'Source condensed.'
      )
    } finally {
      await harness.dispose()
    }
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
      await expect(harness.prompt('Run lock tool')).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
        path: sessionFile
      })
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

  it('user pauses past cache idle TTL across turns when observations are enabled, then stale tool outputs sweep and budget applies', async () => {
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      enableObservations: true,
      cacheRetention: 'short',
      applicationInputBudgetTokens: 48_000
    })

    try {
      await harness.prompt('Read a.txt')
      // Turn 1 step 2 saw full a.txt (not idle-swept yet).
      const turn1Step2Tool = provider
        .getState()
        .requests[1]?.messages.find((m) => m.role === 'tool')
      const turn1Output =
        turn1Step2Tool?.role === 'tool' ? (turn1Step2Tool.parts[0]?.output ?? '') : ''
      expect(turn1Output).toContain('alpha-line-39:')
      expect(turn1Output).not.toContain('ReadToolResult handle=')

      // Advance past short cache TTL (5.5 min -> 6 min).
      vi.advanceTimersByTime(6 * 60_000)

      await harness.prompt('Now read b.txt')
      // After reading b.txt (which is now the newest tool batch), older a.txt was swept on turn 2 step 1
      // or step 2 -> wait: turn 2 step 1 has only a.txt (the newest batch), so let's verify a 2nd batch
      // before idle expiry sweeps a.txt on turn 3 after idle expiry!
      vi.advanceTimersByTime(6 * 60_000)
      provider.appendResponses([fauxResponse('Swept older observation.')])
      await harness.prompt('Summarize both files')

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
      await harness.dispose()
    }
  })

  it('user compacts when an 8K window cannot fit the cached history, then each batch leaves room for output and preserves the rule', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('界'.repeat(8_000)),
        ...Array.from({ length: 4 }, () => fauxResponse('Checkpoint.'))
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd: await createTemporaryWorkspace('mico-ws-small-window-'),
      discoverGuidance: false,
      discoverSkills: false,
      cacheRetention: 'short',
      autoCompaction: { enabled: true, contextWindow: 8192 }
    })
    try {
      await harness.prompt('Do not change src/api.ts.')
      const result = await harness.compact()
      const batches = provider.getState().requests.slice(1)
      expect(result.summary).toContain('Do not change src/api.ts.')
      // Two batches suffice if the first also carries the start of the large reply.
      expect(batches).toHaveLength(2)
      expect(JSON.stringify(batches).match(/界/g)).toHaveLength(8_000)
      for (const batch of batches) {
        expect(
          estimatePreparedContextTokens(batch.messages, batch.tools).estimatedInputTokens
        ).toBeLessThanOrEqual(6144)
      }
    } finally {
      await harness.dispose()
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      cacheRetention: 'short',
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })],
      autoCompaction: {
        enabled: false,
        contextWindow: 128_000,
        reserveTokens: 16_000
      },
      telemetry: {
        traceId: 'trace-compact-1',
        sink: {
          onSpanEnd: (span) => endedSpans.push(span)
        }
      }
    })

    try {
      await harness.prompt('Inspect src.ts')
      const compacted = await harness.compact()
      expect(compacted.compacted).toBe(true)

      const requests = provider.getState().requests
      expect(requests).toHaveLength(3)
      const liveStep2 = requests[1]
      const hotCompactReq = requests[2]
      expect(liveStep2).toBeDefined()
      expect(hotCompactReq).toBeDefined()

      // Byte-for-byte prefix alignment: tools + system + LocalContextSnapshot + shared conversation prefix.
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

      // Telemetry span forwarded into generateCompactionSummary.
      expect(endedSpans.some((span) => span.traceId === 'trace-compact-1')).toBe(true)
    } finally {
      await harness.dispose()
    }
  })

  it('user checkpoints and rewinds large files symlinks and modes when using shadow git, then exact state restores and temp repo cleans up', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-shadow-git-')
    const largeBuffer = Buffer.alloc(1_500_000, 0x61) // 1.5 MiB (> 1 MiB old memory cap)
    await mkdir(join(cwd, 'bin'), { recursive: true })
    await mkdir(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })
    await writeFile(join(cwd, 'large.bin'), largeBuffer)
    const script = join(cwd, 'bin', 'run.sh')
    await writeFile(script, '#!/bin/sh\necho v1\n', { mode: 0o755 })
    // Windows does not expose Unix execute bits. Compare what the filesystem recorded.
    const executeBits = (await stat(script)).mode & 0o111
    await symlink('large.bin', join(cwd, 'large.link'))
    await writeFile(join(cwd, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    // Hostile hook in user's .git must NEVER execute during shadow-git snapshot or restore.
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

    // Mutate workspace heavily: truncate large file, drop exec bit, replace symlink, add stray files/dirs.
    await writeFile(join(cwd, 'large.bin'), 'corrupted', 'utf8')
    await chmod(script, 0o644)
    await writeFile(script, 'broken', 'utf8')
    await unlink(join(cwd, 'large.link'))
    await writeFile(join(cwd, 'large.link'), 'no longer a link')
    await mkdir(join(cwd, 'stray-dir', 'nested'), { recursive: true })
    await writeFile(join(cwd, 'stray-dir', 'nested', 'junk.txt'), 'junk', 'utf8')
    await mkdir(join(cwd, 'empty-stray-dir'), { recursive: true })

    await store.restore(snapshot)

    expect((await readFile(join(cwd, 'large.bin'))).equals(largeBuffer)).toBe(true)
    expect(await readFile(script, 'utf8')).toBe('#!/bin/sh\necho v1\n')
    expect((await stat(script)).mode & 0o111).toBe(executeBits)
    expect((await lstat(join(cwd, 'large.link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(join(cwd, 'large.link'))).toBe('large.bin')
    await expect(access(join(cwd, 'stray-dir'))).rejects.toThrow('ENOENT')
    await expect(access(join(cwd, 'empty-stray-dir'))).rejects.toThrow('ENOENT')
    // Ignored directories stay untouched and hostile .git hook never ran.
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

  it('user checkpoints and rewinds a workspace when git is unavailable, then snapshot store falls back to memory cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-mem-fallback-')
    const script = join(cwd, 'script.sh')
    await writeFile(script, '#!/bin/sh\necho ok\n', { mode: 0o755 })
    const executeBits = (await stat(script)).mode & 0o111
    await symlink('script.sh', join(cwd, 'script.link'))

    const store = new WorkspaceSnapshotStore(cwd, {
      gitExecutable: '/nonexistent-git-binary-for-fallback-test'
    })
    const snapshot = await store.capture()
    expect(snapshot.backend).toBe('memory')
    expect(snapshot.fileCount).toBe(2)

    await writeFile(script, 'corrupted', 'utf8')
    await chmod(script, 0o644)
    await unlink(join(cwd, 'script.link'))
    await mkdir(join(cwd, 'new-empty-dir'), { recursive: true })
    await writeFile(join(cwd, 'stray.txt'), 'remove me', 'utf8')

    await store.restore(snapshot)

    expect(await readFile(script, 'utf8')).toBe('#!/bin/sh\necho ok\n')
    expect((await stat(script)).mode & 0o111).toBe(executeBits)
    expect((await lstat(join(cwd, 'script.link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(join(cwd, 'script.link'))).toBe('script.sh')
    await expect(access(join(cwd, 'stray.txt'))).rejects.toThrow('ENOENT')
    await expect(access(join(cwd, 'new-empty-dir'))).rejects.toThrow('ENOENT')
    await store.dispose()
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      sessionFile,
      sessionId: 'fixed-session-id',
      discoverGuidance: false,
      discoverSkills: false,
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })]
    })

    try {
      const ckpt = await harness.checkpointWorkspace('clean-start')
      expect(ckpt.backend).toBe('shadow-git')

      await harness.prompt('Try approach 1')
      expect(await readFile(join(cwd, 'temp-attempt.ts'), 'utf8')).toContain('bad = 1')

      // Rewind workspace AND inject dead-end lesson + abandoned branch summary.
      await harness.rewindWorkspace(ckpt.id, {
        lesson: 'Do not create temp-attempt.ts; edit src.ts directly.',
        summarizeAbandonedBranch: true
      })

      await expect(access(join(cwd, 'temp-attempt.ts'))).rejects.toThrow('ENOENT')
      const replayAfterRewind = harness.getMessages()
      expect(replayAfterRewind).toHaveLength(1)
      const branchSummaryText =
        replayAfterRewind[0]?.parts[0]?.type === 'text' ? replayAfterRewind[0].parts[0].text : ''
      expect(branchSummaryText).toContain('[Branch summary]')
      expect(branchSummaryText).toContain('Do not create temp-attempt.ts; edit src.ts directly.')
      expect(branchSummaryText).toContain('temp-attempt.ts')

      // Write a new file before next turn so refreshed LocalContextSnapshot must see it.
      await writeFile(join(cwd, 'post-rewind.ts'), 'export const fresh = true\n', 'utf8')
      await harness.prompt('Try approach 2')

      const turn2Req = provider.getState().requests[2]
      const turn2Serialized = JSON.stringify(turn2Req?.messages ?? [])
      expect(turn2Serialized).toContain('Do not create temp-attempt.ts; edit src.ts directly.')
      expect(turn2Serialized).toContain('post-rewind.ts')
      expect(turn2Serialized).not.toContain('temp-attempt.ts (')

      // Reset with the SAME fixed sessionId must also invalidate LocalContextSnapshot.
      await writeFile(join(cwd, 'post-reset.ts'), 'export const afterReset = true\n', 'utf8')
      harness.reset()
      await harness.prompt('Turn after reset')

      const turn3Req = provider.getState().requests[3]
      const turn3Serialized = JSON.stringify(turn3Req?.messages ?? [])
      expect(turn3Serialized).toContain('post-reset.ts')
    } finally {
      await harness.dispose()
    }

    // Verify JSONL persisted the injected branch_summary cleanly.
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
        // Compaction summary response
        fauxResponse('<summary>Compacted log inspection.</summary>'),
        // Post-compaction turn checks BOTH retained handle (succeeds) and non-retained handle (pruned)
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
        // Post-branch turn checks retained handle again; branch() must have cleared observations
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

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      toolProfile: 'minimal',
      enableObservations: true,
      customTools: [noteHandleTool]
    })

    try {
      await harness.prompt('Read keep.log and drop.log')
      expect(keepHandle).toMatch(/^[a-f0-9]{24}$/)
      expect(dropHandle).toMatch(/^[a-f0-9]{24}$/)
      expect(dropHandle).not.toBe(keepHandle)

      const compacted = await harness.compact()
      expect(compacted.compacted).toBe(true)
      expect(compacted.summary).toContain('<eviction-landmarks>')
      expect(compacted.summary).toContain(keepHandle)

      const postCompact = await harness.prompt('Verify retained vs pruned handles')
      expect(postCompact.toolTraces[0]?.toolName).toBe('ReadToolResult')
      expect(postCompact.toolTraces[0]?.isError).toBe(false)
      expect(postCompact.toolTraces[0]?.output).toContain('keep-0:')
      expect(postCompact.toolTraces[1]?.toolName).toBe('ReadToolResult')
      expect(postCompact.toolTraces[1]?.isError).toBe(true)

      harness.branch(null)
      const postBranch = await harness.prompt('Try stale handle on new branch')
      expect(postBranch.toolTraces[0]?.toolName).toBe('ReadToolResult')
      expect(postBranch.toolTraces[0]?.isError).toBe(true)
    } finally {
      await harness.dispose()
    }
  })

  it('user touches sub-package files under step cap when running workspace harness, then scoped guidance and meter keep tree clean', async () => {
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
        // Step 1/4: Read App.tsx -> loads packages/web/AGENTS.md + DESIGN.md
        fauxResponse([fauxToolCall('Read', { file_path: 'packages/web/App.tsx' }, 'r-app')]),
        // Step 2/4: Edit App.tsx -> triggers unverifiedModifiedFiles = 1; scoped guidance NOT duplicated
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'packages/web/App.tsx', old_string: '() => 1', new_string: '() => 3' },
            'e-app'
          )
        ]),
        // Step 3/4 (75% >= 60%): transient runtime meter appears at tail with 1 unverified file
        fauxResponse([fauxToolCall('Read', { file_path: 'packages/web/Nav.tsx' }, 'r-nav')]),
        // Step 4/4 (100% >= 60%): transient runtime meter appears once at tail (no stacking)
        fauxResponse('Finished web update.')
      ]
    })

    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: true,
      discoverSkills: false,
      maxSteps: 4,
      cacheRetention: 'short'
    })

    try {
      const result = await harness.prompt('Inspect and update App.tsx')
      expect(result.text).toBe('Finished web update.')

      const requests = provider.getState().requests
      expect(requests).toHaveLength(4)

      // Step 1: only root AGENTS.md, no scoped guidance, no runtime meter.
      expect(JSON.stringify(requests[0]?.messages)).toContain('Root workspace policy.')
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('Web package rule.')
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('[Runtime meter:')

      // Step 2: Step 1 prefix is byte-identical; scoped AGENTS.md + DESIGN.md injected at tail.
      expect(requests[1]?.messages.slice(0, requests[0]?.messages.length)).toEqual(
        requests[0]?.messages
      )
      expect(JSON.stringify(requests[1]?.messages)).toContain('Web package rule.')
      expect(JSON.stringify(requests[1]?.messages)).toContain('--brand-color: #112233')
      expect(JSON.stringify(requests[1]?.messages)).not.toContain('[Runtime meter:')

      // Step 3 (step 3/4 = 75%): Step 2 prefix stays byte-identical (scoped guidance latched at Step 2 tail);
      // transient runtime meter appears at the very end with unverified modified file count.
      expect(requests[2]?.messages.slice(0, requests[1]?.messages.length)).toEqual(
        requests[1]?.messages
      )
      const step3Tail = requests[2]?.messages.at(-1)
      const step3TailText = step3Tail?.parts[0]?.type === 'text' ? step3Tail.parts[0].text : ''
      expect(step3TailText).toContain('[Runtime meter: step 3/4')
      expect(step3TailText).toContain('1 modified file unverified')

      // Step 4 (step 4/4 = 100%): Step 3's transient meter did NOT stack; Step 3 prefix (excluding its transient meter) stays byte-identical!
      const step3DurableLen = (requests[2]?.messages.length ?? 0) - 1
      expect(requests[3]?.messages.slice(0, step3DurableLen)).toEqual(
        requests[2]?.messages.slice(0, step3DurableLen)
      )
      const step4Meters = (requests[3]?.messages ?? []).filter(
        (message) =>
          message.role === 'user' &&
          message.parts.some(
            (part) => part.type === 'text' && part.text.startsWith('[Runtime meter:')
          )
      )
      expect(step4Meters).toHaveLength(1)

      // Scoped guidance injected at most once across all steps.
      const step4Scoped = (requests[3]?.messages ?? []).filter(
        (message) =>
          message.role === 'user' &&
          message.parts.some(
            (part) => part.type === 'text' && part.text.includes('Web package rule.')
          )
      )
      expect(step4Scoped).toHaveLength(1)

      // Neither scoped guidance nor transient runtime meters ever mutate SessionTree!
      const persistedSerialized = JSON.stringify(harness.getMessages())
      expect(persistedSerialized).not.toContain('Web package rule.')
      expect(persistedSerialized).not.toContain('--brand-color: #112233')
      expect(persistedSerialized).not.toContain('[Runtime meter:')

      // KV cache hits stayed active across steps.
      expect(result.usage.cachedInputTokens).toBeGreaterThan(0)
    } finally {
      await harness.dispose()
    }
  })

  it('user compacts mid-turn while steering is queued when autoCompaction triggers, then pending steering still reaches the next step', async () => {
    const cwd = await createTemporaryWorkspace('mico-ws-compact-steer-')
    await writeFile(join(cwd, 'file.txt'), 'line '.repeat(400), 'utf8')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'file.txt' }, 'r1')]),
        fauxResponse('Summary of read file.'),
        fauxResponse('Applied steering after compaction.')
      ]
    })
    const harness = await createWorkspaceHarness({
      provider,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      autoCompaction: { enabled: true, budgetTokens: 300, midTurn: true, keepRecentTokens: 0 }
    })

    try {
      harness.subscribe((event) => {
        if (event.type === 'tool_execution_end') {
          harness.steer('PRIORITY_STEER_NOTE')
        }
      })
      const result = await harness.prompt('Read file.txt and summarize.')
      expect(result.text).toBe('Applied steering after compaction.')
      const lastRequest = provider.getState().requests.at(-1)
      expect(JSON.stringify(lastRequest?.messages ?? [])).toContain('PRIORITY_STEER_NOTE')
    } finally {
      await harness.dispose()
    }
  })
})
