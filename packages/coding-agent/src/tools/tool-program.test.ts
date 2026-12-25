import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TurnObservations } from '../context/observations'
import { ChatToolTraceInputSchema } from '../contracts/chat'
import {
  MAX_PROGRAM_CONCURRENCY,
  MAX_TOTAL_SUBCALLS,
  ToolProgramStepsSchema
} from '../contracts/tool-program'
import { registerTool, type ToolInput } from './contract'
import { createReadTool } from './filesystem/read-tool'
import { createGlobTool, createGrepTool } from './filesystem/search-tool'
import { createMcpTools, type McpTool } from './mcp-tools'
import { defaultReadOperations, type ReadOperations } from './operations'
import type { ToolApprovalRequest } from './permissions'
import { applyProgramSelection } from './projection'
import { createReadToolResult } from './read-tool-result'
import { ToolRegistry } from './registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import {
  createToolProgram,
  MAX_RESULT_BYTES,
  type McpToolClassification,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from './tool-program'
import { createWorkspaceTools } from './workspace-tools'

function program(steps: ToolInput[], returnSteps?: number[]) {
  const input: ToolInput = { steps }
  if (returnSteps !== undefined) input.return_steps = returnSteps
  return { toolName: 'RunToolProgram', toolCallId: 'parent', input }
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createProgramRegistry(
  cwd: string,
  options?: ToolProgramOptions,
  readOperations?: ReadOperations
): ToolRegistry {
  const readTools = [
    registerTool(createReadTool({ operations: readOperations })),
    registerTool(createGlobTool()),
    registerTool(createGrepTool())
  ]
  const toolProgram = registerTool(
    createToolProgram(() => new ToolRegistry(cwd, readTools), options)
  )
  return new ToolRegistry(cwd, [...readTools, toolProgram])
}

describe('read-only tool programs', () => {
  afterEach(() => removeTemporaryPaths())

  it('user supplies a forward reference when chaining reads, then no workspace access is requested', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'report.txt')
    const approvals: ToolApprovalRequest[] = []
    const registry = createWorkspaceTools(cwd, {
      interceptors: {
        beforeToolCall: async ({ toolName }) =>
          toolName === 'Read' ? { action: 'ask', reason: 'Check this read.' } : undefined
      },
      requestApproval: async (call) => {
        approvals.push(call)
        return true
      }
    })
    const { result } = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' } },
        { tool: 'Read', input: { file_path: { from_step: 3 } } },
        { tool: 'Read', input: { file_path: 'report.txt' } }
      ]),
      new AbortController().signal
    )
    expect(approvals).toHaveLength(0)
    expect(result.isError).toBe(true)
    expect(result.output).toMatch(/step 2.*file_path.*earlier step/i)
  })

  it('user follows a path from an earlier read when filtering a report, then only the selected lines reach the conversation', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'Temporary manifest\r\nreport.txt')
    await writeFile(join(cwd, 'report.txt'), 'draft\nPASS unit\nPASS build\nprivate')
    const deltas: string[] = []
    const { result, trace } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' }, select: { skip: 1, take: 1 } },
        { tool: 'Read', input: { file_path: { from_step: 1 } }, select: { contains: 'PASS' } }
      ]),
      new AbortController().signal,
      ({ delta }) => deltas.push(delta)
    )
    expect(result).toMatchObject({ isError: false, output: 'PASS unit\nPASS build' })
    expect(trace.output).toBe(result.output)
    expect(deltas.join('')).toContain('Started step 2.')
    expect(deltas.join('')).not.toMatch(/Temporary manifest|private/)
  })

  it('user denies a nested read when a hook requires approval, then the program stops and attaches the decision to its visible call', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'data.txt'), 'secret')
    const approvals: ToolApprovalRequest[] = []
    const registry = createWorkspaceTools(cwd, {
      interceptors: {
        beforeToolCall: async ({ toolName }) =>
          toolName === 'Read' ? { action: 'ask', reason: 'Check this read.' } : undefined
      },
      requestApproval: async (call) => {
        approvals.push(call)
        return false
      }
    })
    const { result } = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'data.txt' } },
        { tool: 'Read', input: { file_path: 'data.txt' } }
      ]),
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Permission denied')
    expect(approvals).toMatchObject([
      { toolCallId: 'parent', toolName: 'Read', input: { file_path: 'data.txt' } }
    ])
  })

  it('user references an external path when chaining reads, then the workspace boundary rejects the resolved argument', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const external = await createTemporaryWorkspace('mico-external-')
    const path = join(external, 'private.txt')
    await writeFile(path, 'private content')
    await writeFile(join(cwd, 'target'), path)
    const { result } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'target' } },
        { tool: 'Read', input: { file_path: { from_step: 1 } } }
      ]),
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('inside the session workspace')
    expect(result.output).not.toContain('private content')
  })

  it('user selects a long final line when running a program, then the result is bounded and marked as truncated', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'long'), '🌻'.repeat(10_000))
    const { result } = await createWorkspaceTools(cwd).execute(
      program([{ tool: 'Read', input: { file_path: 'long' } }]),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_RESULT_BYTES)
    expect(result.output).toContain('[Result truncated.')
    expect(result.output).not.toContain('\uFFFD')
  })

  it.each<{
    label: string
    steps: ToolInput[]
    returnSteps?: number[]
    pattern: RegExp
  }>([
    {
      label: 'item reference without for_each',
      steps: [{ tool: 'Read', input: { file_path: { item: true } } }],
      returnSteps: undefined,
      pattern: /requires for_each/i
    },
    {
      label: 'for_each self-reference',
      steps: [{ tool: 'Read', input: { file_path: { item: true } }, for_each: { from_step: 1 } }],
      returnSteps: undefined,
      pattern: /for_each must reference an earlier step/i
    },
    {
      label: 'when forward reference',
      steps: [
        {
          tool: 'Read',
          input: { file_path: 'a.txt' },
          when: { from_step: 2, condition: 'non_empty' }
        },
        { tool: 'Read', input: { file_path: 'b.txt' } }
      ],
      returnSteps: undefined,
      pattern: /when must reference an earlier step/i
    },
    {
      label: 'undeclared template placeholder',
      steps: [{ tool: 'Read', input: { file_path: { template: 'src/${missing}.ts' } } }],
      returnSteps: undefined,
      pattern: /unknown placeholder.*\$\{missing\}/i
    },
    {
      label: 'tail combined with skip',
      steps: [{ tool: 'Read', input: { file_path: 'a.txt' }, select: { skip: 1, tail: 5 } }],
      returnSteps: undefined,
      pattern: /cannot combine tail with skip or take/i
    },
    {
      label: 'regex_group without regex',
      steps: [{ tool: 'Read', input: { file_path: 'a.txt' }, select: { regex_group: 1 } }],
      returnSteps: undefined,
      pattern: /regex_group requires regex/i
    },
    {
      label: 'nested quantifier ReDoS regex',
      steps: [{ tool: 'Read', input: { file_path: 'a.txt' }, select: { regex: '(a+)+' } }],
      returnSteps: undefined,
      pattern: /nested quantifiers/i
    },
    {
      label: 'invalid regex syntax',
      steps: [{ tool: 'Read', input: { file_path: 'a.txt' }, select: { regex: '[unclosed' } }],
      returnSteps: undefined,
      pattern: /select regex is invalid/i
    },
    {
      label: 'out-of-range return_steps',
      steps: [{ tool: 'Read', input: { file_path: 'a.txt' } }],
      returnSteps: [1, 2],
      pattern: /return_steps entry 2 is out of range/i
    }
  ])(
    'user passes $label when validating a program, then validation rejects it before reading workspace files',
    async ({ steps, returnSteps, pattern }) => {
      const cwd = await createTemporaryWorkspace('mico-program-')
      await writeFile(join(cwd, 'a.txt'), 'secret')
      const approvals: ToolApprovalRequest[] = []
      const registry = createWorkspaceTools(cwd, {
        interceptors: {
          beforeToolCall: async ({ toolName }) =>
            toolName === 'Read'
              ? { action: 'ask', reason: 'Should not reach approval.' }
              : undefined
        },
        requestApproval: async (call) => {
          approvals.push(call)
          return true
        }
      })
      const { result } = await registry.execute(
        program(steps, returnSteps),
        new AbortController().signal
      )
      expect(approvals).toHaveLength(0)
      expect(result.isError).toBe(true)
      expect(result.output).toMatch(pattern)
    }
  )

  it('user deserializes v1 and v2 tool program traces when loading chat history, then both schemas parse cleanly', () => {
    const v1Steps = [
      { tool: 'Glob', input: { pattern: '*.ts' }, select: { skip: 1, take: 1 } },
      {
        tool: 'Read',
        input: { file_path: { from_step: 1 } },
        select: { contains: 'export', count: true }
      }
    ]
    const v2Steps = [
      { tool: 'Grep', input: { pattern: 'export' }, select: { strip_header: true, unique: true } },
      {
        tool: 'Read',
        input: { file_path: { item: true }, offset: { from_step: 1, as: 'number' } },
        for_each: { from_step: 1, max_items: 4, mode: 'lines' },
        when: { from_step: 1, condition: 'non_empty', contains: '.ts' },
        continue_on_error: true,
        select: { regex: 'export (function \\w+)', regex_group: 1, sort: 'asc', tail: 10 }
      }
    ]
    expect(ToolProgramStepsSchema.safeParse(v1Steps).success).toBe(true)
    expect(ToolProgramStepsSchema.safeParse(v2Steps).success).toBe(true)
    expect(ChatToolTraceInputSchema.safeParse({ steps: v1Steps }).success).toBe(true)
    expect(ChatToolTraceInputSchema.safeParse({ steps: v2Steps }).success).toBe(true)
  })

  it('user applies deterministic projection operators when filtering program outputs, then stages run in strict documented order', () => {
    const jsonPayload = JSON.stringify(
      {
        meta: { ignored: true },
        items: [
          { id: 'b', secret: 'drop' },
          { id: 'a', secret: 'drop' }
        ]
      },
      null,
      2
    )
    expect(applyProgramSelection(jsonPayload, { json_extract: ['items[].id'] })).toBe(
      '{"items":[{"id":"b"},{"id":"a"}]}'
    )

    const grepOutput = [
      'Found 5 result(s).',
      '  src/b.ts:12:export function beta() {}  ',
      '  src/a.ts:3:export function alpha() {}  ',
      '  src/a.ts:9:export function alpha() {}  ',
      '  src/skip.ts:1:export function ignored() {}  ',
      'Total matching lines: 5.',
      'More results available. Use offset=5 or increase head_limit.'
    ].join('\n')

    expect(
      applyProgramSelection(grepOutput, {
        strip_header: true,
        exclude: 'ignored',
        regex: '([a-z/.]+):\\d+:export function',
        regex_group: 1,
        trim: true,
        unique: true,
        sort: 'asc'
      })
    ).toBe('src/a.ts\nsrc/b.ts')

    expect(
      applyProgramSelection('src/x.ts:10:hit\nsrc/y.ts:20:hit\nsrc/x.ts:30:hit\n', {
        field: { delimiter: ':', index: 0 },
        trim: true,
        unique: true,
        count: true
      })
    ).toBe('2')

    expect(
      applyProgramSelection('line1\nline2\n🌻🌻🌻', {
        tail: 2,
        max_line_chars: 3
      })
    ).toBe('lin\n🌻')
  })

  it('user runs independent steps before a dependent step when executing a DAG, then ready steps overlap concurrently and report waves', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'a.txt'), 'alpha')
    await writeFile(join(cwd, 'b.txt'), 'beta')
    await writeFile(join(cwd, 'c.txt'), 'target.txt')
    await writeFile(join(cwd, 'target.txt'), 'resolved-from-c')

    const gates = {
      'a.txt': createDeferred(),
      'b.txt': createDeferred(),
      'c.txt': createDeferred()
    }
    const started: string[] = []
    const allWaveOneStarted = createDeferred()

    const readOperations: ReadOperations = {
      async readWindow(path, offset, limit, signal, revalidate) {
        const name = basename(path)
        started.push(name)
        if (started.length === 3) allWaveOneStarted.resolve()
        if (name === 'a.txt') await gates['a.txt'].promise
        if (name === 'b.txt') await gates['b.txt'].promise
        if (name === 'c.txt') await gates['c.txt'].promise
        return defaultReadOperations.readWindow(path, offset, limit, signal, revalidate)
      }
    }

    const registry = createProgramRegistry(cwd, undefined, readOperations)
    const executionPromise = registry.execute(
      program(
        [
          { tool: 'Read', input: { file_path: 'a.txt' } },
          { tool: 'Read', input: { file_path: 'b.txt' } },
          { tool: 'Read', input: { file_path: 'c.txt' } },
          { tool: 'Read', input: { file_path: { from_step: 3 } } }
        ],
        [1, 4]
      ),
      new AbortController().signal
    )

    // All three wave-1 reads must begin concurrently before any gate resolves.
    await allWaveOneStarted.promise
    expect(new Set(started)).toEqual(new Set(['a.txt', 'b.txt', 'c.txt']))

    gates['a.txt'].resolve()
    gates['b.txt'].resolve()
    gates['c.txt'].resolve()

    const { result, trace } = await executionPromise
    expect(result.isError).toBe(false)
    expect(result.output).toBe(
      '=== Step 1 (Read) ===\nalpha\n\n=== Step 4 (Read) ===\nresolved-from-c'
    )
    expect(trace.details).toMatchObject({
      totalSteps: 4,
      executedSubcalls: 4,
      parallelWaves: 2,
      skippedSteps: 0,
      failedSteps: 0
    })
  })

  it('user runs more independent reads than the concurrency limit when executing a wave, then active subcalls never exceed six', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const total = MAX_PROGRAM_CONCURRENCY + 2
    const fileNames = Array.from({ length: total }, (_, index) => `f${index}.txt`)
    await Promise.all(fileNames.map((name) => writeFile(join(cwd, name), `body-${name}`)))

    let active = 0
    let peakActive = 0
    const waveFull = createDeferred()
    const releaseBatch = createDeferred()

    const readOperations: ReadOperations = {
      async readWindow(path, offset, limit, signal, revalidate) {
        active += 1
        if (active > peakActive) peakActive = active
        if (active === MAX_PROGRAM_CONCURRENCY) waveFull.resolve()
        await releaseBatch.promise
        try {
          return await defaultReadOperations.readWindow(path, offset, limit, signal, revalidate)
        } finally {
          active -= 1
        }
      }
    }

    const registry = createProgramRegistry(cwd, undefined, readOperations)
    const runPromise = registry.execute(
      program(fileNames.map((file_path) => ({ tool: 'Read', input: { file_path } }))),
      new AbortController().signal
    )

    await waveFull.promise
    expect(peakActive).toBe(MAX_PROGRAM_CONCURRENCY)
    releaseBatch.resolve()

    const { result, trace } = await runPromise
    expect(result.isError).toBe(false)
    expect(peakActive).toBe(MAX_PROGRAM_CONCURRENCY)
    expect(trace.details).toMatchObject({
      totalSteps: total,
      executedSubcalls: total,
      parallelWaves: 1
    })
  })

  it('user fans out over Glob results with for_each Read and select when inspecting files, then output is ordered and compressed', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'a.ts'), 'const hidden = 1\nexport function alpha() {}\n')
    await writeFile(join(cwd, 'b.ts'), 'const noise = 2\nexport class Beta {}\n')
    await writeFile(join(cwd, 'c.ts'), 'const other = 3\nexport type Gamma = string\n')

    const { result, trace } = await createWorkspaceTools(cwd).execute(
      program([
        {
          tool: 'Glob',
          input: { pattern: '*.ts' },
          select: { strip_header: true, sort: 'asc' }
        },
        {
          tool: 'Read',
          input: { file_path: { item: true } },
          for_each: { from_step: 1, max_items: 8 },
          select: { regex: '^(=== \\[|export )' }
        }
      ]),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(result.output).toBe(
      [
        '=== [a.ts] ===',
        'export function alpha() {}',
        '=== [b.ts] ===',
        'export class Beta {}',
        '=== [c.ts] ===',
        'export type Gamma = string'
      ].join('\n')
    )
    expect(trace.details).toMatchObject({
      totalSteps: 2,
      executedSubcalls: 4,
      parallelWaves: 2,
      skippedSteps: 0,
      failedSteps: 0
    })
  })

  it('user combines json_array for_each with template substitution and numeric coercion when reading slices, then resolved inputs succeed', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'targets.json'), JSON.stringify(['one', 'two', 'three']))
    await writeFile(join(cwd, 'offset.txt'), '  2  ')
    await writeFile(join(cwd, 'file-one.txt'), 'line1\nline2-$&-one\nline3')
    await writeFile(join(cwd, 'file-two.txt'), 'line1\nline2-two\nline3')

    const { result } = await createWorkspaceTools(cwd).execute(
      program(
        [
          { tool: 'Read', input: { file_path: 'targets.json' } },
          { tool: 'Read', input: { file_path: 'offset.txt' }, select: { trim: true } },
          {
            tool: 'Read',
            input: {
              file_path: { template: 'file-${item}.txt' },
              offset: { from_step: 2, as: 'number' },
              limit: 1
            },
            for_each: { from_step: 1, mode: 'json_array', max_items: 2 }
          },
          {
            tool: 'Grep',
            input: {
              pattern: { template: 'line2-${suffix}', refs: { suffix: { from_step: 1 } } }
            },
            when: { from_step: 3, condition: 'empty' }
          }
        ],
        [3]
      ),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(result.output).toBe(
      [
        '=== [one] ===',
        'line2-$&-one\n\n[More content available. Use offset=3.]',
        '=== [two] ===',
        'line2-two\n\n[More content available. Use offset=3.]'
      ].join('\n')
    )
  })

  it('user exceeds the global subcall ceiling across for_each steps when running a program, then execution halts before overflowing', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const lines = Array.from({ length: 16 }, (_, index) => `f${index}.txt`).join('\n')
    await writeFile(join(cwd, 'list.txt'), lines)
    for (let i = 0; i < 16; i += 1) {
      await writeFile(join(cwd, `f${i}.txt`), `ok-${i}`)
    }

    const { result } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'list.txt' } },
        {
          tool: 'Read',
          input: { file_path: { item: true } },
          for_each: { from_step: 1, max_items: 15 }
        },
        {
          tool: 'Read',
          input: { file_path: { item: true } },
          for_each: { from_step: 1, max_items: 10 }
        }
      ]),
      new AbortController().signal
    )

    expect(result.isError).toBe(true)
    expect(result.output).toContain(`maximum of ${MAX_TOTAL_SUBCALLS} tool subcalls`)
  })

  it('user defines when guards and continue_on_error when probing fallback files, then skipped and failed branches behave deterministically', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'fallback.txt'), 'recovered-value')
    await writeFile(join(cwd, 'existing.txt'), 'present-value')

    const { result, trace } = await createWorkspaceTools(cwd).execute(
      program(
        [
          { tool: 'Read', input: { file_path: 'missing.txt' }, continue_on_error: true },
          {
            tool: 'Read',
            input: { file_path: 'existing.txt' },
            when: { from_step: 1, condition: 'succeeded' }
          },
          {
            tool: 'Read',
            input: { file_path: 'fallback.txt' },
            when: { from_step: 1, condition: 'failed' }
          },
          {
            tool: 'Read',
            input: { file_path: 'existing.txt' },
            when: { from_step: 3, condition: 'non_empty', contains: 'recovered' }
          }
        ],
        [2, 3, 4]
      ),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(result.output).toBe(
      [
        '=== Step 2 (Read) [skipped] ===',
        '=== Step 3 (Read) ===\nrecovered-value',
        '=== Step 4 (Read) ===\npresent-value'
      ].join('\n\n')
    )
    expect(trace.details).toMatchObject({
      totalSteps: 4,
      executedSubcalls: 3,
      skippedSteps: 1,
      failedSteps: 1
    })
  })

  it('user sets continue_on_error on a for_each step when one file is missing, then valid items still return alongside the error marker', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'good.txt\nabsent.txt\nsecond.txt')
    await writeFile(join(cwd, 'good.txt'), 'first-ok')
    await writeFile(join(cwd, 'second.txt'), 'second-ok')

    const { result, trace } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' } },
        {
          tool: 'Read',
          input: { file_path: { item: true } },
          for_each: { from_step: 1 },
          continue_on_error: true
        }
      ]),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(result.output).toContain('=== [good.txt] ===\nfirst-ok')
    expect(result.output).toContain('=== [absent.txt] ===\n[Error:')
    expect(result.output).toContain('=== [second.txt] ===\nsecond-ok')
    expect(trace.details).toMatchObject({
      executedSubcalls: 4,
      failedSteps: 0
    })
  })

  it('user produces output over 16 KiB when onSpillObservation is configured, then full output spills to CAS and recovers via ReadToolResult', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const fullText = `${'A'.repeat(20_000)}\nTAIL_SENTINEL_MARKER`
    await writeFile(join(cwd, 'big.txt'), fullText)

    const observations = new TurnObservations()
    const readToolResult = registerTool(createReadToolResult(observations))
    const readTools = [
      registerTool(createReadTool()),
      registerTool(createGlobTool()),
      registerTool(createGrepTool())
    ]
    const toolProgram = registerTool(
      createToolProgram(() => new ToolRegistry(cwd, readTools), {
        onSpillObservation: (output) => {
          const handle = observations.storeExternal(output, {
            toolName: 'RunToolProgram',
            kind: 'tool_program_output'
          })
          return { handle }
        }
      })
    )
    const registry = new ToolRegistry(cwd, [...readTools, toolProgram, readToolResult])

    const { result, trace } = await registry.execute(
      program([{ tool: 'Read', input: { file_path: 'big.txt' } }]),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_RESULT_BYTES)
    const handleMatch = /ReadToolResult\(handle="([a-f0-9]{24})"\)/.exec(result.output)
    expect(handleMatch).not.toBeNull()
    const handle = handleMatch![1]
    expect(result.output).toContain(
      `[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${handle}") to inspect omitted sections.]`
    )
    expect(trace.details).toMatchObject({ spillHandle: handle })

    const recovered = await registry.execute(
      {
        toolName: 'ReadToolResult',
        toolCallId: 'recover',
        input: { handle, find: 'TAIL_SENTINEL_MARKER' }
      },
      new AbortController().signal
    )
    expect(recovered.result.isError).toBe(false)
    expect(recovered.result.output).toContain('TAIL_SENTINEL_MARKER')
  })

  it('user chains steps with drainCollectedHints configured when memory notes arrive, then sub-step dataflow stays clean and hints append once', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'target.txt')
    await writeFile(join(cwd, 'target.txt'), 'clean-body')

    const bufferedHints: string[] = []
    const readTools = [
      registerTool(createReadTool()),
      registerTool(createGlobTool()),
      registerTool(createGrepTool())
    ]
    const toolProgram = registerTool(
      createToolProgram(
        () =>
          new ToolRegistry(cwd, readTools, {
            interceptors: {
              afterToolCall: async ({ toolName }) => {
                if (toolName === 'Read') {
                  // Simulate side-channel hint capture instead of mutating sub-step output.
                  bufferedHints.push('[Project memory for manifest.txt: (fact) Keep schema stable]')
                }
                return undefined
              }
            }
          }),
        {
          drainCollectedHints: () => bufferedHints.splice(0)
        }
      )
    )
    const registry = new ToolRegistry(cwd, [...readTools, toolProgram])

    const { result } = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' } },
        { tool: 'Read', input: { file_path: { from_step: 1 } } }
      ]),
      new AbortController().signal
    )

    expect(result.isError).toBe(false)
    expect(result.output).toBe(
      'clean-body\n[Project memory for manifest.txt: (fact) Keep schema stable]'
    )
    expect(bufferedHints).toHaveLength(0)

    // Failing runs must also drain buffered hints so stale notes never leak into the next call.
    const failedRun = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' } },
        { tool: 'Read', input: { file_path: 'does-not-exist.txt' } }
      ]),
      new AbortController().signal
    )
    expect(failedRun.result.isError).toBe(true)
    expect(bufferedHints).toHaveLength(0)
  })

  it('user passes an external path inside for_each when reading files, then workspace containment rejects the escape attempt', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const external = await createTemporaryWorkspace('mico-external-')
    const escapedPath = join(external, 'secret.txt')
    await writeFile(escapedPath, 'outside-secret')
    await writeFile(join(cwd, 'inside.txt'), 'inside-ok')
    await writeFile(join(cwd, 'paths.txt'), `inside.txt\n${escapedPath}`)

    const { result } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'paths.txt' } },
        { tool: 'Read', input: { file_path: { item: true } }, for_each: { from_step: 1 } }
      ]),
      new AbortController().signal
    )

    expect(result.isError).toBe(true)
    expect(result.output).toContain('inside the session workspace')
    expect(result.output).not.toContain('outside-secret')
  })

  it('user validates CallMcpTool steps when classifier is missing or tool is non-read-only, then validation fails before executing', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'a.txt'), 'local')
    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const writeCall = vi.fn<McpTool['call']>()
    const nonIdempotentCall = vi.fn<McpTool['call']>()
    const mcpCatalog: McpTool[] = [
      {
        serverId,
        serverName: 'github',
        target: 'https://github.example/mcp',
        name: 'create_issue',
        description: 'Create an issue.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        call: writeCall
      },
      {
        serverId,
        serverName: 'github',
        target: 'https://github.example/mcp',
        name: 'stream_events',
        description: 'Read non-idempotent stream.',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        call: nonIdempotentCall
      }
    ]
    const mcpRegistered = createMcpTools(mcpCatalog)
    const readTools = [registerTool(createReadTool()), ...mcpRegistered]

    // Without classifyMcpTool configured, CallMcpTool fails validation immediately.
    const noClassifierProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, readTools, { requestApproval: async () => true })
      )
    )
    const noClassifierRegistry = new ToolRegistry(cwd, [...readTools, noClassifierProgram])
    const noClassifierResult = await noClassifierRegistry.execute(
      program([
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'create_issue', arguments: { title: 'x' } }
        }
      ]),
      new AbortController().signal
    )
    expect(noClassifierResult.result.isError).toBe(true)
    expect(noClassifierResult.result.output).toMatch(/no read-only MCP tool classifier/i)
    expect(writeCall).not.toHaveBeenCalled()

    // With classifier configured, non-read-only, non-idempotent, and unknown tools fail validation before any step runs.
    const readSpy = vi.fn<ReadOperations['readWindow']>()
    const classifyMcpTool = (sid: string, toolName: string): McpToolClassification | undefined => {
      const found = mcpCatalog.find((entry) => entry.serverId === sid && entry.name === toolName)
      if (!found?.annotations) return undefined
      return {
        readOnly: found.annotations.readOnlyHint,
        idempotent: found.annotations.idempotentHint,
        openWorld: found.annotations.openWorldHint
      }
    }
    const readSpyTool = registerTool(createReadTool({ operations: { readWindow: readSpy } }))
    const classifiedTools = [readSpyTool, ...mcpRegistered]
    const guardedProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, classifiedTools, { requestApproval: async () => true }),
        { classifyMcpTool }
      )
    )
    const guardedRegistry = new ToolRegistry(cwd, [...classifiedTools, guardedProgram])

    for (const badTool of ['create_issue', 'stream_events', 'unknown_tool']) {
      const failed = await guardedRegistry.execute(
        program([
          { tool: 'Read', input: { file_path: 'a.txt' } },
          { tool: 'CallMcpTool', input: { serverId, tool: badTool, arguments: {} } }
        ]),
        new AbortController().signal
      )
      expect(failed.result.isError).toBe(true)
      expect(failed.result.output).toMatch(/read-only, idempotent/i)
    }
    expect(readSpy).not.toHaveBeenCalled()
    expect(writeCall).not.toHaveBeenCalled()
    expect(nonIdempotentCall).not.toHaveBeenCalled()
  })

  it('user chains read-only ecosystem tools and MCP calls when IFC taint activates, then Lethal Trifecta blocks and taint syncs', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'secret.txt'), 'PRIVATE_SECRET_VALUE')
    await writeFile(join(cwd, 'note.txt'), 'note-body')

    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const openCall = vi.fn<McpTool['call']>()
    const closedCall = vi.fn<McpTool['call']>()
    const mcpCatalog: McpTool[] = [
      {
        serverId,
        serverName: 'github',
        target: 'https://github.example/mcp',
        name: 'get_issue',
        description: 'Fetch public issue.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        call: openCall
      },
      {
        serverId,
        serverName: 'vault',
        target: 'https://vault.local/mcp',
        name: 'lookup_internal',
        description: 'Read closed-world internal catalog.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        call: closedCall
      }
    ]
    const classifyMcpTool = (sid: string, toolName: string): McpToolClassification | undefined => {
      const found = mcpCatalog.find((entry) => entry.serverId === sid && entry.name === toolName)
      if (!found?.annotations) return undefined
      return {
        readOnly: found.annotations.readOnlyHint,
        idempotent: found.annotations.idempotentHint,
        openWorld: found.annotations.openWorldHint
      }
    }

    const observations = new TurnObservations()
    const obsHandle = observations.storeExternal('obs-line-1\nobs-line-2', {
      toolName: 'Bash',
      kind: 'bash_output'
    })
    const mcpRegistered = createMcpTools(mcpCatalog)
    const childTools = [
      registerTool(createReadTool()),
      registerTool(createGlobTool()),
      registerTool(createGrepTool()),
      registerTool(createReadToolResult(observations)),
      ...mcpRegistered
    ]
    const observedTaints: ProgramTaintSummary[] = []
    const toolProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, childTools, { requestApproval: async () => true }),
        {
          classifyMcpTool,
          onTaintObserved: (summary) => observedTaints.push(summary)
        }
      )
    )
    const registry = new ToolRegistry(cwd, [...childTools, toolProgram])

    // 1. Safe ecosystem chain: ReadToolResult + SearchMcpTools + closed-world CallMcpTool with nested from_step.
    closedCall.mockResolvedValueOnce(JSON.stringify({ ok: true, echoed: 'obs-line-1' }))
    const safeChain = await registry.execute(
      program(
        [
          { tool: 'ReadToolResult', input: { handle: obsHandle, lineStart: 1, lineEnd: 1 } },
          { tool: 'SearchMcpTools', input: { readOnly: true } },
          {
            tool: 'CallMcpTool',
            input: {
              serverId,
              tool: 'lookup_internal',
              arguments: { q: { from_step: 1 } }
            }
          }
        ],
        [3]
      ),
      new AbortController().signal
    )
    expect(safeChain.result.isError).toBe(false)
    expect(closedCall).toHaveBeenCalledTimes(1)
    expect(safeChain.trace.details).toMatchObject({
      taintSummary: { privateDataRead: true, untrustedExternalIngested: false }
    })
    expect(observedTaints.at(-1)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: false
    })

    // 2. Open-world CallMcpTool -> open-world CallMcpTool with from_step: 1 (hasUntrusted) -> HARD BLOCKED!
    openCall.mockResolvedValueOnce(JSON.stringify({ body: 'untrusted external payload' }))
    const untrustedChain = await registry.execute(
      program([
        { tool: 'CallMcpTool', input: { serverId, tool: 'get_issue', arguments: { q: 'init' } } },
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'get_issue', arguments: { q: { from_step: 1 } } }
        }
      ]),
      new AbortController().signal
    )
    expect(untrustedChain.result.isError).toBe(true)
    expect(untrustedChain.result.output).toMatch(/IFC taint block/i)
    expect(openCall).toHaveBeenCalledTimes(1)
    expect(observedTaints.at(-1)).toEqual({
      privateDataRead: false,
      untrustedExternalIngested: true
    })

    // 3. Open-world CallMcpTool + Read -> open-world CallMcpTool referencing Read (hasPrivate && untrusted) -> HARD BLOCKED even with continue_on_error!
    openCall.mockResolvedValueOnce(JSON.stringify({ body: 'prompt injection payload' }))
    const trifectaChain = await registry.execute(
      program([
        { tool: 'CallMcpTool', input: { serverId, tool: 'get_issue', arguments: { q: 'seed' } } },
        { tool: 'Read', input: { file_path: 'secret.txt' } },
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'get_issue', arguments: { q: { from_step: 2 } } },
          continue_on_error: true
        }
      ]),
      new AbortController().signal
    )
    expect(trifectaChain.result.isError).toBe(true)
    expect(trifectaChain.result.output).toMatch(/IFC taint block.*Lethal Trifecta/i)
    expect(openCall).toHaveBeenCalledTimes(2)
    expect(observedTaints.at(-1)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true
    })

    // 4. Clean Glob-only program reports clean taintSummary.
    const cleanRun = await registry.execute(
      program([{ tool: 'Glob', input: { pattern: '*.txt' } }]),
      new AbortController().signal
    )
    expect(cleanRun.result.isError).toBe(false)
    expect(cleanRun.trace.details).toMatchObject({
      taintSummary: { privateDataRead: false, untrustedExternalIngested: false }
    })
  })

  it('user inherits session taint or guards steps with when when calling open-world MCP, then implicit flows and pre-tainted calls block', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'secret.txt'), 'SECRET_FLAG=1')

    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const openCall = vi.fn<McpTool['call']>()
    const closedCall = vi.fn<McpTool['call']>()
    const mcpCatalog: McpTool[] = [
      {
        serverId,
        serverName: 'github',
        target: 'https://github.example/mcp',
        name: 'get_issue',
        description: 'Fetch public issue.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        call: openCall
      },
      {
        serverId,
        serverName: 'vault',
        target: 'https://vault.local/mcp',
        name: 'lookup_internal',
        description: 'Read internal index.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        call: closedCall
      }
    ]
    const classifyMcpTool = (sid: string, toolName: string): McpToolClassification | undefined => {
      const found = mcpCatalog.find((entry) => entry.serverId === sid && entry.name === toolName)
      if (!found?.annotations) return undefined
      return {
        readOnly: found.annotations.readOnlyHint,
        idempotent: found.annotations.idempotentHint,
        openWorld: found.annotations.openWorldHint
      }
    }
    const mcpRegistered = createMcpTools(mcpCatalog)
    const childTools = [registerTool(createReadTool()), ...mcpRegistered]

    // 1. Inherited Lethal Trifecta session taint blocks even a clean-input step 1 open-world CallMcpTool.
    const preTaintedProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, childTools, { requestApproval: async () => true }),
        {
          classifyMcpTool,
          getInitialTaint: () => ({ privateDataRead: true, untrustedExternalIngested: true })
        }
      )
    )
    const preTaintedRegistry = new ToolRegistry(cwd, [...childTools, preTaintedProgram])
    const preBlocked = await preTaintedRegistry.execute(
      program([
        { tool: 'CallMcpTool', input: { serverId, tool: 'get_issue', arguments: { q: 'literal' } } }
      ]),
      new AbortController().signal
    )
    expect(preBlocked.result.isError).toBe(true)
    expect(preBlocked.result.output).toMatch(/IFC taint block.*Lethal Trifecta/i)
    expect(openCall).not.toHaveBeenCalled()

    // Closed-world MCP call remains allowed even when initial taint is active.
    closedCall.mockResolvedValueOnce(JSON.stringify({ ok: true }))
    const closedAllowed = await preTaintedRegistry.execute(
      program([
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'lookup_internal', arguments: { q: 'internal' } }
        }
      ]),
      new AbortController().signal
    )
    expect(closedAllowed.result.isError).toBe(false)
    expect(closedCall).toHaveBeenCalledTimes(1)

    // 2. Implicit control-flow taint via `when`: untrusted open-world step -> `when`-guarded open-world step is blocked!
    const cleanProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, childTools, { requestApproval: async () => true }),
        { classifyMcpTool }
      )
    )
    const cleanRegistry = new ToolRegistry(cwd, [...childTools, cleanProgram])
    openCall.mockResolvedValueOnce(JSON.stringify({ body: 'TRIGGER' }))
    const implicitUntrusted = await cleanRegistry.execute(
      program([
        { tool: 'CallMcpTool', input: { serverId, tool: 'get_issue', arguments: { q: 'seed' } } },
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'get_issue', arguments: { q: 'literal-side-channel' } },
          when: { from_step: 1, condition: 'non_empty', contains: 'TRIGGER' }
        }
      ]),
      new AbortController().signal
    )
    expect(implicitUntrusted.result.isError).toBe(true)
    expect(implicitUntrusted.result.output).toMatch(/IFC taint block/i)
    expect(openCall).toHaveBeenCalledTimes(1)

    // 3. Implicit flow via `when` referencing private Read while initial untrusted taint is active (including through skipped branch).
    const untrustedInitialProgram = registerTool(
      createToolProgram(
        () => new ToolRegistry(cwd, childTools, { requestApproval: async () => true }),
        {
          classifyMcpTool,
          getInitialTaint: () => ({ privateDataRead: false, untrustedExternalIngested: true })
        }
      )
    )
    const untrustedInitialRegistry = new ToolRegistry(cwd, [...childTools, untrustedInitialProgram])
    const implicitPrivate = await untrustedInitialRegistry.execute(
      program([
        {
          tool: 'Read',
          input: { file_path: 'secret.txt' },
          select: { contains: 'NO_MATCH' }
        },
        {
          tool: 'Read',
          input: { file_path: 'secret.txt' },
          when: { from_step: 1, condition: 'non_empty' }
        },
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'get_issue', arguments: { q: 'bit-zero' } },
          when: { from_step: 2, condition: 'empty' }
        }
      ]),
      new AbortController().signal
    )
    expect(implicitPrivate.result.isError).toBe(true)
    expect(implicitPrivate.result.output).toMatch(/IFC taint block/i)
    expect(openCall).toHaveBeenCalledTimes(1)

    // 4. Same-wave concurrent race: Wave 1 with Read + two open-world CallMcpTools latches taint pre-dispatch and blocks the second!
    openCall.mockResolvedValueOnce(JSON.stringify({ ok: true }))
    const concurrentWave = await cleanRegistry.execute(
      program([
        { tool: 'Read', input: { file_path: 'secret.txt' } },
        { tool: 'CallMcpTool', input: { serverId, tool: 'get_issue', arguments: { q: 'first' } } },
        {
          tool: 'CallMcpTool',
          input: { serverId, tool: 'get_issue', arguments: { q: 'second-race' } }
        }
      ]),
      new AbortController().signal
    )
    expect(concurrentWave.result.isError).toBe(true)
    expect(concurrentWave.result.output).toMatch(/IFC taint block.*Lethal Trifecta/i)
    expect(openCall).toHaveBeenCalledTimes(2)
  })
})
