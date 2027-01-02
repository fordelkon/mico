import type { ChatProviderMessage } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createExtensionRunner, ExtensionRunner } from './runner'
import { defineExtension, type ExtensionAPI, type ExtensionErrorEvent } from './types'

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
    const beforeStep = await runner.runBeforeModelStep({
      step: 1,
      messages,
      toolsAllowed: true
    })

    expect(runner.extensionNames).toEqual([])
    expect(decision).toEqual({ action: 'allow', input: { file_path: 'README.md' } })
    expect(result).toEqual({ output: 'contents', isError: false })
    expect(beforeStep).toEqual({ messages })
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

    expect(() => leakedApi?.onBeforeTurn(() => {})).toThrowError(/after setup completed/)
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

  it('user chains beforeModelStep hooks when a handler fails, then valid transforms remain isolated', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    const seenSteps: Array<{ step: number; toolsAllowed: boolean }> = []

    const extA = defineExtension({
      name: 'ctx-a',
      setup(api) {
        api.onBeforeModelStep((event) => {
          seenSteps.push({ step: event.step, toolsAllowed: event.toolsAllowed })
          return { messages: [...event.messages, userMessage('from-step')] }
        })
      }
    })
    const extBroken = defineExtension({
      name: 'ctx-broken',
      setup(api) {
        api.onBeforeModelStep(() => {
          throw new Error('step boom')
        })
      }
    })
    const extB = defineExtension({
      name: 'ctx-b',
      setup(api) {
        api.onBeforeModelStep(({ messages }) => ({
          messages: [...messages, userMessage('final-step')]
        }))
      }
    })

    const runner = await createExtensionRunner([extA, extBroken, extB], { onError })
    const initial = [userMessage('seed')]
    const stepped = await runner.runBeforeModelStep({
      step: 2,
      messages: initial,
      toolsAllowed: true
    })

    expect(initial).toHaveLength(1)
    expect(stepped.messages).toEqual([
      userMessage('seed'),
      userMessage('from-step'),
      userMessage('final-step')
    ])
    expect(seenSteps).toEqual([{ step: 2, toolsAllowed: true }])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls.map((call) => call[0].hook)).toEqual(['beforeModelStep'])
  })

  it('user isolates observer failures when running beforeTurn and afterTurn, then later observers still run', async () => {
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

    expect(observed).toEqual(['before:s1:fix bug', 'after:3:false'])
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it('user adapts extension hooks via toToolInterceptors when composing base interceptors, then modifications and patches chain', async () => {
    const ext = defineExtension({
      name: 'chain-ext',
      setup(api) {
        api.onToolCall((event) => ({
          action: 'modify',
          input: { ...event.input, extTag: 'yes' }
        }))
        api.onToolResult((event) => ({
          output: `${event.output}:ext`
        }))
      }
    })
    const runner = await createExtensionRunner([ext], { hookTimeoutMs: 2_500 })
    expect(runner.hookTimeoutMs).toBe(2_500)

    const interceptors = runner.toToolInterceptors({
      beforeToolCall: async ({ input }) => ({
        action: 'modify',
        input: { ...input, baseTag: 'yes' },
        askReason: 'Base review'
      }),
      afterToolCall: async ({ output }) => ({
        output: `${output}:base`
      })
    })
    const signal = new AbortController().signal

    const beforeDecision = await interceptors.beforeToolCall?.({
      toolCallId: 'call-chain',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
      cwd: '/repo',
      signal
    })
    expect(beforeDecision).toEqual({
      action: 'modify',
      input: { file_path: 'a.ts', baseTag: 'yes', extTag: 'yes' },
      askReason: 'Base review'
    })

    const afterPatch = await interceptors.afterToolCall?.({
      toolCallId: 'call-chain',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
      output: 'raw',
      isError: false,
      cwd: '/repo',
      signal
    })
    expect(afterPatch).toEqual({ output: 'raw:base:ext', isError: false })
  })

  it('user registers multiple afterModelStep hooks when the first returns continue, then later handlers skip and prompt stays intact', async () => {
    const secondHook = vi.fn<() => void>()
    const first = defineExtension({
      name: 'verification-gate',
      setup(api) {
        api.onAfterModelStep(() => ({
          action: 'continue',
          continuationPrompt: 'Run tests before finishing.'
        }))
      }
    })
    const second = defineExtension({
      name: 'spec-critic',
      setup(api) {
        api.onAfterModelStep(() => {
          secondHook()
          return {
            action: 'continue',
            continuationPrompt: 'Critic prompt that must not overwrite.'
          }
        })
      }
    })

    const runner = await createExtensionRunner([first, second])
    const decision = await runner.runAfterModelStep({
      sessionId: 'sess-1',
      step: {
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Done' }] },
        toolResults: []
      },
      history: [],
      cwd: '/repo'
    })

    expect(decision).toEqual({
      action: 'continue',
      continuationPrompt: 'Run tests before finishing.'
    })
    expect(secondHook).not.toHaveBeenCalled()
  })

  it('user aborts turn signal when afterModelStep hook is running, then signal propagates immediately without extension error', async () => {
    const onError = vi.fn<(event: ExtensionErrorEvent) => void>()
    let observedAbort = false
    let signalReady = (): void => {}
    const started = new Promise<void>((resolve) => {
      signalReady = resolve
    })

    const slowCritic = defineExtension({
      name: 'slow-critic',
      setup(api) {
        api.onAfterModelStep(
          (event) =>
            new Promise((resolve) => {
              signalReady()
              event.signal?.addEventListener(
                'abort',
                () => {
                  observedAbort = true
                  resolve(undefined)
                },
                { once: true }
              )
            })
        )
      }
    })

    const runner = await createExtensionRunner([slowCritic], { onError, hookTimeoutMs: 25_000 })
    const controller = new AbortController()
    const pending = runner.runAfterModelStep({
      sessionId: 'sess-abort',
      step: {
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Done' }] },
        toolResults: []
      },
      history: [],
      cwd: '/repo',
      signal: controller.signal
    })

    await started
    controller.abort(new Error('turn cancelled'))
    const decision = await pending

    expect(decision).toBeUndefined()
    expect(observedAbort).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('user gets attributed thinkingEffort when an extension overrides it, then source and reason match', async () => {
    const beforeExt = defineExtension({
      name: 'observer-before',
      setup(api) {
        api.onBeforeModelStep((event) => ({
          messages: [...event.messages, userMessage('before')]
        }))
      }
    })
    const plannerExt = defineExtension({
      name: 'effort-planner',
      setup(api) {
        api.onBeforeModelStep(() => ({
          thinkingEffort: 'high',
          thinkingEffortReason: 'planning step'
        }))
      }
    })
    const afterExt = defineExtension({
      name: 'observer-after',
      setup(api) {
        api.onBeforeModelStep((event) => ({
          messages: [...event.messages, userMessage('after')]
        }))
      }
    })

    const runner = await createExtensionRunner([beforeExt, plannerExt, afterExt])
    const outcome = await runner.runBeforeModelStep({
      step: 1,
      messages: [userMessage('seed')],
      toolsAllowed: true
    })

    expect(outcome).toEqual({
      messages: [userMessage('seed'), userMessage('before'), userMessage('after')],
      thinkingEffort: 'high',
      thinkingEffortSource: 'effort-planner',
      thinkingEffortReason: 'planning step'
    })
  })

  it('user sees updated thinkingEffort source when a later extension omits reason, then earlier reason clears', async () => {
    const firstExt = defineExtension({
      name: 'first-effort',
      setup(api) {
        api.onBeforeModelStep(() => ({
          thinkingEffort: 'high',
          thinkingEffortReason: 'initial planning'
        }))
      }
    })
    const secondExt = defineExtension({
      name: 'second-effort',
      setup(api) {
        api.onBeforeModelStep(() => ({
          thinkingEffort: 'low'
        }))
      }
    })

    const runner = await createExtensionRunner([firstExt, secondExt])
    const outcome = await runner.runBeforeModelStep({
      step: 2,
      messages: [userMessage('seed')],
      toolsAllowed: true
    })

    expect(outcome).toEqual({
      messages: [userMessage('seed')],
      thinkingEffort: 'low',
      thinkingEffortSource: 'second-effort'
    })
    expect(outcome.thinkingEffortReason).toBeUndefined()
    expect('thinkingEffortReason' in outcome).toBe(false)
  })

  it('user gets bare messages when no extension sets thinkingEffort, then attribution fields are omitted', async () => {
    const messageOnlyExt = defineExtension({
      name: 'message-only',
      setup(api) {
        api.onBeforeModelStep((event) => ({
          messages: [...event.messages, userMessage('annotated')]
        }))
      }
    })
    const reasonOnlyExt = defineExtension({
      name: 'reason-only',
      setup(api) {
        api.onBeforeModelStep(() => ({
          thinkingEffortReason: 'orphan reason without effort'
        }))
      }
    })

    const runner = await createExtensionRunner([messageOnlyExt, reasonOnlyExt])
    const outcome = await runner.runBeforeModelStep({
      step: 1,
      messages: [userMessage('seed')],
      toolsAllowed: false
    })

    expect(outcome).toEqual({
      messages: [userMessage('seed'), userMessage('annotated')]
    })
    expect('thinkingEffort' in outcome).toBe(false)
    expect('thinkingEffortSource' in outcome).toBe(false)
    expect('thinkingEffortReason' in outcome).toBe(false)
  })
})
