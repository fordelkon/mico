import type { JsonObject } from '@mico/ai-providers'
import {
  AUTO_APPROVE_POLICY,
  KernelToolRegistry,
  PluginHost,
  SessionStateBag,
  type PluginContext
} from '@mico/coding-agent'
import { registerTool } from '@mico/coding-agent/primitives'
import { describe, expect, it } from 'vitest'
import { TurnObservations } from '../observations/observations'
import { createReadToolResult } from './read-tool-result'

async function createReadToolRegistry(observations: TurnObservations): Promise<KernelToolRegistry> {
  const plugins = await PluginHost.create([])
  const stateBag = new SessionStateBag()
  const registry = new KernelToolRegistry({
    sessionId: 'test-read-tool-result',
    cwd: process.cwd(),
    tools: [registerTool(createReadToolResult(observations))],
    plugins,
    getPolicyGate: () => AUTO_APPROVE_POLICY,
    getPluginContext: (signal): PluginContext => ({
      sessionId: 'test-read-tool-result',
      cwd: process.cwd(),
      signal,
      getState: (key) => stateBag.get(key),
      setState: (key, value) => stateBag.set(key, value),
      appendEntry: async () => {},
      emit: () => {},
      tools: {
        list: () => registry.listNames(),
        setActive: (names) => registry.setActive(names)
      }
    })
  })
  return registry
}

async function runTool(registry: KernelToolRegistry, toolCallId: string, input: JsonObject) {
  const [execution] = await registry.executeBatch({
    calls: [{ toolName: 'ReadToolResult', toolCallId, input }],
    signal: new AbortController().signal
  })
  return execution.result
}

describe('ReadToolResult', () => {
  it('user pages through Unicode evidence when the boundary splits a pair, then no character is lost or repeated', async () => {
    const observations = new TurnObservations()
    const output = 'A😀B'
    const handle = observations.index({
      type: 'tool-result',
      toolCallId: 'r',
      toolName: 'Read',
      output,
      isError: false
    })
    expect(handle).toBeDefined()
    const resolvedHandle = handle ?? ''
    const registry = await createReadToolRegistry(observations)
    const page = (offset: number, find?: string) =>
      runTool(
        registry,
        'read',
        find !== undefined
          ? { handle: resolvedHandle, offset, limit: 2, find }
          : { handle: resolvedHandle, offset, limit: 2 }
      )

    expect(JSON.parse((await page(0)).output)).toEqual({ offset: 0, text: 'A', nextOffset: 1 })
    expect(JSON.parse((await page(1)).output)).toEqual({ offset: 1, text: '😀', nextOffset: 3 })
    expect(JSON.parse((await page(3)).output)).toEqual({ offset: 3, text: 'B', nextOffset: null })
    expect((await page(2)).isError).toBe(true)
    expect((await page(5)).isError).toBe(true)
    expect((await page(1, 'A')).isError).toBe(true)

    const other = await createReadToolRegistry(new TurnObservations())
    const result = await runTool(other, 'same', { handle: resolvedHandle })
    expect(result.isError).toBe(true)
    expect(result.output).not.toContain(output)
  })

  it('user queries line slices regex and session search when calling ReadToolResult, then valid calls succeed and bad combos fail', async () => {
    const observations = new TurnObservations()
    const h1 = observations.storeExternal(
      ['line 1 ok', 'line 2 E_AUTH_EXPIRED token', 'line 3 detail', 'line 4 done'].join('\n'),
      { toolName: 'Bash' }
    )
    const h2 = observations.storeExternal(['alpha start', 'beta E_AUTH_EXPIRED retry'].join('\n'), {
      toolName: 'Read'
    })
    const registry = await createReadToolRegistry(observations)
    const run = (input: JsonObject) => runTool(registry, 'rtr', input)

    const slice = await run({ handle: h1, lineStart: 2, lineEnd: 3 })
    expect(slice.isError).toBe(false)
    expect(JSON.parse(slice.output)).toEqual({
      handle: h1,
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      text: 'line 2 E_AUTH_EXPIRED token\nline 3 detail',
      hasMore: true
    })

    const regexRes = await run({ handle: h1, regex: 'E_AUTH_[A-Z]+' })
    expect(regexRes.isError).toBe(false)
    expect(JSON.parse(regexRes.output)).toEqual({
      handle: h1,
      regex: 'E_AUTH_[A-Z]+',
      matchCount: 1,
      matches: [{ line: 2, text: 'line 2 E_AUTH_EXPIRED token' }]
    })

    // Cross-session query works without passing handle.
    const queryAll = await run({ query: 'E_AUTH_EXPIRED' })
    expect(queryAll.isError).toBe(false)
    const parsedAll = JSON.parse(queryAll.output)
    expect(parsedAll.handle).toBeNull()
    expect(parsedAll.hits.map((hit: { handle: string }) => hit.handle).sort()).toEqual(
      [h1, h2].sort()
    )

    // Scoped query filters to one handle.
    const queryScoped = await run({ handle: h2, query: 'E_AUTH_EXPIRED' })
    expect(queryScoped.isError).toBe(false)
    expect(JSON.parse(queryScoped.output).hits).toHaveLength(1)

    // Missing both handle and query, reversed line range, and bad regex fail validation.
    expect((await run({})).isError).toBe(true)
    expect((await run({ handle: h1, lineStart: 4, lineEnd: 2 })).isError).toBe(true)
    expect((await run({ handle: h1, regex: '[unclosed' })).isError).toBe(true)
  })
})
