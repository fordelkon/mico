import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ChatProvider,
  type JsonObject,
  ProviderError,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import {
  DEFAULT_SUBAGENT_PROFILES,
  type SubagentProfile,
  type SubagentStreamEvent
} from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { defineAgentTool, emitToolOutputDelta, registerTool } from '../../tools/contract'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { ToolRegistry } from '../../tools/registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { WorktreePool } from '../isolation/worktree-pool'
import { SubagentCoordinator } from './coordinator'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

function makeProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

function textChunk(delta: string, id = 't1'): ProviderStreamPart {
  return { type: 'text-delta', id, delta }
}

function toolCallChunk(
  toolCallId: string,
  toolName: string,
  input: JsonObject
): ProviderStreamPart {
  return { type: 'tool-input-available', toolCallId, toolName, input }
}

function finishPart(reason: 'stop' | 'tool-calls' = 'stop'): ProviderStreamPart {
  return providerFinish({ reason })
}

describe('Subagent runner observability, tool deltas, and lifecycle progress events', () => {
  it('user runs a worker when tools stream output, then deltas throttle, redact, and flush before tool end', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-obs-tool-deltas-')
    const streamGate = Promise.withResolvers<void>()
    const finishTool = Promise.withResolvers<void>()

    const streamingGrepTool = registerTool(
      defineAgentTool({
        name: 'Grep',
        description: 'Fake streaming Grep tool',
        inputSchema: z.strictObject({
          pattern: z.string(),
          path: z.string().optional(),
          description: z.string().optional(),
          content: z.string().optional()
        }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(_input, context) {
          emitToolOutputDelta(context, {
            stream: 'stdout',
            delta: 'chunk1 token=ghp_1234567890abcdef1234567890abcdef1234 '
          })
          emitToolOutputDelta(context, {
            stream: 'stdout',
            delta: 'chunk2\n'
          })
          streamGate.resolve()
          await finishTool.promise
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: 'p'.repeat(6_000)
          })
          emitToolOutputDelta(context, {
            stream: 'stderr',
            delta: 'flushed-before-end\n'
          })
          return { output: 'Found 3 result(s).\nsrc/api/a.ts:1\n' }
        }
      })
    )

    const events: SubagentStreamEvent[] = []
    let grepTurn = 0
    const grepProvider = makeProvider(async () => {
      grepTurn += 1
      if (grepTurn === 1) {
        return streamParts(
          toolCallChunk('tc-grep-1', 'Grep', {
            pattern: 'ApiEndpoint',
            path: 'src/api',
            description: 'Scan API endpoints',
            content: 'EXCLUDED_BODY'
          }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Final '), textChunk('answer.'), finishPart('stop'))
    })

    const registry = new ToolRegistry(cwd, [registerTool(createReadTool()), streamingGrepTool])
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-obs-stream',
      provider: grepProvider,
      parentRegistry: registry,
      eventSink: { emit: (event) => events.push(event) }
    })

    const runPromise = coordinator.spawn({
      role: 'explorer',
      task: 'Search and report.'
    })

    await streamGate.promise
    // Chunks are buffered until the 200ms throttle window elapses.
    expect(events.filter((e) => e.type === 'output_delta' && e.stream === 'stdout')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(200)
    const stdoutDeltas = events.filter((e) => e.type === 'output_delta' && e.stream === 'stdout')
    expect(stdoutDeltas).toHaveLength(1)
    expect(stdoutDeltas[0]).toMatchObject({
      type: 'output_delta',
      stream: 'stdout',
      toolCallId: 'tc-grep-1',
      delta: 'chunk1 token=[REDACTED_SECRET] chunk2\n'
    })

    finishTool.resolve()
    const result = await runPromise
    expect(result.runs[0].state).toBe('completed')

    // Oversized preview chunk is capped to 4,096 chars.
    const previewDelta = events.find(
      (e) => e.type === 'output_delta' && e.stream === 'preview' && e.toolCallId === 'tc-grep-1'
    )
    expect(previewDelta).toBeDefined()
    expect(previewDelta?.type === 'output_delta' ? previewDelta.delta.length : 0).toBe(4_096)

    // stderr delta emitted right before completion must flush BEFORE tool_call end event.
    const stderrIdx = events.findIndex(
      (e) => e.type === 'output_delta' && e.stream === 'stderr' && e.toolCallId === 'tc-grep-1'
    )
    const toolEndIdx = events.findIndex(
      (e) =>
        e.type === 'event' &&
        e.event.kind === 'tool_call' &&
        e.event.toolCallId === 'tc-grep-1' &&
        e.event.payload?.phase === 'end'
    )
    expect(stderrIdx).toBeGreaterThan(-1)
    expect(toolEndIdx).toBeGreaterThan(stderrIdx)

    // Tool start payload includes target and sanitized input (without excluded `content`).
    const toolStart = events.find(
      (e) =>
        e.type === 'event' && e.event.kind === 'tool_call' && e.event.payload?.phase === 'start'
    )
    expect(toolStart).toMatchObject({
      type: 'event',
      event: {
        toolCallId: 'tc-grep-1',
        toolName: 'Grep',
        payload: {
          phase: 'start',
          step: 1,
          target: 'ApiEndpoint in src/api',
          input: {
            path: 'src/api',
            pattern: 'ApiEndpoint',
            description: 'Scan API endpoints'
          }
        }
      }
    })
    expect(JSON.stringify(toolStart)).not.toContain('EXCLUDED_BODY')

    // Tool end payload includes target and summary.
    expect(events[toolEndIdx]).toMatchObject({
      type: 'event',
      event: {
        toolCallId: 'tc-grep-1',
        toolName: 'Grep',
        payload: {
          phase: 'end',
          step: 1,
          isError: false,
          target: 'ApiEndpoint in src/api',
          summary: '3 matches'
        }
      }
    })

    // Text deltas carry stream: 'text'.
    const textDeltas = events.filter((e) => e.type === 'output_delta' && e.stream === 'text')
    expect(textDeltas.map((d) => (d.type === 'output_delta' ? d.delta : ''))).toEqual([
      'Final ',
      'answer.'
    ])
  })

  it('user runs a reviewed worker when a tool fails and text streams, then errorLine and writing progress emit', async () => {
    const cwd = await createTemporaryWorkspace('mico-obs-review-')
    const events: SubagentStreamEvent[] = []
    let turn = 0
    const provider = makeProvider(async () => {
      turn += 1
      if (turn === 1) {
        return streamParts(
          toolCallChunk('tc-missing', 'Read', { file_path: 'does-not-exist.ts' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(
        textChunk('secret draft part 1 '),
        textChunk('secret draft part 2'),
        finishPart('stop')
      )
    })

    const registry = new ToolRegistry(cwd, [registerTool(createReadTool())])
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-obs-review',
      provider,
      parentRegistry: registry,
      eventSink: { emit: (event) => events.push(event) },
      onAfterDelegate: async () => ({ action: 'redact', summary: 'Reviewed summary' })
    })

    const { runs } = await coordinator.spawn({ role: 'explorer', task: 'Inspect missing file.' })
    expect(runs[0].state).toBe('completed')

    // No raw draft text deltas leaked, and exactly one 'writing' progress event emitted for step 2.
    expect(events.filter((e) => e.type === 'output_delta' && e.stream === 'text')).toHaveLength(0)
    expect(JSON.stringify(events)).not.toContain('secret draft')
    const writingEvents = events.filter(
      (e) =>
        e.type === 'event' && e.event.kind === 'progress' && e.event.payload?.phase === 'writing'
    )
    expect(writingEvents).toHaveLength(1)
    expect(writingEvents[0]).toMatchObject({
      type: 'event',
      event: {
        kind: 'progress',
        message: 'Drafting report',
        payload: { phase: 'writing', step: 2 }
      }
    })

    // Tool end event carries errorLine on failure.
    const toolEnd = events.find(
      (e) =>
        e.type === 'event' &&
        e.event.kind === 'tool_call' &&
        e.event.toolCallId === 'tc-missing' &&
        e.event.payload?.phase === 'end'
    )
    expect(toolEnd).toMatchObject({
      type: 'event',
      event: {
        payload: {
          phase: 'end',
          isError: true,
          target: 'does-not-exist.ts',
          errorLine: expect.any(String),
          summary: expect.any(String)
        }
      }
    })
  })

  it('user runs a worker when retries and compaction occur, then retrying and compacting progress events emit', async () => {
    const cwd = await createTemporaryWorkspace('mico-obs-retry-compact-')
    const largeChunk = 'x'.repeat(6_500)
    await writeFile(join(cwd, 'big1.txt'), largeChunk, 'utf8')
    await writeFile(join(cwd, 'big2.txt'), largeChunk, 'utf8')
    await writeFile(join(cwd, 'big3.txt'), largeChunk, 'utf8')

    const events: SubagentStreamEvent[] = []
    let mainCalls = 0
    let failedOnce = false
    const provider = makeProvider(async (request) => {
      const serialized = JSON.stringify(request.messages)
      if (serialized.includes('continuation checkpoint') || serialized.includes('<conversation>')) {
        return streamParts(textChunk('Compact summary of big files.'), finishPart('stop'))
      }
      if (!failedOnce) {
        failedOnce = true
        throw new ProviderError('rate_limit')
      }
      mainCalls += 1
      if (mainCalls <= 3) {
        return streamParts(
          toolCallChunk(`tc-read-${mainCalls}`, 'Read', { file_path: `big${mainCalls}.txt` }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Done after retry and compaction.'), finishPart('stop'))
    })

    const tightProfile: SubagentProfile = {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      id: 'tight-explorer',
      maxInputTokens: 4_500,
      maxSteps: 10
    }
    const registry = new ToolRegistry(cwd, [registerTool(createReadTool())])
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-retry-compact',
      provider,
      parentRegistry: registry,
      profiles: [tightProfile],
      maxAttempts: 2,
      retryDelayMs: 1,
      eventSink: { emit: (event) => events.push(event) }
    })

    const { runs } = await coordinator.spawn({
      role: 'tight-explorer',
      task: 'Read big1.txt, big2.txt, and big3.txt and summarize.'
    })
    expect(runs[0].state).toBe('completed')

    const retryEvents = events.filter(
      (e) =>
        e.type === 'event' && e.event.kind === 'progress' && e.event.payload?.phase === 'retrying'
    )
    expect(retryEvents).toHaveLength(1)
    expect(retryEvents[0]).toMatchObject({
      type: 'event',
      event: {
        kind: 'progress',
        payload: {
          phase: 'retrying',
          attempt: 2,
          maxAttempts: 2,
          retryDelayMs: expect.any(Number)
        }
      }
    })

    const compactStartIdx = events.findIndex(
      (e) =>
        e.type === 'event' && e.event.kind === 'progress' && e.event.payload?.phase === 'compacting'
    )
    const compactDoneIdx = events.findIndex(
      (e) =>
        e.type === 'event' && e.event.kind === 'progress' && e.event.payload?.compacted === true
    )
    expect(compactStartIdx).toBeGreaterThan(-1)
    expect(compactDoneIdx).toBeGreaterThan(compactStartIdx)
    expect(events[compactStartIdx]).toMatchObject({
      type: 'event',
      event: {
        kind: 'progress',
        message: 'Compacting context',
        payload: { phase: 'compacting', step: expect.any(Number) }
      }
    })
  })

  it('user launches forked and writable workers when waiting or verifying, then lifecycle progress events emit', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-obs-stagger-wt-')
    const poolRootDir = await createTemporaryWorkspace('mico-obs-stagger-pool-')
    const events: SubagentStreamEvent[] = []
    const releaseLeader = Promise.withResolvers<void>()

    const forkProvider = makeProvider(async (request) => {
      const prompt = JSON.stringify(request.messages)
      if (prompt.includes('FORK_0')) {
        await releaseLeader.promise
      }
      return streamParts(textChunk('Fork done.'), finishPart('stop'))
    })

    const registry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), registerTool(createWriteTool())],
      { approvalMode: 'auto' }
    )
    const forkCoordinator = new SubagentCoordinator({
      sessionId: 'sess-stagger-progress',
      provider: forkProvider,
      parentRegistry: registry,
      forkStaggerMs: 5_000,
      eventSink: { emit: (event) => events.push(event) },
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Shared context.' }] }
        ]
      })
    })

    const forkPromise = forkCoordinator.spawn({
      agents: [
        { role: 'explorer', task: 'Run FORK_0', contextMode: 'fork' },
        { role: 'explorer', task: 'Run FORK_1', contextMode: 'fork' }
      ]
    })

    await vi.advanceTimersByTimeAsync(100)
    const staggerEvents = events.filter(
      (e) =>
        e.type === 'event' &&
        e.event.kind === 'progress' &&
        e.event.payload?.phase === 'stagger_wait'
    )
    expect(staggerEvents).toHaveLength(1)
    expect(staggerEvents[0]).toMatchObject({
      type: 'event',
      event: {
        kind: 'progress',
        message: 'Waiting for shared cache warmup',
        payload: { phase: 'stagger_wait' }
      }
    })

    releaseLeader.resolve()
    await vi.advanceTimersByTimeAsync(5_000)
    await forkPromise
    vi.useRealTimers()

    // Now test writable worker preparing_worktree & verifying_merge progress events.
    const worktreeEvents: SubagentStreamEvent[] = []
    const worktreePool = new WorktreePool({ mainCwd: cwd, poolRootDir })
    let coderTurn = 0
    const coderProvider = makeProvider(async () => {
      coderTurn += 1
      if (coderTurn === 1) {
        return streamParts(
          toolCallChunk('tc-write-1', 'Write', { file_path: 'out.txt', content: 'hello\n' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Updated out.txt.'), finishPart('stop'))
    })

    const coderCoordinator = new SubagentCoordinator({
      sessionId: 'sess-wt-progress',
      provider: coderProvider,
      parentRegistry: registry,
      worktreePool,
      patchTransaction: {
        runVerifyCommand: async () => ({
          ok: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          durationMs: 5,
          timedOut: false
        })
      },
      eventSink: { emit: (event) => worktreeEvents.push(event) }
    })

    try {
      const { runs } = await coderCoordinator.spawn({
        role: 'coder',
        task: 'Write out.txt',
        ownedPaths: ['out.txt'],
        verifyCommand: 'API_KEY=Ab3dEf9gHi2jKl8m pnpm test',
        mergePolicy: 'auto'
      })
      expect(runs[0].state).toBe('completed')

      const preparing = worktreeEvents.find(
        (e) =>
          e.type === 'event' &&
          e.event.kind === 'progress' &&
          e.event.payload?.phase === 'preparing_worktree'
      )
      expect(preparing).toMatchObject({
        type: 'event',
        event: {
          kind: 'progress',
          message: 'Preparing isolated worktree',
          payload: { phase: 'preparing_worktree' }
        }
      })

      const verifying = worktreeEvents.find(
        (e) =>
          e.type === 'event' &&
          e.event.kind === 'progress' &&
          e.event.payload?.phase === 'verifying_merge'
      )
      expect(verifying).toMatchObject({
        type: 'event',
        event: {
          kind: 'progress',
          message: 'Running verification',
          payload: {
            phase: 'verifying_merge',
            command: expect.stringContaining('[REDACTED_SECRET]')
          }
        }
      })
      expect(JSON.stringify(verifying)).not.toContain('Ab3dEf9gHi2jKl8m')

      // Manual-merge worker without verifyCommand emits 'Reviewing worktree changes' with no command field.
      const manualEvents: SubagentStreamEvent[] = []
      let manualTurn = 0
      const manualCoordinator = new SubagentCoordinator({
        sessionId: 'sess-wt-manual',
        provider: makeProvider(async () => {
          manualTurn += 1
          if (manualTurn === 1) {
            return streamParts(
              toolCallChunk('tc-write-2', 'Write', { file_path: 'manual.txt', content: 'hi\n' }),
              finishPart('tool-calls')
            )
          }
          return streamParts(textChunk('Updated manual.txt.'), finishPart('stop'))
        }),
        parentRegistry: registry,
        worktreePool,
        eventSink: { emit: (event) => manualEvents.push(event) }
      })
      try {
        const manualRes = await manualCoordinator.spawn({
          role: 'coder',
          task: 'Write manual.txt',
          ownedPaths: ['manual.txt'],
          mergePolicy: 'manual'
        })
        expect(manualRes.runs[0].state).toBe('waiting_merge')
        const reviewing = manualEvents.find(
          (e) =>
            e.type === 'event' &&
            e.event.kind === 'progress' &&
            e.event.payload?.phase === 'verifying_merge'
        )
        expect(reviewing).toMatchObject({
          type: 'event',
          event: {
            kind: 'progress',
            message: 'Reviewing worktree changes',
            payload: { phase: 'verifying_merge' }
          }
        })
        expect(
          reviewing?.type === 'event' ? reviewing.event.payload?.command : 'unexpected'
        ).toBeUndefined()
      } finally {
        await manualCoordinator.drain()
      }
    } finally {
      await coderCoordinator.drain()
      await worktreePool.cleanupAll()
    }
  })
})
