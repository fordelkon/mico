import { describe, expect, it } from 'vitest'

import {
  createStreamingCodeHighlighter,
  getCachedStaticTokens,
  highlightCodeStatic,
  highlightCodeSync
} from './streaming-code-highlighter'
import { DEFAULT_THEMES } from './streaming-code-highlighter-pool'

describe('streaming code highlighter pool and static fast-path', () => {
  it('user highlights settled code blocks when the shared highlighter warms, then repeated static blocks resolve synchronously', async () => {
    const first = await highlightCodeStatic({
      code: 'const answer = 42',
      language: 'ts'
    })
    expect(first.isFallback).toBe(false)
    expect(first.lines[0]?.map((token) => token.content).join('')).toBe('const answer = 42')

    const syncTokens = highlightCodeSync({
      code: 'const nextValue = 99',
      language: 'ts'
    })
    expect(syncTokens).not.toBeNull()
    expect(syncTokens?.[0]?.map((token) => token.content).join('')).toBe('const nextValue = 99')
  })

  it('user disposes one streaming highlighter when another block highlights, then the shared pool remains usable', async () => {
    const first = createStreamingCodeHighlighter()
    const firstResult = await first.update({
      code: 'export const alpha = 1',
      isStreaming: false,
      language: 'ts'
    })
    expect(firstResult.isFallback).toBe(false)
    await first.dispose()

    const second = createStreamingCodeHighlighter()
    const secondResult = await second.update({
      code: 'export const beta = 2',
      isStreaming: false,
      language: 'ts'
    })
    expect(secondResult.isFallback).toBe(false)
    expect(secondResult.lines[0]?.map((token) => token.content).join('')).toBe(
      'export const beta = 2'
    )
    await second.dispose()
  })

  it('user completes a streamed code block when the final chunk arrives, then settled static lookup hits cache synchronously', async () => {
    const streamer = createStreamingCodeHighlighter()
    const streamingResult = await streamer.update({
      code: 'const handoff = 1\n',
      isStreaming: true,
      language: 'ts'
    })
    expect(streamingResult.isFallback).toBe(false)

    const finalCode = 'const handoff = 1\nconst settled = 2'
    const settledResult = await streamer.update({
      code: finalCode,
      isStreaming: false,
      language: 'ts'
    })
    expect(settledResult.isFallback).toBe(false)
    expect(settledResult.lines.map((line) => line.map((token) => token.content).join(''))).toEqual([
      'const handoff = 1',
      'const settled = 2'
    ])
    await streamer.dispose()

    const cached = highlightCodeSync({
      code: finalCode,
      language: 'ts'
    })
    expect(cached).toBe(settledResult.lines)
    expect(getCachedStaticTokens(finalCode, 'ts', DEFAULT_THEMES)).toBe(settledResult.lines)
  })

  it('user highlights code with repeated style runs when tokenizing, then adjacent identical styles coalesce without losing text', async () => {
    const code = 'const sum = alpha + beta + gamma // trailing comment words'
    const result = await highlightCodeStatic({
      code,
      language: 'ts'
    })
    expect(result.isFallback).toBe(false)
    const line = result.lines[0] ?? []
    expect(line.map((token) => token.content).join('')).toBe(code)
    for (let index = 1; index < line.length; index += 1) {
      expect(line[index].htmlStyle).not.toEqual(line[index - 1].htmlStyle)
    }
  })
})
