import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import {
  AUTO_APPROVE_POLICY,
  KernelToolRegistry,
  PluginHost,
  SessionStateBag,
  type PluginContext
} from '@mico/coding-agent'
import { registerTool } from '@mico/coding-agent/primitives'
import { describe, expect, it, vi } from 'vitest'
import { computeFoldableSpans } from '../observations/foldable-spans'
import {
  createFoldContextTool,
  MAX_FOLD_GIST_CHARS,
  type FoldContextOptions,
  type FoldContextOutcome,
  type FoldContextRequest
} from './fold-context-tool'

async function createFoldToolRegistry(options: FoldContextOptions): Promise<KernelToolRegistry> {
  const plugins = await PluginHost.create([])
  const stateBag = new SessionStateBag()
  const registry = new KernelToolRegistry({
    sessionId: 'test-fold-context',
    cwd: process.cwd(),
    tools: [registerTool(createFoldContextTool(options))],
    plugins,
    getPolicyGate: () => AUTO_APPROVE_POLICY,
    getPluginContext: (signal): PluginContext => ({
      sessionId: 'test-fold-context',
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

async function runFold(registry: KernelToolRegistry, toolCallId: string, input: JsonObject) {
  const [execution] = await registry.executeBatch({
    calls: [{ toolName: 'FoldContext', toolCallId, input }],
    signal: new AbortController().signal
  })
  return execution.result
}

describe('FoldContext tool', () => {
  it('user folds a completed exploration span when calling FoldContext, then onFold runs and structured savings return without approval', async () => {
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 3,
      estimatedTokensSaved: 2_450
    }))
    const registry = await createFoldToolRegistry({
      onFold,
      listFoldableSpans: () => [
        {
          spanKey: 'auth-exploration',
          label: 'Auth module reads',
          toolCallIds: ['c1', 'c2', 'c3'],
          estimatedTokens: 2_500
        }
      ]
    })

    const result = await runFold(registry, 'fold-1', {
      spanKey: 'auth-exploration',
      gist: 'Read src/auth.ts and src/token.ts; token expiry is handled in refreshSession().'
    })

    expect(result.isError).toBe(false)
    expect(onFold).toHaveBeenCalledWith({
      spanKey: 'auth-exploration',
      gist: 'Read src/auth.ts and src/token.ts; token expiry is handled in refreshSession().',
      coveredToolCallIds: ['c1', 'c2', 'c3']
    })
    expect(JSON.parse(result.output)).toMatchObject({
      spanKey: 'auth-exploration',
      foldedCalls: 3,
      estimatedTokensSaved: 2_450,
      note: expect.stringContaining('ReadToolResult')
    })
  })

  it('user passes empty or oversized gist when calling FoldContext, then schema validation rejects before invoking onFold', async () => {
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 1,
      estimatedTokensSaved: 100
    }))
    const registry = await createFoldToolRegistry({ onFold })

    const emptyGist = await runFold(registry, 'fold-empty', { spanKey: 'span-1', gist: '   ' })
    expect(emptyGist.isError).toBe(true)

    const hugeGist = await runFold(registry, 'fold-huge', {
      spanKey: 'span-1',
      gist: 'x'.repeat(MAX_FOLD_GIST_CHARS + 1)
    })
    expect(hugeGist.isError).toBe(true)
    expect(onFold).not.toHaveBeenCalled()
  })

  it('user passes unknown spanKey when listFoldableSpans is provided, then FoldContext errors with available spanKeys', async () => {
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 1,
      estimatedTokensSaved: 100
    }))
    const registry = await createFoldToolRegistry({
      onFold,
      listFoldableSpans: () => [
        {
          spanKey: 'explore-1-auth',
          toolCallIds: ['c1', 'c2'],
          estimatedTokens: 1_200
        },
        {
          spanKey: 'explore-2-grep',
          toolCallIds: ['c3'],
          estimatedTokens: 450
        }
      ]
    })

    const unknownRes = await runFold(registry, 'fold-unknown', {
      spanKey: 'nonexistent-span',
      gist: 'Summary.'
    })

    expect(unknownRes.isError).toBe(true)
    expect(unknownRes.output).toContain('explore-1-auth')
    expect(unknownRes.output).toContain('explore-2-grep')
    expect(onFold).not.toHaveBeenCalled()
  })

  it('user omits coveredToolCallIds when no span registry or matching spans exist, then FoldContext fails with guidance', async () => {
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 1,
      estimatedTokensSaved: 100
    }))
    const withoutRegistry = await createFoldToolRegistry({ onFold })
    const emptyRegistry = await createFoldToolRegistry({
      onFold,
      listFoldableSpans: () => []
    })

    const noRegistryRes = await runFold(withoutRegistry, 'fold-no-reg', {
      spanKey: 'explore-1',
      gist: 'Summary.'
    })
    expect(noRegistryRes.isError).toBe(true)
    expect(noRegistryRes.output).toContain('coveredToolCallIds')

    const emptyRegistryRes = await runFold(emptyRegistry, 'fold-empty-reg', {
      spanKey: 'explore-1',
      gist: 'Summary.'
    })
    expect(emptyRegistryRes.isError).toBe(true)
    expect(emptyRegistryRes.output).toContain('no completed exploration spans')
    expect(onFold).not.toHaveBeenCalled()

    const explicitRes = await runFold(withoutRegistry, 'fold-explicit', {
      spanKey: 'manual-span',
      gist: 'Read src/a.ts and src/b.ts.',
      coveredToolCallIds: ['c1', 'c2', 'c1']
    })
    expect(explicitRes.isError).toBe(false)
    expect(onFold).toHaveBeenCalledWith({
      spanKey: 'manual-span',
      gist: 'Read src/a.ts and src/b.ts.',
      coveredToolCallIds: ['c1', 'c2']
    })
  })

  it('user computes foldable spans from conversation history when trailing step is active, then settled batches group cleanly', async () => {
    const singleStepHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Inspect auth.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/auth.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'Read',
            output: 'export const auth = true\n'.repeat(20),
            isError: false
          }
        ]
      }
    ]
    // Single trailing active step must not be prematurely offered.
    expect(computeFoldableSpans(singleStepHistory)).toEqual([])

    const multiStepHistory: ChatProviderMessage[] = [
      ...singleStepHistory,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'Grep',
            argumentsJson: JSON.stringify({ pattern: 'refreshSession', path: 'src' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c2',
            toolName: 'Grep',
            output: 'src/token.ts:12:export function refreshSession() {}\n'.repeat(10),
            isError: false
          }
        ]
      },
      // Mutating tool splits contiguous exploration spans.
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c-edit',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({ file_path: 'src/auth.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c-edit',
            toolName: 'Edit',
            output: 'Applied edit.',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c3',
            toolName: 'SearchMemory',
            argumentsJson: JSON.stringify({ query: 'token expiry' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c3',
            toolName: 'SearchMemory',
            output: 'Memory hit: refreshSession rotates refresh tokens.\n'.repeat(8),
            isError: false
          }
        ]
      },
      // Most recent trailing step (must be excluded).
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c4',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/fresh.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c4',
            toolName: 'Read',
            output: 'fresh active file contents',
            isError: false
          }
        ]
      }
    ]

    const spans = computeFoldableSpans(multiStepHistory)
    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      spanKey: 'explore-1-auth',
      toolCallIds: ['c1', 'c2'],
      toolCount: 2
    })
    expect(spans[0].estimatedTokens).toBeGreaterThan(50)
    expect(spans[1]).toMatchObject({
      spanKey: 'explore-2-token-expiry',
      toolCallIds: ['c3'],
      toolCount: 1
    })

    // Folding span 1 filters its call IDs while keeping span 2's spanKey stable.
    const remaining = computeFoldableSpans(multiStepHistory, new Set(['c1', 'c2']))
    expect(remaining.map((span) => span.spanKey)).toEqual(['explore-2-token-expiry'])

    // Wiring computeFoldableSpans directly into FoldContext resolves spanKey cleanly.
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>((req) => ({
      foldedCalls: req.coveredToolCallIds?.length ?? 0,
      estimatedTokensSaved: spans[0].estimatedTokens
    }))
    const registry = await createFoldToolRegistry({
      onFold,
      listFoldableSpans: () => computeFoldableSpans(multiStepHistory)
    })
    const res = await runFold(registry, 'fold-wired', {
      spanKey: 'explore-1-auth',
      gist: 'Read src/auth.ts and grepped refreshSession in src/token.ts.'
    })
    expect(res.isError).toBe(false)
    expect(onFold).toHaveBeenCalledWith({
      spanKey: 'explore-1-auth',
      gist: 'Read src/auth.ts and grepped refreshSession in src/token.ts.',
      coveredToolCallIds: ['c1', 'c2']
    })
  })
})
