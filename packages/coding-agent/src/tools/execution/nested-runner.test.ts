import { createTelemetryCollector, type ToolOutputDelta } from '@mico/agent-core'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { CodeModeToolDescriptor } from '@mico/code-mode'
import { createCodeModeBinding } from '../code-mode/binding'
import { defineAgentTool, registerTool } from '../core/contract'
import { ToolRegistry } from '../core/registry'
import { createNestedToolCallRunner } from './nested-runner'

const DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a workspace file.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path']
    }
  },
  {
    name: 'Write',
    namespace: 'tools',
    method: 'write',
    description: 'Write a workspace file.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path', 'content']
    }
  },
  {
    name: 'RunCode',
    namespace: 'tools',
    method: 'runCode',
    description: 'Hidden tool.',
    hidden: true,
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
  }
]

describe('NestedToolCallRunner', () => {
  it('user schedules nested reads when a hook rewrites one into an exclusive call, then later reads observe its changes', async () => {
    const events: string[] = []
    const tool = registerTool(
      defineAgentTool({
        name: 'Access',
        description: 'Inspect or change a value.',
        inputSchema: z.strictObject({ change: z.boolean() }),
        isConcurrencySafe: ({ change }) => !change,
        operation: () => ({ kind: 'read-only' }),
        async execute({ change }) {
          events.push(change ? 'changing' : 'reading')
          await new Promise<void>((resolve) => setImmediate(resolve))
          events.push(change ? 'changed' : 'read')
          return { output: 'ok' }
        }
      })
    )
    const reviews: string[] = []
    const registry = new ToolRegistry(process.cwd(), [tool], {
      interceptors: {
        async beforeToolCall({ toolCallId }) {
          reviews.push(toolCallId)
          if (toolCallId === 'change') {
            await new Promise<void>((resolve) => setImmediate(resolve))
            return { action: 'modify', input: { change: true } }
          }
          return { action: 'allow' }
        }
      }
    })
    const { runner } = createCodeModeBinding(registry).toolOptions
    const signal = new AbortController().signal
    const results = await Promise.all(
      ['first', 'change', 'last'].map((toolCallId) =>
        runner.invoke({
          parentToolCallId: 'parent',
          toolCallId,
          toolName: 'Access',
          input: { change: false },
          signal
        })
      )
    )
    expect(results.map((result) => result.effectiveInput)).toEqual([
      { change: false },
      { change: true },
      { change: false }
    ])
    expect(reviews).toEqual(['first', 'change', 'last'])
    expect(events).toEqual(['reading', 'read', 'changing', 'changed', 'reading', 'read'])
  })

  it('user dispatches concurrent reads and exclusive writes when running nested calls, then AsyncRwLock bounds reads to 6 and serializes writes', async () => {
    let activeReads = 0
    let maxConcurrentReads = 0
    let writeRanDuringRead = false
    const gates: Array<() => void> = []
    const order: string[] = []

    const registry = new ToolRegistry(process.cwd(), [
      registerTool(
        defineAgentTool({
          name: 'Read',
          description: 'Inspect a value.',
          inputSchema: z.strictObject({ file_path: z.string() }),
          isConcurrencySafe: () => true,
          operation: () => ({ kind: 'read-only' }),
          async execute({ file_path }) {
            activeReads += 1
            maxConcurrentReads = Math.max(maxConcurrentReads, activeReads)
            const deferred = Promise.withResolvers<void>()
            gates.push(deferred.resolve)
            await deferred.promise
            activeReads -= 1
            order.push(`read:${file_path}`)
            return { output: 'ok' }
          }
        })
      ),
      registerTool(
        defineAgentTool({
          name: 'Write',
          description: 'Change a value.',
          inputSchema: z.strictObject({ file_path: z.string(), content: z.string() }),
          operation: () => ({ kind: 'read-only' }),
          async execute({ file_path }) {
            if (activeReads > 0) writeRanDuringRead = true
            order.push(`write:${file_path}`)
            return { output: 'ok' }
          }
        })
      )
    ])
    const { runner } = createCodeModeBinding(registry).toolOptions

    const signal = new AbortController().signal
    const promises = [
      ...Array.from({ length: 8 }, (_, idx) =>
        runner.invoke({
          parentToolCallId: 'parent-1',
          toolName: 'Read',
          input: { file_path: `f${idx}.ts` },
          signal
        })
      ),
      runner.invoke({
        parentToolCallId: 'parent-1',
        toolName: 'Write',
        input: { file_path: 'out.ts', content: 'x' },
        signal
      })
    ]

    // Wait for first batch of 6 reads to enter lock.
    await vi.waitFor(() => expect(gates).toHaveLength(6))
    expect(maxConcurrentReads).toBe(6)

    // Release first 6 reads so remaining 2 reads enter, then release them so Write runs exclusively.
    for (const release of gates.splice(0, 6)) release()
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    for (const release of gates.splice(0, 2)) release()

    await Promise.all(promises)
    expect(maxConcurrentReads).toBe(6)
    expect(writeRanDuringRead).toBe(false)
    expect(order.at(-1)).toBe('write:out.ts')
  })

  it('user runs nested preflight and invoke when observers are attached, then deltas, raw bytes, and child spans emit', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-nested' })
    const deltas: ToolOutputDelta[] = []

    const runner = createNestedToolCallRunner({
      telemetry: { ...collector.context, parentSpanId: 'parent-span' },
      onOutputDelta: (delta) => deltas.push(delta),
      dispatch: {
        listDescriptors: () => DESCRIPTORS,
        preflight: async (call) =>
          call.toolName === 'Write'
            ? {
                status: 'needs_approval',
                reason: 'Confirm workspace write',
                toolName: call.toolName,
                input: call.input
              }
            : { status: 'allow', decision: 'auto_approved' },
        async execute(call, _signal, onOutputDelta) {
          onOutputDelta?.({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            stream: 'preview',
            delta: 'chunk-1'
          })
          const bigPayload = { path: 'a.ts', content: 'x'.repeat(2048) }
          return {
            result: {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: 'short preview',
              isError: false
            },
            trace: {
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              input: call.input,
              output: 'short preview',
              isError: false,
              startedAt: 10,
              finishedAt: 20,
              durationMs: 10
            },
            structuredContent: bigPayload
          }
        }
      }
    })

    const signal = new AbortController().signal
    // Hidden descriptors are filtered out; searchTools and describeTool resolve cleanly.
    const descriptors = await runner.listDescriptors()
    expect(descriptors.map((d) => d.name)).toEqual(['Read', 'Write'])
    expect((await runner.searchTools('write')).map((d) => d.name)).toEqual(['Write'])
    expect((await runner.describeTool('tools.read'))?.name).toBe('Read')

    // Preflight emits paused_approval nestedCall delta.
    const pf = await runner.preflight({
      parentToolCallId: 'run-code-1',
      toolName: 'Write',
      input: { file_path: 'a.ts', content: 'hi' },
      signal
    })
    expect(pf.status).toBe('needs_approval')

    // Invoke emits start, delta, end with parentToolCallId, tracks innerRawBytes, and records child span.
    const res = await runner.invoke({
      parentToolCallId: 'run-code-1',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
      signal
    })
    expect(res.isError).toBe(false)
    expect(res.rawBytes).toBeGreaterThan(2048)
    expect(runner.getInnerRawBytes()).toBe(res.rawBytes)

    const phases = deltas.map((delta) => delta.nestedCall?.phase)
    expect(phases).toEqual(['paused_approval', 'start', 'delta', 'end'])
    expect(deltas.every((delta) => delta.parentToolCallId === 'run-code-1')).toBe(true)

    const summary = collector.snapshot()
    expect(summary.toolCalls).toBe(1)
    expect(summary.spans[0]).toMatchObject({
      traceId: 'trace-nested',
      parentSpanId: 'parent-span',
      kind: 'tool_execution',
      toolName: 'Read',
      status: 'ok'
    })
  })

  it('user queries loose tool names when calling describeTool, then unambiguous aliases resolve cleanly', async () => {
    const catalog: readonly CodeModeToolDescriptor[] = [
      {
        name: 'PlanEdits',
        namespace: 'tools',
        method: 'planEdits',
        description: 'Dry-run edits.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'tracker:get_ticket',
        namespace: 'mcp',
        method: 'get_ticket',
        description: 'Get ticket.',
        inputSchema: { type: 'object', properties: {} },
        mcp: {
          serverId: 'srv-1',
          serverName: 'Tracker',
          serverSlug: 'tracker',
          toolName: 'get_ticket'
        }
      },
      {
        name: 'store.set',
        namespace: 'store',
        method: 'set',
        description: 'Set store key.',
        inputSchema: { type: 'object', properties: {} }
      }
    ]
    const runner = createNestedToolCallRunner({
      dispatch: {
        listDescriptors: () => catalog,
        preflight: async () => ({ status: 'allow' }),
        execute: async () => {
          throw new Error('unused')
        }
      }
    })

    expect((await runner.describeTool('plan_edits', catalog))?.name).toBe('PlanEdits')
    expect((await runner.describeTool('tools.plan_edits', catalog))?.name).toBe('PlanEdits')
    expect((await runner.describeTool('tools.PlanEdits', catalog))?.name).toBe('PlanEdits')
    expect((await runner.describeTool('mcp.tracker.getTicket', catalog))?.name).toBe(
      'tracker:get_ticket'
    )
    expect((await runner.describeTool('tracker.getTicket', catalog))?.name).toBe(
      'tracker:get_ticket'
    )
    expect((await runner.describeTool('store.Set', catalog))?.name).toBe('store.set')
    expect((await runner.describeTool('store_set', catalog))?.name).toBe('store.set')
    expect(await runner.describeTool('unknown_tool', catalog)).toBeUndefined()
  })
})
