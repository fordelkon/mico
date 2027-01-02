import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

import {
  defineAgentTool,
  isDeepFrozenInput,
  registerTool,
  toProviderInputSchema,
  toToolOutputJsonSchema
} from '../contract/contract'
import { snapshotToolCall } from './interceptors'
import { ToolRegistry } from './registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

describe('workspace tool protocol', () => {
  afterEach(() => removeTemporaryPaths())

  it('user creates and edits a file when using Claude Code arguments, then replacements preserve surrounding content', async () => {
    const cwd = await createTemporaryWorkspace('mico-protocol-')
    const registry = createWorkspaceTools(cwd, { approvalMode: 'auto' })
    const signal = new AbortController().signal
    const file_path = join(cwd, 'file.txt')
    const results = (
      await registry.executeBatch({
        calls: [
          {
            toolCallId: 'write',
            toolName: 'Write',
            input: { file_path, content: 'before before suffix' }
          },
          {
            toolCallId: 'edit',
            toolName: 'Edit',
            input: { file_path, old_string: 'before', new_string: 'after', replace_all: true }
          },
          { toolCallId: 'read', toolName: 'Read', input: { file_path } }
        ],
        signal
      })
    ).map(({ result }) => result)
    expect(results.map(({ isError }) => isError)).toEqual([false, false, false])
    expect(results[2].output).toContain('after after suffix')
    expect(await readFile(file_path, 'utf8')).toBe('after after suffix')
    expect(registry.definitions.map(({ name }) => name).sort()).toEqual([
      'ApplyEditPlan',
      'Bash',
      'Edit',
      'Glob',
      'Grep',
      'PlanEdits',
      'Read',
      'RunCode',
      'Write'
    ])
    expect(registry.definitions.find(({ name }) => name === 'Edit')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['file_path', 'old_string', 'new_string'],
      additionalProperties: false
    })
    expect(registry.definitions.find(({ name }) => name === 'Write')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['file_path', 'content'],
      additionalProperties: false
    })
  })

  it('user submits empty edit arguments when calling a tool, then field errors explain how to retry', async () => {
    const cwd = await createTemporaryWorkspace('mico-protocol-')
    const { result } = await createWorkspaceTools(cwd).execute(
      { toolCallId: 'empty', toolName: 'Edit', input: {} },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('file_path')
    expect(result.output).toContain('old_string')
    expect(result.output).toContain('new_string')
    expect(result.output).toContain('Correct the arguments and retry.')
  })

  it('user projects input and output Zod schemas repeatedly when registering tools, then cached JSON schemas share frozen object identity', () => {
    const inputSchema = z.strictObject({
      query: z.string(),
      limit: z.number().int().optional()
    })
    const outputSchema = z.strictObject({
      matches: z.array(z.string())
    })

    const firstInput = toProviderInputSchema(inputSchema)
    const secondInput = toProviderInputSchema(inputSchema)
    expect(firstInput).toBe(secondInput)
    expect(Object.isFrozen(firstInput)).toBe(true)
    expect(Object.isFrozen(firstInput.properties)).toBe(true)

    const firstOutput = toToolOutputJsonSchema(outputSchema)
    const secondOutput = toToolOutputJsonSchema(outputSchema)
    expect(firstOutput).toBe(secondOutput)
    expect(Object.isFrozen(firstOutput)).toBe(true)
  })

  it('user runs a tool batch when snapshotting inputs, then arguments parse once and stay isolated', async () => {
    const cwd = await createTemporaryWorkspace('mico-single-parse-contract-')
    const signal = new AbortController().signal

    let serialParseCount = 0
    const serialTool = registerTool(
      defineAgentTool({
        name: 'SerialInspect',
        description: 'Serial tool using default isConcurrencySafe',
        inputSchema: z.strictObject({ payload: z.string() }).superRefine((_val) => {
          serialParseCount += 1
        }),
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ payload }) => ({ output: `serial:${payload.length}` })
      })
    )

    let parallelParseCount = 0
    const parallelTool = registerTool(
      defineAgentTool({
        name: 'ParallelInspect',
        description: 'Parallel tool with custom isConcurrencySafe',
        inputSchema: z.strictObject({ payload: z.string() }).superRefine((_val) => {
          parallelParseCount += 1
        }),
        isConcurrencySafe: ({ payload }) => payload.length > 0,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ payload }) => ({ output: `parallel:${payload.length}` })
      })
    )

    expect(serialTool.isConcurrencySafe({ payload: 'skip-me' })).toBe(false)
    expect(serialParseCount).toBe(0)

    const registry = new ToolRegistry(cwd, [serialTool, parallelTool], { approvalMode: 'auto' })
    const largePayload = 'x'.repeat(256 * 1024)
    const mutableCallerInput = { payload: largePayload, ['__proto__']: { original: true } }
    const firstSnapshot = snapshotToolCall({
      toolCallId: 'snap-1',
      toolName: 'ParallelInspect',
      input: mutableCallerInput
    })
    expect(isDeepFrozenInput(firstSnapshot.input)).toBe(true)
    expect(Object.isFrozen(firstSnapshot.input)).toBe(true)
    expect(Object.hasOwn(firstSnapshot.input, '__proto__')).toBe(true)
    expect(Object.isFrozen(firstSnapshot.input['__proto__'])).toBe(true)
    expect(Object.getPrototypeOf(firstSnapshot.input)).toBe(Object.prototype)
    expect(snapshotToolCall(firstSnapshot).input).toBe(firstSnapshot.input)
    mutableCallerInput.payload = 'tampered'
    expect(firstSnapshot.input.payload).toBe(largePayload)

    const executions = await registry.executeBatch({
      calls: [
        { toolCallId: 's-1', toolName: 'SerialInspect', input: { payload: largePayload } },
        { toolCallId: 'p-1', toolName: 'ParallelInspect', input: { payload: largePayload } }
      ],
      signal
    })
    expect(executions.map((item) => item.result.isError)).toEqual([false, false])
    expect(serialParseCount).toBe(1)
    expect(parallelParseCount).toBe(1)
  })
})
