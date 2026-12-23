import { describe, expect, it, vi } from 'vitest'
import { registerTool } from './contract'
import {
  createFoldContextTool,
  MAX_FOLD_GIST_CHARS,
  type FoldContextOutcome,
  type FoldContextRequest
} from './fold-context-tool'
import { ToolRegistry } from './registry'

describe('FoldContext tool', () => {
  it('user folds a completed exploration span when calling FoldContext, then onFold runs and structured savings return without approval', async () => {
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 3,
      estimatedTokensSaved: 2_450
    }))
    const registry = new ToolRegistry(process.cwd(), [
      registerTool(
        createFoldContextTool({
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
      )
    ])

    const { result } = await registry.execute(
      {
        toolName: 'FoldContext',
        toolCallId: 'fold-1',
        input: {
          spanKey: 'auth-exploration',
          gist: 'Read src/auth.ts and src/token.ts; token expiry is handled in refreshSession().'
        }
      },
      new AbortController().signal
    )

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
    const registry = new ToolRegistry(process.cwd(), [
      registerTool(createFoldContextTool({ onFold }))
    ])

    const emptyGist = await registry.execute(
      {
        toolName: 'FoldContext',
        toolCallId: 'fold-empty',
        input: { spanKey: 'span-1', gist: '   ' }
      },
      new AbortController().signal
    )
    expect(emptyGist.result.isError).toBe(true)

    const hugeGist = await registry.execute(
      {
        toolName: 'FoldContext',
        toolCallId: 'fold-huge',
        input: { spanKey: 'span-1', gist: 'x'.repeat(MAX_FOLD_GIST_CHARS + 1) }
      },
      new AbortController().signal
    )
    expect(hugeGist.result.isError).toBe(true)
    expect(onFold).not.toHaveBeenCalled()
  })
})
