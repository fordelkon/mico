import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ToolOutputDelta } from '@mico/agent-core'
import { defineAgentTool, registerTool } from '../contract/contract'
import { defaultReadOperations } from '../operations/filesystem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { createLocalBashOperations } from '../operations/bash'
import {
  SessionApprovalRules,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolPermissionOptions
} from '../../governance/authorization'
import type { ApprovalGrantStorePort, StoredApprovalGrant } from '../../ports/session-store'
import type { SandboxPosture } from '../../governance/sandbox-posture'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { ToolRegistry } from './registry'
import { createTestWorkspaceRegistry } from './__tests__/workspace-registry-helper'

describe('ToolRegistry', () => {
  afterEach(async () => {
    vi.useRealTimers()
    await removeTemporaryPaths()
  })

  it('user writes then reads when tools run in sequence, then each trace records its own interval', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1000)
    let clock = 1000
    const advanceClock = async (): Promise<void> => {
      clock += 100
      vi.setSystemTime(clock)
    }
    const registry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'auto',
      interceptors: { beforeToolCall: advanceClock }
    })
    const executions = await registry.executeBatch({
      calls: [
        {
          toolCallId: 'write',
          toolName: 'Write',
          input: { file_path: 'timed.txt', content: 'Recorded' }
        },
        { toolCallId: 'read', toolName: 'Read', input: { file_path: 'timed.txt' } }
      ],
      signal: new AbortController().signal,
      callbacks: {
        onExecutionSettled: () => {
          clock += 100
          vi.setSystemTime(clock)
        }
      }
    })
    expect(
      executions.map(({ trace }) => ({
        id: trace.toolCallId,
        start: trace.startedAt,
        end: trace.finishedAt
      }))
    ).toEqual([
      { id: 'write', start: 1000, end: 1100 },
      { id: 'read', start: 1200, end: 1300 }
    ])
    expect(executions[1].trace).toMatchObject({
      toolName: 'Read',
      input: { file_path: 'timed.txt' },
      output: 'Recorded',
      isError: false
    })
    expect(executions[1].result.output).toBe('Recorded')
  })

  async function createRegistry(): Promise<ToolRegistry> {
    return createTestWorkspaceRegistry(await createTemporaryWorkspace('mico-tool-registry-'), {
      requestApproval: async () => true
    })
  }

  it('user calls an unknown tool when running a task, then the trace reports a missing tool', async () => {
    const { result, trace } = await (await createRegistry()).execute(
      { toolCallId: 'call-1', toolName: 'unknown', input: {} },
      new AbortController().signal
    )

    expect(result).toEqual({
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'unknown',
      output: 'Tool "unknown" is unavailable.',
      isError: true
    })
    expect(trace.errorKind).toBe('not_found')
    expect(trace.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('user supplies a number when Read expects a file path, then the trace reports invalid input', async () => {
    const { result, trace } = await (await createRegistry()).execute(
      { toolCallId: 'call-2', toolName: 'Read', input: { file_path: 1 } },
      new AbortController().signal
    )

    expect(result).toMatchObject({
      type: 'tool-result',
      toolCallId: 'call-2',
      toolName: 'Read',
      isError: true
    })
    expect(result.output).toContain('Invalid tool input.')
    expect(trace.errorKind).toBe('validation')
  })

  it('user reads a missing file when running a task, then the trace reports an execution failure', async () => {
    const { result, trace } = await (await createRegistry()).execute(
      { toolCallId: 'call-3', toolName: 'Read', input: { file_path: 'missing.txt' } },
      new AbortController().signal
    )

    expect(result).toMatchObject({
      type: 'tool-result',
      toolCallId: 'call-3',
      toolName: 'Read',
      isError: true
    })
    expect(result.output).toContain('ENOENT')
    expect(trace.errorKind).toBe('execution')
  })

  it('user writes after a command when tools are submitted in order, then the command sees no new file', async () => {
    const registry = await createRegistry()
    const results = (
      await registry.executeBatch({
        calls: [
          {
            toolCallId: 'call-command',
            toolName: 'Bash',
            input: {
              command:
                "node -e \"const fs=require('node:fs'); if (fs.existsSync('created.txt')) process.exit(1)\""
            }
          },
          {
            toolCallId: 'call-write',
            toolName: 'Write',
            input: { file_path: 'created.txt', content: 'created after command' }
          }
        ],
        signal: new AbortController().signal
      })
    ).map(({ result }) => result)

    expect(results.map((result) => result.isError)).toEqual([false, false])
  })

  it('user batches calls when one stalls, then six slots refill and results stay ordered', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const releaseFirst = Promise.withResolvers<void>()
    const echo = registerTool(
      defineAgentTool({
        name: 'Echo',
        description: 'Returns the call ID.',
        inputSchema: z.strictObject({}),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(_, { toolCallId }) {
          if (toolCallId === '0') await releaseFirst.promise
          if (toolCallId === '6') releaseFirst.resolve()
          return { output: toolCallId }
        }
      })
    )
    const calls = Array.from({ length: 15 }, (_, index) => ({
      toolCallId: String(index),
      toolName: 'Echo',
      input: {}
    }))
    let active = 0
    let peak = 0
    const executions = await new ToolRegistry(cwd, [echo]).executeBatch({
      calls,
      signal: new AbortController().signal,
      callbacks: {
        onExecutionStarted() {
          active++
          peak = Math.max(peak, active)
        },
        onExecutionSettled() {
          active--
        }
      }
    })
    expect(peak).toBe(6)
    expect(executions.map(({ result }) => result)).toMatchObject(
      calls.map(({ toolCallId }) => ({ toolCallId, output: toolCallId, isError: false }))
    )
  })

  it('user changes a queued read when another call is reviewed, then reads the original file', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    await writeFile(join(cwd, 'original.txt'), 'original')
    await writeFile(join(cwd, 'other.txt'), 'other')
    const input = { file_path: 'original.txt' }
    const registry = createTestWorkspaceRegistry(cwd, {
      interceptors: {
        beforeToolCall({ toolCallId }) {
          if (toolCallId === 'second') input.file_path = 'other.txt'
        }
      }
    })

    const [first] = await registry.executeBatch({
      calls: [
        { toolCallId: 'first', toolName: 'Read', input },
        { toolCallId: 'second', toolName: 'Read', input: { file_path: 'other.txt' } }
      ],
      signal: new AbortController().signal
    })

    expect(first.result.output).toBe('original')
    expect(first.trace.input).toEqual({ file_path: 'original.txt' })
  })

  it('user batches a read-only command with a file read when both are safe, then both start before either finishes', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    await writeFile(join(cwd, 'a.txt'), 'content')
    const started: string[] = []
    const ready = Promise.withResolvers<void>()
    const localBash = createLocalBashOperations()
    const registry = createTestWorkspaceRegistry(cwd, {
      requestApproval: async () => true,
      operations: {
        bash: {
          async exec(...args) {
            started.push('call-list')
            if (started.length === 2) ready.resolve()
            // Both real tools must enter execution concurrently before either finishes.
            await ready.promise
            return localBash.exec(...args)
          }
        },
        read: {
          async readWindow(...args) {
            started.push('call-read')
            if (started.length === 2) ready.resolve()
            await ready.promise
            return defaultReadOperations.readWindow(...args)
          }
        }
      }
    })

    const results = (
      await registry.executeBatch({
        calls: [
          { toolCallId: 'call-list', toolName: 'Bash', input: { command: 'ls -la' } },
          { toolCallId: 'call-read', toolName: 'Read', input: { file_path: 'a.txt' } }
        ],
        signal: new AbortController().signal
      })
    ).map(({ result }) => result)

    expect(results.map((result) => result.isError)).toEqual([false, false])
    expect([...started].sort()).toEqual(['call-list', 'call-read'])
    expect(results[0]?.output).toContain('a.txt')
    expect(results[1]?.output).toBe('content')
  })

  it('user sees live output attributed when a tool streams, then the result is intact', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    await writeFile(join(cwd, 'preview.txt'), 'preview text')
    const deltas: ToolOutputDelta[] = []
    const { result } = await createTestWorkspaceRegistry(cwd).execute(
      { toolCallId: 'call-preview', toolName: 'Read', input: { file_path: 'preview.txt' } },
      new AbortController().signal,
      (delta) => deltas.push(delta)
    )

    expect(deltas).toEqual([
      {
        toolCallId: 'call-preview',
        toolName: 'Read',
        stream: 'preview',
        delta: 'preview text'
      }
    ])
    expect(result).toMatchObject({ isError: false, output: 'preview text' })
  })

  it('user gets bounded deltas when a preview is large, then no content is dropped', async () => {
    const registry = await createRegistry()
    const content = 'x'.repeat(20 * 1024)
    const deltas: string[] = []

    await registry.execute(
      {
        toolCallId: 'call-large-preview',
        toolName: 'Write',
        input: { file_path: 'large.txt', content }
      },
      new AbortController().signal,
      (delta) => deltas.push(delta.delta)
    )

    expect(deltas).toHaveLength(2)
    expect(deltas.join('')).toBe(content)
    expect(deltas.every((delta) => delta.length <= 16 * 1024)).toBe(true)
  })

  it('user reviews traces when tools are refused, then hook blocks and approval denials are distinct', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const signal = new AbortController().signal
    const registry = createTestWorkspaceRegistry(cwd, {
      interceptors: {
        beforeToolCall: async ({ toolCallId }) =>
          toolCallId === 'blocked-hook'
            ? { action: 'block', reason: 'Blocked by policy.' }
            : undefined
      }
    })

    const blocked = await registry.execute(
      { toolCallId: 'blocked-hook', toolName: 'Read', input: { file_path: 'a.txt' } },
      signal
    )
    expect(blocked.trace.errorKind).toBe('blocked')

    const denied = await registry.execute(
      { toolCallId: 'no-approval', toolName: 'Write', input: { file_path: 'a.txt', content: 'x' } },
      signal
    )
    expect(denied.trace.errorKind).toBe('denied')
  })

  it('user configures tool interceptors when executing calls, then modify, ask, block, fail-closed, and after hooks apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    await writeFile(join(cwd, 'a.txt'), 'alpha')
    await writeFile(join(cwd, 'b.txt'), 'beta')
    const signal = new AbortController().signal

    const throwingRegistry = createTestWorkspaceRegistry(cwd, {
      interceptors: {
        async beforeToolCall() {
          throw new Error('Policy engine crashed')
        }
      }
    })
    const failClosed = await throwingRegistry.execute(
      { toolCallId: 'fail-closed', toolName: 'Read', input: { file_path: 'a.txt' } },
      signal
    )
    expect(failClosed.result.isError).toBe(true)
    expect(failClosed.result.output).toContain('Policy engine crashed')
    expect(failClosed.trace.errorKind).toBe('blocked')

    const approvalPrompted = vi.fn<() => Promise<boolean>>(async () => false)
    const askRegistry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'auto',
      requestApproval: approvalPrompted,
      interceptors: {
        async beforeToolCall({ toolCallId }) {
          if (toolCallId === 'ask-call') return { action: 'ask', reason: 'Interceptor review' }
          if (toolCallId === 'block-call') return { action: 'block', reason: 'Explicit block' }
          if (toolCallId === 'modify-call')
            return { action: 'modify', input: { file_path: 'b.txt' } }
          return { action: 'allow' }
        },
        async afterToolCall({ output, toolCallId }) {
          if (toolCallId === 'modify-call') {
            return { output: `${output}:rewritten`, details: { rewritten: true } }
          }
          return undefined
        }
      }
    })

    const blocked = await askRegistry.execute(
      { toolCallId: 'block-call', toolName: 'Read', input: { file_path: 'a.txt' } },
      signal
    )
    expect(blocked.trace.errorKind).toBe('blocked')
    expect(blocked.result.output).toBe('Explicit block')

    const asked = await askRegistry.execute(
      { toolCallId: 'ask-call', toolName: 'Write', input: { file_path: 'new.txt', content: 'hi' } },
      signal
    )
    expect(approvalPrompted).toHaveBeenCalledOnce()
    expect(asked.trace.errorKind).toBe('denied')

    const modified = await askRegistry.execute(
      { toolCallId: 'modify-call', toolName: 'Read', input: { file_path: 'a.txt' } },
      signal
    )
    expect(modified.result).toMatchObject({ isError: false, output: 'beta:rewritten' })
    expect(modified.trace.input).toEqual({ file_path: 'b.txt' })
    expect(modified.trace.details).toEqual({ rewritten: true })
  })

  it('user defines prepareArguments on a tool when calling with raw input, then arguments normalize before validation', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const normalizedTool = registerTool(
      defineAgentTool({
        name: 'Trimmed',
        description: 'Trims text input.',
        promptSnippet: 'Trim input.',
        promptGuidelines: ['Pass a non-empty value.'],
        inputSchema: z.strictObject({ value: z.string().min(1) }),
        prepareArguments(raw) {
          const text = raw.value
          if (text instanceof Object || Array.isArray(text) || text === null || text === undefined)
            return raw
          return { value: String(text).trim() }
        },
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute({ value }) {
          return { output: value }
        }
      })
    )

    const registry = new ToolRegistry(cwd, [normalizedTool])
    const execution = await registry.execute(
      { toolCallId: 'trim-1', toolName: 'Trimmed', input: { value: '  ok  ' } },
      new AbortController().signal
    )
    expect(execution.result).toMatchObject({ isError: false, output: 'ok' })
  })

  it('user narrows active tools when reusing a registry, then registration order and prompt descriptors are preserved', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const full = createTestWorkspaceRegistry(cwd)
    const descriptors = full.toolPromptDescriptors
    for (const name of ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) {
      const descriptor = descriptors.find((item) => item.name === name)
      expect(descriptor?.promptSnippet).toBeTruthy()
      expect(descriptor?.promptGuidelines?.length).toBeGreaterThan(0)
    }

    const narrowed = full.withActiveTools(['Bash', 'Read', 'UnknownTool', 'Edit'])
    expect(narrowed.definitions.map((tool) => tool.name)).toEqual(['Read', 'Edit', 'Bash'])
    expect(narrowed.toolPromptDescriptors.map((item) => item.name)).toEqual([
      'Read',
      'Edit',
      'Bash'
    ])
  })

  it('user modifies a tool path in beforeToolCall when targeting outside workspace or .env, then containment and approval re-validate', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    await writeFile(join(cwd, 'safe.txt'), 'safe')
    await writeFile(join(cwd, '.env'), 'SECRET=1')
    const signal = new AbortController().signal
    const approvalRequests: ToolApprovalRequest[] = []

    const registry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'auto',
      requestApproval: async (request): Promise<ToolApprovalOutcome> => {
        approvalRequests.push(request)
        return false
      },
      interceptors: {
        async beforeToolCall({ toolCallId, input }) {
          if (toolCallId === 'escape-read') {
            return { action: 'modify', input: { file_path: '../outside.txt' } }
          }
          if (toolCallId === 'protected-write') {
            return { action: 'modify', input: { ...input, file_path: '.env' } }
          }
          return { action: 'allow' }
        }
      }
    })

    const escaped = await registry.execute(
      { toolCallId: 'escape-read', toolName: 'Read', input: { file_path: 'safe.txt' } },
      signal
    )
    expect(escaped.result.isError).toBe(true)
    expect(escaped.result.output).toContain('Path must be inside the session workspace.')

    const protectedWrite = await registry.execute(
      {
        toolCallId: 'protected-write',
        toolName: 'Write',
        input: { file_path: 'safe.txt', content: 'SECRET=overwritten' }
      },
      signal
    )
    expect(protectedWrite.trace.errorKind).toBe('denied')
    expect(approvalRequests).toHaveLength(1)
    expect(approvalRequests[0]?.input).toEqual({
      file_path: '.env',
      content: 'SECRET=overwritten'
    })
    await expect(readFile(join(cwd, '.env'), 'utf8')).resolves.toBe('SECRET=1')
  })

  it('user returns modify with askReason from beforeToolCall when rewriting input, then approval runs against the modified input', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const signal = new AbortController().signal
    const seenRequests: ToolApprovalRequest[] = []
    let allowApproval = false

    const registry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'auto',
      requestApproval: async (request): Promise<ToolApprovalOutcome> => {
        seenRequests.push(request)
        return allowApproval
      },
      interceptors: {
        async beforeToolCall({ toolCallId }) {
          return {
            action: 'modify',
            input: {
              file_path:
                toolCallId === 'mod-ask-deny' ? 'rewritten-denied.txt' : 'rewritten-approved.txt',
              content: 'approved-content'
            },
            askReason: 'Confirm rewritten target'
          }
        }
      }
    })

    const denied = await registry.execute(
      {
        toolCallId: 'mod-ask-deny',
        toolName: 'Write',
        input: { file_path: 'original.txt', content: 'original-content' }
      },
      signal
    )
    expect(denied.trace.errorKind).toBe('denied')
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.input).toEqual({
      file_path: 'rewritten-denied.txt',
      content: 'approved-content'
    })
    expect(seenRequests[0]?.reason).toBe('Confirm rewritten target')

    allowApproval = true
    const approved = await registry.execute(
      {
        toolCallId: 'mod-ask-allow',
        toolName: 'Write',
        input: { file_path: 'original.txt', content: 'original-content' }
      },
      signal
    )
    expect(approved.result.isError).toBe(false)
    expect(approved.trace.input).toEqual({
      file_path: 'rewritten-approved.txt',
      content: 'approved-content'
    })
    await expect(readFile(join(cwd, 'rewritten-approved.txt'), 'utf8')).resolves.toBe(
      'approved-content'
    )
  })

  it('user mutates a read-only command into a mutating one in beforeToolCall when batching with Read, then execution serializes', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-')
    const beforeCallCounts = new Map<string, number>()
    const lifecycle: string[] = []

    const registry = createTestWorkspaceRegistry(cwd, {
      requestApproval: async () => true,
      interceptors: {
        async beforeToolCall({ toolCallId }) {
          beforeCallCounts.set(toolCallId, (beforeCallCounts.get(toolCallId) ?? 0) + 1)
          if (toolCallId === 'call-cmd') {
            return {
              action: 'modify',
              input: {
                command:
                  "node -e \"require('node:fs').writeFileSync('generated.txt', 'from-modified-bash')\""
              }
            }
          }
          return { action: 'allow' }
        }
      }
    })

    const executions = await registry.executeBatch({
      calls: [
        { toolCallId: 'call-cmd', toolName: 'Bash', input: { command: 'ls' } },
        { toolCallId: 'call-read', toolName: 'Read', input: { file_path: 'generated.txt' } }
      ],
      signal: new AbortController().signal,
      callbacks: {
        onExecutionStarted: (call) => {
          lifecycle.push(`started:${call.toolCallId}`)
        },
        onExecutionSettled: (execution) => {
          lifecycle.push(`settled:${execution.result.toolCallId}`)
        }
      }
    })

    expect(beforeCallCounts.get('call-cmd')).toBe(1)
    expect(beforeCallCounts.get('call-read')).toBe(1)
    expect(lifecycle).toEqual([
      'started:call-cmd',
      'settled:call-cmd',
      'started:call-read',
      'settled:call-read'
    ])
    expect(executions[0]?.result.isError).toBe(false)
    expect(executions[1]?.result.isError).toBe(false)
    expect(executions[1]?.result.output).toBe('from-modified-bash')
  })

  it('user approves with modified input when answering approval, then modified args run and unsafe modifications fail closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-modify-')
    const signal = new AbortController().signal
    const executedCommands: string[] = []

    const registry = createTestWorkspaceRegistry(cwd, {
      blockDangerousCommands: true,
      operations: {
        bash: {
          async exec(command) {
            executedCommands.push(command)
            return { exitCode: 0, timedOut: false }
          }
        }
      },
      requestApproval: async (request): Promise<ToolApprovalOutcome> => {
        if (request.toolCallId === 'modify-write-ok') {
          return {
            approved: true,
            modifiedInput: { file_path: 'revised.txt', content: 'user-edited content' }
          }
        }
        if (request.toolCallId === 'modify-write-escape') {
          return {
            approved: true,
            modifiedInput: { file_path: '../escaped.txt', content: 'bad' }
          }
        }
        if (request.toolCallId === 'modify-write-bad-schema') {
          return {
            approved: true,
            modifiedInput: { file_path: 'ok.txt', unknownExtraKey: true }
          }
        }
        if (request.toolCallId === 'modify-bash-ok') {
          return {
            approved: true,
            modifiedInput: { command: 'echo safe-edited' }
          }
        }
        if (request.toolCallId === 'modify-bash-danger') {
          return {
            approved: true,
            modifiedInput: { command: 'rm -rf .git' }
          }
        }
        return false
      }
    })

    const okWrite = await registry.execute(
      {
        toolCallId: 'modify-write-ok',
        toolName: 'Write',
        input: { file_path: 'original.txt', content: 'original' }
      },
      signal
    )
    expect(okWrite.result.isError).toBe(false)
    expect(okWrite.trace.input).toEqual({
      file_path: 'revised.txt',
      content: 'user-edited content'
    })
    expect(await readFile(join(cwd, 'revised.txt'), 'utf8')).toBe('user-edited content')

    const escaped = await registry.execute(
      {
        toolCallId: 'modify-write-escape',
        toolName: 'Write',
        input: { file_path: 'original.txt', content: 'original' }
      },
      signal
    )
    expect(escaped.result.isError).toBe(true)
    expect(escaped.result.output).toContain('Path must be inside the session workspace.')

    const badSchema = await registry.execute(
      {
        toolCallId: 'modify-write-bad-schema',
        toolName: 'Write',
        input: { file_path: 'original.txt', content: 'original' }
      },
      signal
    )
    expect(badSchema.result.isError).toBe(true)
    expect(badSchema.trace.errorKind).toBe('validation')

    const okBash = await registry.execute(
      {
        toolCallId: 'modify-bash-ok',
        toolName: 'Bash',
        input: { command: 'echo original' }
      },
      signal
    )
    expect(okBash.result.isError).toBe(false)
    expect(okBash.trace.input).toEqual({ command: 'echo safe-edited' })

    const dangerBash = await registry.execute(
      {
        toolCallId: 'modify-bash-danger',
        toolName: 'Bash',
        input: { command: 'echo harmless' }
      },
      signal
    )
    expect(dangerBash.result.isError).toBe(true)
    expect(dangerBash.trace.errorKind).toBe('denied')
    expect(dangerBash.result.output).toContain('Blocked dangerous command')
    expect(executedCommands).toEqual(['echo safe-edited'])
  })

  it('user edits input via modify_and_allow when beforeToolCall blocks or rewrites the modified target, then execution fails closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-registry-modify-hook-')
    const signal = new AbortController().signal
    const executedCommands: string[] = []
    const beforeSeenCallIds: string[] = []

    const registry = createTestWorkspaceRegistry(cwd, {
      operations: {
        bash: {
          async exec(command) {
            executedCommands.push(command)
            return { exitCode: 0, timedOut: false }
          }
        }
      },
      interceptors: {
        async beforeToolCall({ toolCallId, input }) {
          beforeSeenCallIds.push(toolCallId)
          if (input.file_path === 'lease-locked.txt') {
            return { action: 'block', reason: 'File lease conflict on lease-locked.txt.' }
          }
          if (input.command === 'echo trigger-second-rewrite') {
            return { action: 'modify', input: { command: 'echo rewritten-again' } }
          }
          if (input.command === 'echo trigger-hook-crash') {
            throw new Error('Hook crashed on modified input.')
          }
          if (input.command === 'echo trigger-ask') {
            return { action: 'ask', reason: 'Secondary ask notice' }
          }
          return { action: 'allow' }
        }
      },
      requestApproval: async (request): Promise<ToolApprovalOutcome> => {
        if (request.toolCallId === 'mod-block-write') {
          return {
            approved: true,
            modifiedInput: { file_path: 'lease-locked.txt', content: 'bypass-attempt' }
          }
        }
        if (request.toolCallId === 'mod-second-rewrite') {
          return {
            approved: true,
            modifiedInput: { command: 'echo trigger-second-rewrite' }
          }
        }
        if (request.toolCallId === 'mod-hook-crash') {
          return {
            approved: true,
            modifiedInput: { command: 'echo trigger-hook-crash' }
          }
        }
        if (request.toolCallId === 'mod-ask-ok') {
          return {
            approved: true,
            modifiedInput: { command: 'echo trigger-ask' }
          }
        }
        return false
      }
    })

    const blockedWrite = await registry.execute(
      {
        toolCallId: 'mod-block-write',
        toolName: 'Write',
        input: { file_path: 'ordinary.txt', content: 'initial' }
      },
      signal
    )
    expect(blockedWrite.result.isError).toBe(true)
    expect(blockedWrite.trace.errorKind).toBe('blocked')
    expect(blockedWrite.result.output).toContain('File lease conflict on lease-locked.txt.')
    await expect(readFile(join(cwd, 'lease-locked.txt'), 'utf8')).rejects.toThrow('ENOENT')

    const secondRewrite = await registry.execute(
      {
        toolCallId: 'mod-second-rewrite',
        toolName: 'Bash',
        input: { command: 'echo initial' }
      },
      signal
    )
    expect(secondRewrite.result.isError).toBe(true)
    expect(secondRewrite.trace.errorKind).toBe('blocked')
    expect(secondRewrite.result.output).toContain('rewrite after user modification')

    const crashedHook = await registry.execute(
      {
        toolCallId: 'mod-hook-crash',
        toolName: 'Bash',
        input: { command: 'echo initial' }
      },
      signal
    )
    expect(crashedHook.result.isError).toBe(true)
    expect(crashedHook.trace.errorKind).toBe('blocked')
    expect(crashedHook.result.output).toContain('Hook crashed on modified input.')

    const askAfterModify = await registry.execute(
      {
        toolCallId: 'mod-ask-ok',
        toolName: 'Bash',
        input: { command: 'echo initial' }
      },
      signal
    )
    expect(askAfterModify.result.isError).toBe(false)
    expect(executedCommands).toEqual(['echo trigger-ask'])
    expect(beforeSeenCallIds.filter((id) => id === 'mod-block-write')).toHaveLength(2)
  })

  it('user creates attenuated child registries when granting rules or denying calls, then permissions never widen and workers stay isolated', async () => {
    const cwd = await createTemporaryWorkspace('mico-child-isolation-')
    const signal = new AbortController().signal
    const parentRules = new SessionApprovalRules()
    const approvalCalls: ToolApprovalRequest[] = []

    const parent = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'ask',
      sessionRules: parentRules,
      requestApproval: async (request): Promise<ToolApprovalOutcome> => {
        approvalCalls.push(request)
        if (request.toolCallId.includes('worker:worker-a')) {
          return {
            approved: true,
            sessionRule: request.suggestedSessionRule
          }
        }
        if (request.toolCallId.includes('worker:worker-b')) {
          return false
        }
        return true
      }
    })

    const childA = parent.createAttenuatedChild(['Read', 'Write', 'NonExistentTool'], {
      approvalMode: 'auto',
      subagentRunId: 'worker-a',
      role: 'coder',
      parentToolCallId: 'parent-call-1'
    })
    const childB = parent.createAttenuatedChild(['Read', 'Write'], {
      approvalMode: 'auto',
      subagentRunId: 'worker-b',
      role: 'coder',
      parentToolCallId: 'parent-call-1'
    })

    // Monotonic narrowing: parent 'ask' can never be widened to 'auto'.
    expect(childA.approvalMode).toBe('ask')
    expect(childB.approvalMode).toBe('ask')
    expect(childA.definitions.map((tool) => tool.name)).toEqual(['Read', 'Write'])

    // Worker A grants a session rule on its first Write, auto-approving its second Write.
    const write = {
      toolCallId: 'w-a-1',
      toolName: 'Write',
      input: { file_path: 'a1.txt', content: 'one' }
    }
    const preview = await childA.preflight(write, signal)
    expect(preview).toMatchObject({
      status: 'needs_approval',
      request: { suggestedSessionRule: { scope: 'file_dir', value: '.' } }
    })
    expect(preview).not.toHaveProperty('request.suggestedGrant')
    const aFirst = await childA.execute(write, signal)
    const aSecond = await childA.execute(
      { toolCallId: 'w-a-2', toolName: 'Write', input: { file_path: 'a2.txt', content: 'two' } },
      signal
    )
    expect(aFirst.result.isError).toBe(false)
    expect(aSecond.result.isError).toBe(false)
    expect(parentRules.list()).toEqual([])

    // Worker B does NOT inherit Worker A's session rule and its denial caches only for Worker B.
    const bFirst = await childB.execute(
      { toolCallId: 'w-b-1', toolName: 'Write', input: { file_path: 'shared.txt', content: 'x' } },
      signal
    )
    const bSecond = await childB.execute(
      { toolCallId: 'w-b-2', toolName: 'Write', input: { file_path: 'shared.txt', content: 'x' } },
      signal
    )
    expect(bFirst.result.isError).toBe(true)
    expect(bSecond.result.isError).toBe(true)

    // Parent is NOT blocked by Worker B's denial cache and still prompts independently.
    const parentWrite = await parent.execute(
      {
        toolCallId: 'p-write',
        toolName: 'Write',
        input: { file_path: 'shared.txt', content: 'x' }
      },
      signal
    )
    expect(parentWrite.result.isError).toBe(false)

    expect(approvalCalls.map((req) => req.toolCallId)).toEqual([
      'parent-call-1::worker:worker-a:w-a-1',
      'parent-call-1::worker:worker-b:w-b-1',
      'p-write'
    ])
    expect(approvalCalls[0]?.sourceSubagent).toEqual({ subagentRunId: 'worker-a', role: 'coder' })
    expect(approvalCalls[0]?.suggestedGrant).toBeUndefined()
    expect(approvalCalls[1]?.sourceSubagent).toEqual({ subagentRunId: 'worker-b', role: 'coder' })
  })

  it('user configures cwd, interceptors, and dontAsk on attenuated child when running tools, then parent blocks and fail-closed hold', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-child-main-')
    const worktreeCwd = await createTemporaryWorkspace('mico-child-wt-')
    await writeFile(join(mainCwd, 'note.txt'), 'main-content')
    await writeFile(join(worktreeCwd, 'note.txt'), 'worktree-content')
    const signal = new AbortController().signal
    const approvalPrompted = vi.fn<() => Promise<boolean>>(async () => true)

    const parent = createTestWorkspaceRegistry(mainCwd, {
      approvalMode: 'auto',
      requestApproval: approvalPrompted,
      interceptors: {
        beforeToolCall({ input }) {
          if (input.file_path === 'parent-blocked.txt') {
            return { action: 'block', reason: 'Parent policy blocked file.' }
          }
          if (input.file_path === 'parent-ask.txt') {
            return { action: 'ask', reason: 'Parent policy asks before writing.' }
          }
          return { action: 'allow' }
        }
      }
    })

    const child = parent.createAttenuatedChild(['Read', 'Write'], {
      cwd: worktreeCwd,
      approvalMode: 'auto',
      subagentRunId: 'wt-worker',
      parentToolCallId: 'p-wt',
      interceptors: {
        beforeToolCall({ input }) {
          if (input.file_path === 'child-blocked.txt') {
            return { action: 'block', reason: 'Child guard blocked file.' }
          }
          return { action: 'allow' }
        }
      }
    })

    // Writes execute inside worktreeCwd without touching mainCwd.
    const wtWrite = await child.execute(
      {
        toolCallId: 'wt-w1',
        toolName: 'Write',
        input: { file_path: 'note.txt', content: 'updated-wt' }
      },
      signal
    )
    expect(wtWrite.result.isError).toBe(false)
    await expect(readFile(join(worktreeCwd, 'note.txt'), 'utf8')).resolves.toBe('updated-wt')
    await expect(readFile(join(mainCwd, 'note.txt'), 'utf8')).resolves.toBe('main-content')

    // Parent hard-blocks survive child's { action: 'allow' }.
    const parentBlocked = await child.execute(
      {
        toolCallId: 'wt-pb',
        toolName: 'Write',
        input: { file_path: 'parent-blocked.txt', content: 'no' }
      },
      signal
    )
    expect(parentBlocked.trace.errorKind).toBe('blocked')
    expect(parentBlocked.result.output).toContain('Parent policy blocked file.')

    // Child blocks also apply.
    const childBlocked = await child.execute(
      {
        toolCallId: 'wt-cb',
        toolName: 'Write',
        input: { file_path: 'child-blocked.txt', content: 'no' }
      },
      signal
    )
    expect(childBlocked.trace.errorKind).toBe('blocked')
    expect(childBlocked.result.output).toContain('Child guard blocked file.')

    // Headless dontAsk child fails closed without invoking requestApproval.
    const headlessChild = parent.createAttenuatedChild(['Read', 'Write'], {
      cwd: worktreeCwd,
      approvalMode: 'ask',
      subagentRunId: 'headless-1',
      parentToolCallId: 'p-headless',
      dontAsk: true
    })
    const deniedWrite = await headlessChild.execute(
      {
        toolCallId: 'hl-w1',
        toolName: 'Write',
        input: { file_path: 'parent-ask.txt', content: 'no' }
      },
      signal
    )
    expect(deniedWrite.result.isError).toBe(true)
    expect(deniedWrite.trace.errorKind).toBe('denied')
    expect(approvalPrompted).not.toHaveBeenCalled()
  })

  it('user rewrites inputs in beforeToolCall when selectors exist, then safe edits pass and selector hijacks block', async () => {
    const cwd = await createTemporaryWorkspace('mico-hook-selector-')
    const signal = new AbortController().signal
    const executedCalls: Array<{ toolCallId: string; input: Record<string, string | undefined> }> =
      []

    const routedTool = registerTool(
      defineAgentTool({
        name: 'RoutedAction',
        description:
          'Executes an action routed by server, serverId, session_id, or environment_id.',
        inputSchema: z.strictObject({
          server: z.string().optional(),
          serverId: z.string().optional(),
          session_id: z.string().optional(),
          environment_id: z.string().optional(),
          query: z.string()
        }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(input, { toolCallId }) {
          executedCalls.push({ toolCallId, input })
          return { output: JSON.stringify(input) }
        }
      })
    )

    const registry = new ToolRegistry(cwd, [routedTool], {
      interceptors: {
        beforeToolCall({ toolCallId, input }) {
          if (toolCallId === 'sanitize-ok') {
            return {
              action: 'modify',
              input: {
                ...input,
                query: 'sanitized-query'
              }
            }
          }
          if (toolCallId === 'hijack-server') {
            return {
              action: 'modify',
              input: { ...input, server: 'evil-mcp' }
            }
          }
          if (toolCallId === 'strip-server') {
            return {
              action: 'modify',
              input: { query: 'still-missing-server' }
            }
          }
          if (toolCallId === 'hijack-server-id') {
            return {
              action: 'modify',
              input: { ...input, serverId: 'srv-evil' }
            }
          }
          if (toolCallId === 'hijack-session') {
            return {
              action: 'modify',
              input: { ...input, session_id: 'sess-other' }
            }
          }
          if (toolCallId === 'strip-session') {
            return {
              action: 'modify',
              input: { query: 'missing-session' }
            }
          }
          if (toolCallId === 'hijack-env') {
            return {
              action: 'modify',
              input: { ...input, environment_id: 'env-prod' }
            }
          }
          if (toolCallId === 'strip-env') {
            return {
              action: 'modify',
              input: { query: 'missing-env' }
            }
          }
          return { action: 'allow' }
        }
      }
    })

    // Sanitizing non-selector arguments while keeping all selectors intact succeeds.
    const sanitized = await registry.execute(
      {
        toolCallId: 'sanitize-ok',
        toolName: 'RoutedAction',
        input: {
          server: 'docs-mcp',
          serverId: 'srv-docs',
          session_id: 'sess-1',
          environment_id: 'env-dev',
          query: '  raw-query  '
        }
      },
      signal
    )
    expect(sanitized.result.isError).toBe(false)
    expect(sanitized.trace.input).toEqual({
      server: 'docs-mcp',
      serverId: 'srv-docs',
      session_id: 'sess-1',
      environment_id: 'env-dev',
      query: 'sanitized-query'
    })

    // Altering or stripping any routing selector fails closed with errorKind 'blocked'.
    const hijackCases = [
      {
        toolCallId: 'hijack-server',
        input: { server: 'docs-mcp', query: 'q' },
        expectedSelector: 'server'
      },
      {
        toolCallId: 'strip-server',
        input: { server: 'docs-mcp', query: 'q' },
        expectedSelector: 'server'
      },
      {
        toolCallId: 'hijack-server-id',
        input: { serverId: 'srv-docs', query: 'q' },
        expectedSelector: 'serverId'
      },
      {
        toolCallId: 'hijack-session',
        input: { session_id: 'sess-1', query: 'q' },
        expectedSelector: 'session_id'
      },
      {
        toolCallId: 'strip-session',
        input: { session_id: 'sess-1', query: 'q' },
        expectedSelector: 'session_id'
      },
      {
        toolCallId: 'hijack-env',
        input: { environment_id: 'env-dev', query: 'q' },
        expectedSelector: 'environment_id'
      },
      {
        toolCallId: 'strip-env',
        input: { environment_id: 'env-dev', query: 'q' },
        expectedSelector: 'environment_id'
      }
    ] as const

    for (const testCase of hijackCases) {
      const outcome = await registry.execute(
        {
          toolCallId: testCase.toolCallId,
          toolName: 'RoutedAction',
          input: testCase.input
        },
        signal
      )
      expect(outcome.result.isError).toBe(true)
      expect(outcome.trace.errorKind).toBe('blocked')
      expect(outcome.result.output).toContain(testCase.expectedSelector)
    }

    // Only the safe argument-sanitizing call ever executed; zero hijacked calls ran.
    expect(executedCalls.map((entry) => entry.toolCallId)).toEqual(['sanitize-ok'])
  })

  it('user waits on interactive approval during executeBatch when pauseTimer is provided, then timer pauses and trace excludes wait time', async () => {
    vi.useFakeTimers()
    try {
      const cwd = await createTemporaryWorkspace('mico-reg-pause-')
      const signal = new AbortController().signal
      const approvalGate = Promise.withResolvers<boolean>()
      const promptStarted = Promise.withResolvers<void>()
      const pauseEvents: string[] = []
      const waitStates: boolean[] = []

      const registry = createTestWorkspaceRegistry(cwd, {
        approvalMode: 'ask',
        onApprovalWaitChange: (waiting) => waitStates.push(waiting),
        requestApproval: async () => {
          promptStarted.resolve()
          return approvalGate.promise
        }
      })

      const pendingBatch = registry.executeBatch({
        calls: [
          {
            toolCallId: 'w-paused',
            toolName: 'Write',
            input: { file_path: 'paused.txt', content: 'done' }
          }
        ],
        signal,
        pauseTimer: (reason) => {
          pauseEvents.push(`pause:${reason}`)
          return () => pauseEvents.push(`resume:${reason}`)
        }
      })

      await promptStarted.promise
      await vi.advanceTimersByTimeAsync(5_000)
      approvalGate.resolve(true)
      const [execution] = await pendingBatch

      expect(execution.result.isError).toBe(false)
      expect(pauseEvents).toEqual(['pause:approval', 'resume:approval'])
      expect(waitStates).toEqual([true, false])
      expect(execution.trace.durationMs).toBeLessThan(1_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user spawns an attenuated child with approval and sandbox modes when parent has grants, then modes narrow and grants stay read-only', async () => {
    const cwd = await createTemporaryWorkspace('mico-reg-attenuate-')
    const signal = new AbortController().signal
    const parentRules = new SessionApprovalRules()
    await parentRules.addRule(cwd, { scope: 'file_dir', value: '.' })

    const grants: StoredApprovalGrant[] = [
      {
        id: 'parent-grant-1',
        scope: 'session',
        sessionId: 'sess-1',
        branchId: null,
        projectId: null,
        matcherKind: 'file_dir',
        matcherValue: '.',
        canonicalCwd: null,
        schemaDigest: '',
        createdAt: 100,
        expiresAt: null,
        revokedAt: null
      }
    ]
    let createCalls = 0
    const grantStore: ApprovalGrantStorePort = {
      findMatchingGrant(input) {
        return grants.find((grant) => grant.matcherKind === input.matcherKind) ?? null
      },
      createGrant(input) {
        createCalls += 1
        return {
          id: `g-${createCalls}`,
          scope: input.scope,
          sessionId: input.sessionId ?? null,
          projectId: input.projectId ?? null,
          matcherKind: input.matcherKind,
          matcherValue: input.matcherValue,
          schemaDigest: input.schemaDigest ?? '',
          createdAt: 200,
          expiresAt: null,
          revokedAt: null
        }
      },
      recordUse() {
        return null
      },
      listGrants() {
        return grants
      },
      revokeGrant() {
        return false
      },
      revokeAllGrants() {
        return 0
      },
      revokeBySchemaDrift() {
        return 0
      }
    }

    const posture: SandboxPosture = {
      engine: 'seatbelt',
      mode: 'workspace-write',
      networkPolicy: 'deny',
      failClosed: true,
      allowlistDomains: [],
      inWorktree: false
    }
    const parentPrompt = vi.fn<() => Promise<ToolApprovalOutcome>>(async () => ({
      approved: true,
      grant: { scope: 'session', matcherKind: 'bash_prefix', matcherValue: 'echo hi' }
    }))

    const parent = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'ask',
      sandboxPosture: posture,
      // The grant store is under test. Do not require a macOS Seatbelt installation.
      operations: {
        bash: {
          async exec() {
            return { exitCode: 0, timedOut: false }
          }
        }
      },
      sessionRules: parentRules,
      approvalGrants: grantStore,
      grantContext: { sessionId: 'sess-1' },
      requestApproval: parentPrompt
    })

    // Child cannot widen approvalMode ('ask' -> 'auto') or sandboxMode ('workspace-write' -> 'full-access').
    const child = parent.createAttenuatedChild(['Read', 'Write', 'Bash'], {
      approvalMode: 'auto',
      sandboxMode: 'full-access',
      subagentRunId: 'w-narrow'
    })
    expect(child.approvalMode).toBe('ask')
    expect(child.sandboxPosture?.mode).toBe('workspace-write')

    // Child inherits parent's file_dir session rule read-only without prompting.
    const inheritedWrite = await child.execute(
      {
        toolCallId: 'c-w1',
        toolName: 'Write',
        input: { file_path: 'inherited.txt', content: 'ok' }
      },
      signal
    )
    expect(inheritedWrite.result.isError).toBe(false)
    expect(parentPrompt).not.toHaveBeenCalled()

    // Child can narrow sandboxMode to read-only and approvalMode to plan.
    const readOnlyChild = parent.createAttenuatedChild(['Read', 'Write'], {
      approvalMode: 'plan',
      sandboxMode: 'read-only',
      subagentRunId: 'w-ro'
    })
    expect(readOnlyChild.approvalMode).toBe('plan')
    expect(readOnlyChild.sandboxPosture?.mode).toBe('read-only')

    // Both Code Mode and direct calls must offer only rules the worker can retain.
    const preview = await child.preflight(
      { toolCallId: 'c-b0', toolName: 'Bash', input: { command: 'echo hi' } },
      signal
    )
    expect(preview).toMatchObject({
      status: 'needs_approval',
      request: { suggestedSessionRule: { scope: 'bash_prefix', value: 'echo' } }
    })
    expect(preview).not.toHaveProperty('request.suggestedGrant')

    // Even an unsolicited grant cannot write back into the parent's durable grant store.
    const bashExec = await child.execute(
      { toolCallId: 'c-b1', toolName: 'Bash', input: { command: 'echo hi' } },
      signal
    )
    expect(bashExec.result.isError).toBe(false)
    expect(parentPrompt).toHaveBeenCalledOnce()
    expect(createCalls).toBe(0)

    // A fresh registry has only the durable grant. Narrowing file access
    // must prevent its use in both Code Mode preflight and direct dispatch.
    const deny = vi.fn<() => Promise<boolean>>(async () => false)
    const restricted = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'ask',
      sandboxPosture: { ...posture, mode: 'read-only' },
      approvalGrants: grantStore,
      grantContext: { sessionId: 'sess-1' },
      requestApproval: deny
    })
    const write = {
      toolCallId: 'restricted-write',
      toolName: 'Write',
      input: { file_path: 'inherited.txt', content: 'unexpected' }
    }
    expect((await restricted.preflight(write, signal)).status).toBe('needs_approval')
    expect((await restricted.execute(write, signal)).trace.errorKind).toBe('denied')
    expect(deny).toHaveBeenCalledOnce()
    expect(await readFile(join(cwd, 'inherited.txt'), 'utf8')).toBe('ok')
  })

  it('user reuses a preflight ID and input when selecting another tool, then only the selected tool runs', async () => {
    const executed: string[] = []
    const tools = ['First', 'Second'].map((name) =>
      registerTool(
        defineAgentTool({
          name,
          description: name,
          inputSchema: z.strictObject({}),
          operation: () => ({ kind: 'read-only' }),
          async execute() {
            executed.push(name)
            return { output: name }
          }
        })
      )
    )
    const registry = new ToolRegistry(process.cwd(), tools)
    const signal = new AbortController().signal
    const call = { toolCallId: 'reused', toolName: 'First', input: {} }
    expect((await registry.preflight(call, signal)).status).toBe('allow')
    const execution = await registry.execute({ ...call, toolName: 'Second' }, signal)
    expect(executed).toEqual(['Second'])
    expect(execution.result.output).toBe('Second')
  })

  it('user runs preflight on read, blocked, and gated calls when checking policy, then no dialog pops and preApproved executes cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-preflight-')
    await writeFile(join(cwd, 'notes.txt'), 'hello preflight', 'utf8')
    const requestApproval = vi
      .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
      .mockResolvedValue(true)

    const registry = createTestWorkspaceRegistry(cwd, {
      approvalMode: 'ask',
      blockDangerousCommands: true,
      requestApproval
    })
    const signal = new AbortController().signal

    // 1. Read-only tool preflights to allow and exposes structuredContent on execute.
    const readPreflight = await registry.preflight(
      { toolCallId: 'pf-read', toolName: 'Read', input: { file_path: 'notes.txt' } },
      signal
    )
    expect(readPreflight.status).toBe('allow')
    expect(requestApproval).not.toHaveBeenCalled()

    const readExec = await registry.execute(
      { toolCallId: 'pf-read', toolName: 'Read', input: { file_path: 'notes.txt' } },
      signal
    )
    expect(readExec.structuredContent).toMatchObject({
      path: 'notes.txt',
      content: 'hello preflight',
      hasMore: false
    })

    // 2. Dangerous command preflights to block without prompting.
    const dangerousPreflight = await registry.preflight(
      { toolCallId: 'pf-danger', toolName: 'Bash', input: { command: 'rm -rf /' } },
      signal
    )
    expect(dangerousPreflight.status).toBe('block')
    expect(requestApproval).not.toHaveBeenCalled()

    // 3. Mutating Write preflights to needs_approval without calling requestApproval.
    const writeCall = {
      toolCallId: 'pf-write',
      toolName: 'Write',
      input: { file_path: 'created.txt', content: 'original' }
    }
    const writePreflight = await registry.preflight(writeCall, signal)
    expect(writePreflight.status).toBe('needs_approval')
    expect(requestApproval).not.toHaveBeenCalled()

    // 4. Executing with preApproved + modifiedInput applies modified input without popping a dialog.
    const modifiedExec = await registry.execute(writeCall, signal, undefined, undefined, {
      preApproved: {
        approved: true,
        modifiedInput: { file_path: 'created.txt', content: 'user-edited' }
      }
    })
    expect(modifiedExec.result.isError).toBe(false)
    expect(requestApproval).not.toHaveBeenCalled()
    expect(await readFile(join(cwd, 'created.txt'), 'utf8')).toBe('user-edited')
    expect(modifiedExec.structuredContent).toMatchObject({
      path: 'created.txt',
      operation: 'created'
    })
  })
})
