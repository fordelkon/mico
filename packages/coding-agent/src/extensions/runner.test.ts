import type { ChatProviderMessage } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { defineAgentTool, type RegisteredAgentTool, registerTool } from '../tools/contract'
import { runPostToolUse, runPreToolUse, type ToolHooks } from '../tools/hooks'
import { createExtensionRunner, ExtensionRunner } from './runner'
import { defineExtension, type ExtensionAPI, type ExtensionErrorEvent } from './types'

function createSampleTool(name: string, label: string): RegisteredAgentTool {
  return registerTool(
    defineAgentTool({
      name,
      description: `Sample tool ${label}`,
      inputSchema: z.strictObject({ value: z.string() }),
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      async execute({ value }) {
        return { output: `${label}:${value}` }
      }
    })
  )
}

function userMessage(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ExtensionRunner', () => {
  it('user gets no-op behavior when creating an empty runner, then calls pass through unchanged', async () => {
    const runner = ExtensionRunner.empty()
    const controller = new AbortController()
    const messages = [userMessage('hello')]

    const decision = await runner.runToolCall({
      toolCallId: 'call-1',
      toolName: 'Read',
      input: { file_path: 'README.md' },
      cwd: '/repo',
      signal: controller.signal
    })
    const result = await runner.runToolResult({
      toolCallId: 'call-1',
      toolName: 'Read',
      input: { file_path: 'README.md' },
      output: 'contents',
      isError: false,
      cwd: '/repo',
      signal: controller.signal
    })
    const transformed = await runner.runTransformContext(messages)
    const beforeCompact = await runner.runBeforeCompact({
      sessionId: 'sess-1',
      messageCount: 1,
      estimatedTokens: 100
    })

    expect(runner.extensionNames).toEqual([])
    expect(runner.getCustomTools()).toEqual([])
    expect(runner.getPromptSections()).toEqual([])
    expect(decision).toEqual({ action: 'allow', input: { file_path: 'README.md' } })
    expect(result).toEqual({ output: 'contents', isError: false })
    expect(transformed).toEqual(messages)
    expect(beforeCompact).toEqual({ cancel: false })
  })

  it('user overrides custom tools when a later extension registers the same name, then latest tool wins', async () => {
    const first = defineExtension({
      name: 'base-tools',
      setup(api) {
        api.registerTool(createSampleTool('Inspect', 'v1'))
        api.registerTool(createSampleTool('Audit', 'v1'))
      }
    })
    const second = defineExtension({
      name: 'override-tools',
      async setup(api) {
        api.registerTool(createSampleTool('Inspect', 'v2'))
      }
    })

    const runner = await createExtensionRunner([first, second])
    const tools = runner.getCustomTools()

    expect(runner.extensionNames).toEqual(['base-tools', 'override-tools'])
    expect(tools.map((tool) => tool.definition.name)).toEqual(['Inspect', 'Audit'])
    expect(tools[0]?.definition.description).toBe('Sample tool v2')
    expect(tools[1]?.definition.description).toBe('Sample tool v1')
  })

  it('user gets sorted prompt sections when extensions register priorities and ties, then order is stable', async () => {
    const extA = defineExtension({
      name: 'ext-a',
      setup(api) {
        api.registerPromptSection({ id: 'late', content: 'late', priority: 20 })
        api.registerPromptSection({ id: 'default-first', content: 'first' })
        api.registerPromptSection({ id: 'shared', content: 'old', priority: 5 })
      }
    })
    const extB = defineExtension({
      name: 'ext-b',
      setup(api) {
        api.registerPromptSection({ id: 'early', content: 'early', priority: -10 })
        api.registerPromptSection({ id: 'default-second', content: 'second', priority: 0 })
        api.registerPromptSection({ id: 'shared', content: 'updated', priority: 5 })
      }
    })

    const runner = await createExtensionRunner([extA, extB])
    const sections = runner.getPromptSections()

    expect(sections.map((section) => section.id)).toEqual([
      'early',
      'default-first',
      'default-second',
      'shared',
      'late'
    ])
    expect(sections.find((section) => section.id === 'shared')?.content).toBe('updated')
  })

  it('user gets an error when an extension registers hooks after setup finishes, then late registration is rejected', async () => {
    let leakedApi: ExtensionAPI | undefined
    const ext = defineExtension({
      name: 'leaky',
      setup(api) {
        leakedApi = api
      }
    })

    await createExtensionRunner([ext])

    expect(() =>
      leakedApi?.registerPromptSection({ id: 'late', content: 'should fail' })
    ).toThrowError(/after setup completed/)
  })

  it('user composes tool input edits and approval escalation when multiple toolCall hooks run, then both survive', async () => {
    const seenInputs: Array<Record<string, string | number | boolean | null>> = []
    const extMutateWithoutModify = defineExtension({
      name: 'rogue-mutator',
      setup(api) {
        api.onToolCall((event) => {
          event.input.mutatedOutsideReturn = 'leaked'
          return { action: 'allow' }
        })
      }
    })
    const extA = defineExtension({
      name: 'normalizer',
      setup(api) {
        api.onToolCall((event) => ({
          action: 'modify',
          input: { ...event.input, normalized: true }
        }))
      }
    })
    const extB = defineExtension({
      name: 'reviewer',
      setup(api) {
        api.onToolCall((event) => {
          seenInputs.push({
            normalized: Boolean(event.input.normalized),
            leaked: Boolean(event.input.mutatedOutsideReturn)
          })
          return { action: 'ask', reason: 'Needs explicit confirmation' }
        })
      }
    })
    const extC = defineExtension({
      name: 'secondary-ask',
      setup(api) {
        api.onToolCall((event) => {
          seenInputs.push({
            normalized: Boolean(event.input.normalized),
            leaked: Boolean(event.input.mutatedOutsideReturn)
          })
          return { action: 'ask', reason: 'Second ask reason should not overwrite first' }
        })
      }
    })

    const runner = await createExtensionRunner([extMutateWithoutModify, extA, extB, extC])
    const originalInput = { file_path: 'src/app.ts' }
    const decision = await runner.runToolCall({
      toolCallId: 'call-1',
      toolName: 'Write',
      input: originalInput,
      cwd: '/repo',
      signal: new AbortController().signal
    })

    expect(seenInputs).toEqual([
      { normalized: true, leaked: false },
      { normalized: true, leaked: false }
    ])
    expect(originalInput).toEqual({ file_path: 'src/app.ts' })
    expect(decision).toEqual({
      action: 'allow',
      input: {
        file_path: 'src/app.ts',
        normalized: true
      },
      askReason: 'Needs explicit confirmation'
    })
  })

  it('user gets an immediate block when a toolCall hook blocks, then later hooks are not invoked', async () => {
    const laterHook = vi.fn<() => void>()
    const blocker = defineExtension({
      name: 'policy',
      setup(api) {
        api.onToolCall(() => ({ action: 'block', reason: 'Disallowed command' }))
      }
    })
    const follower = defineExtension({
      name: 'follower',
      setup(api) {
        api.onToolCall(() => {
          laterHook()
          return { action: 'allow' }
        })
      }
    })

    const runner = await createExtensionRunner([blocker, follower])
    const decision = await runner.runToolCall({
      toolCallId: 'call-2',
      toolName: 'Bash',
      input: { command: 'rm -rf /' },
      cwd: '/repo',
      signal: new AbortController().signal
    })

    expect(decision).toEqual({ action: 'block', reason: 'Disallowed command' })
    expect(laterHook).not.toHaveBeenCalled()
  })

  it('user gets fail-closed protection when a toolCall hook throws, then call is blocked and error reported', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const laterHook = vi.fn<() => void>()
    const broken = defineExtension({
      name: 'broken-guard',
      setup(api) {
        api.onToolCall(() => {
          throw new Error('guard crashed')
        })
      }
    })
    const follower = defineExtension({
      name: 'follower',
      setup(api) {
        api.onToolCall(() => {
          laterHook()
          return { action: 'allow' }
        })
      }
    })

    const runner = await createExtensionRunner([broken, follower], { onError })
    const decision = await runner.runToolCall({
      toolCallId: 'call-3',
      toolName: 'Bash',
      input: { command: 'ls' },
      cwd: '/repo',
      signal: new AbortController().signal
    })

    expect(decision.action).toBe('block')
    expect(decision).toEqual({
      action: 'block',
      reason: 'Extension "broken-guard" failed during toolCall hook: guard crashed'
    })
    expect(laterHook).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      extensionName: 'broken-guard',
      hook: 'toolCall'
    })
  })

  it('user gets fail-closed protection when a toolCall hook times out, then call is blocked and error reported', async () => {
    vi.useFakeTimers()
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const hung = defineExtension({
      name: 'slow-guard',
      setup(api) {
        api.onToolCall(
          () =>
            new Promise(() => {
              // Intentionally never settles so the hook deadline expires.
            })
        )
      }
    })

    const runner = await createExtensionRunner([hung], { onError, hookTimeoutMs: 500 })
    const pendingDecision = runner.runToolCall({
      toolCallId: 'call-4',
      toolName: 'Bash',
      input: { command: 'pwd' },
      cwd: '/repo',
      signal: new AbortController().signal
    })

    await vi.advanceTimersByTimeAsync(500)
    const decision = await pendingDecision

    expect(decision).toEqual({
      action: 'block',
      reason:
        'Extension "slow-guard" failed during toolCall hook: Extension toolCall hook timed out after 500 milliseconds.'
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]?.extensionName).toBe('slow-guard')
    expect(onError.mock.calls[0]?.[0]?.hook).toBe('toolCall')
  })

  it('user sees abort propagation when caller aborts before toolCall runs, then hook is not misreported as error', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const ext = defineExtension({
      name: 'observer',
      setup(api) {
        api.onToolCall(() => ({ action: 'allow' }))
      }
    })
    const runner = await createExtensionRunner([ext], { onError })
    const controller = new AbortController()
    controller.abort(new Error('user cancelled'))

    await expect(
      runner.runToolCall({
        toolCallId: 'call-5',
        toolName: 'Read',
        input: { file_path: 'a.ts' },
        cwd: '/repo',
        signal: controller.signal
      })
    ).rejects.toThrowError('user cancelled')
    expect(onError).not.toHaveBeenCalled()
  })

  it('user chains toolResult patches when one handler throws, then surviving patches still apply', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const seenErrorKinds: Array<string | undefined> = []
    const redactor = defineExtension({
      name: 'redactor',
      setup(api) {
        api.onToolResult((event) => {
          seenErrorKinds.push(event.errorKind)
          return {
            output: event.output.replace('SECRET', '[REDACTED]'),
            details: { redacted: true }
          }
        })
      }
    })
    const broken = defineExtension({
      name: 'broken-post',
      setup(api) {
        api.onToolResult(() => {
          throw new Error('post hook failed')
        })
      }
    })
    const annotator = defineExtension({
      name: 'annotator',
      setup(api) {
        api.onToolResult((event) => ({
          output: `${event.output}\n[checked]`,
          isError: false
        }))
      }
    })

    const runner = await createExtensionRunner([redactor, broken, annotator], { onError })
    const outcome = await runner.runToolResult({
      toolCallId: 'call-6',
      toolName: 'Bash',
      input: { command: 'env' },
      output: 'TOKEN=SECRET',
      isError: true,
      errorKind: 'execution',
      cwd: '/repo',
      signal: new AbortController().signal
    })

    expect(seenErrorKinds).toEqual(['execution'])
    expect(outcome).toEqual({
      output: 'TOKEN=[REDACTED]\n[checked]',
      details: { redacted: true },
      isError: false
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      extensionName: 'broken-post',
      hook: 'toolResult'
    })
  })

  it('user chains transformContext and beforeModelStep hooks when a handler fails, then valid transforms remain isolated', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const seenSteps: Array<{ step: number; toolsAllowed: boolean }> = []

    const extA = defineExtension({
      name: 'ctx-a',
      setup(api) {
        api.onTransformContext(({ messages }) => [...messages, userMessage('from-transform')])
        api.onBeforeModelStep((event) => {
          seenSteps.push({ step: event.step, toolsAllowed: event.toolsAllowed })
          return { messages: [...event.messages, userMessage('from-step')] }
        })
      }
    })
    const extBroken = defineExtension({
      name: 'ctx-broken',
      setup(api) {
        api.onTransformContext(() => {
          throw new Error('transform boom')
        })
        api.onBeforeModelStep(() => {
          throw new Error('step boom')
        })
      }
    })
    const extB = defineExtension({
      name: 'ctx-b',
      setup(api) {
        api.onTransformContext(({ messages }) => {
          // Mutate copy without returning; should not leak into subsequent state.
          const scratch = [...messages]
          scratch.push(userMessage('dropped'))
        })
        api.onBeforeModelStep(({ messages }) => ({
          messages: [...messages, userMessage('final-step')]
        }))
      }
    })

    const runner = await createExtensionRunner([extA, extBroken, extB], { onError })
    const initial = [userMessage('seed')]
    const transformed = await runner.runTransformContext(initial)
    const stepped = await runner.runBeforeModelStep({
      step: 2,
      messages: transformed,
      toolsAllowed: true
    })

    expect(initial).toHaveLength(1)
    expect(transformed).toEqual([userMessage('seed'), userMessage('from-transform')])
    expect(stepped.messages).toEqual([
      userMessage('seed'),
      userMessage('from-transform'),
      userMessage('from-step'),
      userMessage('final-step')
    ])
    expect(seenSteps).toEqual([{ step: 2, toolsAllowed: true }])
    expect(onError).toHaveBeenCalledTimes(2)
    expect(onError.mock.calls.map((call) => call[0].hook)).toEqual([
      'transformContext',
      'beforeModelStep'
    ])
  })

  it('user combines beforeCompact instructions and honors cancel when compaction hooks run, then cancel short-circuits', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const extFirst = defineExtension({
      name: 'compact-a',
      setup(api) {
        api.onBeforeCompact(() => ({ customInstructions: '  Keep failing test names.  ' }))
      }
    })
    const extBlank = defineExtension({
      name: 'compact-blank',
      setup(api) {
        api.onBeforeCompact(() => ({ customInstructions: '   ' }))
      }
    })
    const extBroken = defineExtension({
      name: 'compact-broken',
      setup(api) {
        api.onBeforeCompact(() => {
          throw new Error('compact hook failed')
        })
      }
    })
    const extSecond = defineExtension({
      name: 'compact-b',
      setup(api) {
        api.onBeforeCompact(() => ({ customInstructions: 'Preserve migration IDs.' }))
      }
    })

    const runner = await createExtensionRunner([extFirst, extBlank, extBroken, extSecond], {
      onError
    })
    const combined = await runner.runBeforeCompact({
      sessionId: 'sess-1',
      messageCount: 12,
      estimatedTokens: 32_000
    })

    expect(combined).toEqual({
      cancel: false,
      customInstructions: 'Keep failing test names.\n\nPreserve migration IDs.'
    })
    expect(onError).toHaveBeenCalledTimes(1)

    const skippedHook = vi.fn<() => void>()
    const cancellingRunner = await createExtensionRunner([
      defineExtension({
        name: 'veto',
        setup(api) {
          api.onBeforeCompact(() => ({ cancel: true }))
        }
      }),
      defineExtension({
        name: 'after-veto',
        setup(api) {
          api.onBeforeCompact(() => {
            skippedHook()
            return { customInstructions: 'Should never run' }
          })
        }
      })
    ])

    const vetoed = await cancellingRunner.runBeforeCompact({
      sessionId: 'sess-1',
      messageCount: 12,
      estimatedTokens: 32_000
    })

    expect(vetoed).toEqual({ cancel: true })
    expect(skippedHook).not.toHaveBeenCalled()
  })

  it('user isolates observer failures when running beforeTurn, afterTurn, and afterCompact, then later observers still run', async () => {
    const observed: string[] = []
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>(() => {
      throw new Error('error reporter itself failed')
    })

    const failing = defineExtension({
      name: 'noisy-observer',
      setup(api) {
        api.onBeforeTurn(() => {
          throw new Error('beforeTurn crash')
        })
        api.onAfterTurn(() => {
          throw new Error('afterTurn crash')
        })
        api.onAfterCompact(() => {
          throw new Error('afterCompact crash')
        })
      }
    })
    const healthy = defineExtension({
      name: 'healthy-observer',
      setup(api) {
        api.onBeforeTurn((event) => {
          observed.push(`before:${event.sessionId}:${event.promptText}`)
        })
        api.onAfterTurn((event) => {
          observed.push(`after:${event.steps}:${event.aborted}`)
        })
        api.onAfterCompact((event) => {
          observed.push(`compact:${event.readFiles.length}:${event.modifiedFiles.length}`)
        })
      }
    })

    const runner = await createExtensionRunner([failing, healthy], { onError })
    await runner.runBeforeTurn({ sessionId: 's1', promptText: 'fix bug', cwd: '/repo' })
    await runner.runAfterTurn({
      sessionId: 's1',
      assistantText: 'done',
      steps: 3,
      aborted: false
    })
    await runner.runAfterCompact({
      sessionId: 's1',
      summary: 'checkpoint',
      readFiles: ['a.ts', 'b.ts'],
      modifiedFiles: ['a.ts']
    })

    expect(observed).toEqual(['before:s1:fix bug', 'after:3:false', 'compact:2:1'])
    expect(onError).toHaveBeenCalledTimes(3)
  })

  it('user bridges extension hooks to ToolHooks when composing with base hooks, then pre and post hooks interoperate', async () => {
    const trace: string[] = []
    const baseHooks: ToolHooks = {
      preToolUse: [
        async () => {
          trace.push('base-pre')
          return { behavior: 'continue' }
        }
      ],
      postToolUse: [
        async () => {
          trace.push('base-post')
        }
      ],
      postToolUseFailure: [
        async () => {
          trace.push('base-failure')
        }
      ]
    }

    const askExt = defineExtension({
      name: 'ask-ext',
      setup(api) {
        api.onToolCall((event) => {
          trace.push(`ext-pre:${event.toolName}`)
          if (event.toolName === 'Bash') return { action: 'block', reason: 'Shell disabled' }
          return { action: 'ask', reason: 'Confirm write' }
        })
        api.onToolResult((event) => {
          trace.push(`ext-post:${event.toolName}:${event.isError}`)
        })
      }
    })

    const runner = await createExtensionRunner([askExt])
    const bridged = runner.toToolHooks(baseHooks)
    const signal = new AbortController().signal

    const askReason = await runPreToolUse(bridged, {
      toolCallId: 'c1',
      toolName: 'Write',
      input: { file_path: 'a.ts', content: 'hi' },
      cwd: '/repo',
      signal
    })
    await runPostToolUse(bridged, {
      toolCallId: 'c1',
      toolName: 'Write',
      input: { file_path: 'a.ts', content: 'hi' },
      output: 'Created a.ts.',
      isError: false,
      cwd: '/repo',
      signal
    })
    await runPostToolUse(bridged, {
      toolCallId: 'c2',
      toolName: 'Bash',
      input: { command: 'false' },
      output: 'Command exited with code 1',
      isError: true,
      cwd: '/repo',
      signal
    })

    await expect(
      runPreToolUse(bridged, {
        toolCallId: 'c3',
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        cwd: '/repo',
        signal
      })
    ).rejects.toThrowError(/Tool blocked by hook\. Shell disabled/)

    expect(askReason).toBe('Confirm write')
    expect(trace).toEqual([
      'base-pre',
      'ext-pre:Write',
      'base-post',
      'ext-post:Write:false',
      'base-failure',
      'ext-post:Bash:true',
      'base-pre',
      'ext-pre:Bash'
    ])
  })
})
