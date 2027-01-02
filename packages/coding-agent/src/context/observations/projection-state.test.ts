import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import type {
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta
} from '../../ports/session-store'
import { archiveSettledWrites, reapplyArchivedWrites } from '../pipeline/write-archival'
import {
  readObservationLines,
  searchObservationEntries,
  searchObservationRegex
} from './observation-store'
import { TurnObservations } from './projection-state'

function createInMemoryBackingStore() {
  const blobs = new Map<string, { text: string; meta?: ObservationStoreMeta }>()
  const pinnedByCheckpoint = new Map<string, Set<string>>()

  const store: ObservationBackingStore = {
    get: (handle) => blobs.get(handle)?.text,
    has: (handle) => blobs.has(handle),
    put: (handle, text, meta) => {
      if (!blobs.has(handle)) {
        blobs.set(handle, meta ? { text, meta } : { text })
      }
    },
    pinHandles: (handles, checkpointId) => {
      const pinned = new Set<string>()
      for (const handle of handles) {
        if (blobs.has(handle)) pinned.add(handle)
      }
      pinnedByCheckpoint.set(checkpointId, pinned)
      return pinned.size
    },
    search: (query, options): ObservationSearchHit[] => {
      const needle = query.trim().toLowerCase()
      const hits: ObservationSearchHit[] = []
      for (const [handle, entry] of blobs.entries()) {
        if (options?.handle && options.handle !== handle) continue
        const lines = entry.text.split('\n')
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push({
              handle,
              toolName: entry.meta?.toolName ?? null,
              startLine: i + 1,
              endLine: i + 1,
              snippet: lines[i],
              score: 10
            })
          }
        }
      }
      return hits.slice(0, options?.limit ?? 10)
    },
    readLines: (handle, startLine, endLine): ObservationLineSlice | undefined => {
      const entry = blobs.get(handle)
      if (!entry) return undefined
      const lines = entry.text.split('\n')
      const clampedStart = Math.max(1, startLine)
      const clampedEnd = Math.min(lines.length, endLine)
      return {
        text: lines.slice(clampedStart - 1, clampedEnd).join('\n'),
        totalLines: lines.length,
        startLine: clampedStart,
        endLine: clampedEnd
      }
    },
    searchRegex: (handle, pattern, maxMatches = 50): ObservationRegexMatch[] | undefined => {
      const entry = blobs.get(handle)
      if (!entry) return undefined
      const regex = new RegExp(pattern)
      const matches: ObservationRegexMatch[] = []
      const lines = entry.text.split('\n')
      for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
        if (regex.test(lines[i])) matches.push({ line: i + 1, text: lines[i] })
      }
      return matches
    }
  }

  return { store, blobs, pinnedByCheckpoint }
}

describe('TurnObservations durable CAS and in-memory operations', () => {
  it('user reuses a result when its output changes, then both versions stay readable', () => {
    const observations = new TurnObservations()
    const result: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'read-a',
      toolName: 'Read',
      output: 'version one',
      isError: false
    }
    const original = structuredClone(result)
    const first = observations.index(result)
    observations.latchSnip(result, 'superseded')
    result.output = 'version two'
    const second = observations.index(result)
    expect(observations.get(first ?? '')).toBe('version one')
    expect(observations.get(second ?? '')).toBe('version two')
    expect(observations.getLatchedSnip(original)).toBe('superseded')
    expect(observations.getLatchedSnip(result)).toBeUndefined()
  })

  it('user backs TurnObservations with a CAS backing store when restarting or pruning >16 handles, then handles survive and pin cleanly', () => {
    const { store, blobs, pinnedByCheckpoint } = createInMemoryBackingStore()
    const observations = new TurnObservations(store)

    const handles: string[] = []
    for (let i = 0; i < 20; i += 1) {
      const handle = observations.storeExternal(`line-1-${i}\nerror-marker-${i}\nline-3-${i}`, {
        toolName: 'Bash',
        kind: 'tool_error'
      })
      handles.push(handle)
    }

    expect(blobs.size).toBe(20)

    // Pin all 20 handles on checkpoint while keeping only 4 hot in RAM.
    const retained = observations.pruneRetaining(new Set(handles), 4, 'ckpt-42')
    expect(retained).toBe(20)
    expect(pinnedByCheckpoint.get('ckpt-42')?.size).toBe(20)

    // Simulate full process restart with a fresh TurnObservations attached to the same CAS store.
    const restarted = new TurnObservations(store)
    for (let i = 0; i < 20; i += 1) {
      expect(restarted.has(handles[i])).toBe(true)
      expect(restarted.get(handles[i])).toContain(`error-marker-${i}`)
    }

    const hits = restarted.search('error-marker-19')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ handle: handles[19], toolName: 'Bash', startLine: 2 })

    expect(restarted.readLines(handles[0], 2, 3)).toEqual({
      text: 'error-marker-0\nline-3-0',
      totalLines: 3,
      startLine: 2,
      endLine: 3
    })

    expect(restarted.searchRegex(handles[5], '^error-marker-\\d+$')).toEqual([
      { line: 2, text: 'error-marker-5' }
    ])
  })

  it('user indexes isError tool results from Bash and CallMcpTool when errors occur, then recoverable handles are created', () => {
    const observations = new TurnObservations()
    const bashError: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'b-err',
      toolName: 'Bash',
      output: 'Command exited with code 1\nFAIL src/a.test.ts',
      isError: true
    }
    const mcpResult: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'm-1',
      toolName: 'CallMcpTool',
      output: '{"serverName":"github","text":"payload","isTruncated":false}',
      isError: false
    }
    const runCodeResult: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'rc-1',
      toolName: 'RunCode',
      output: 'RunCode structured summary output',
      isError: false
    }
    const loadSkill: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 's-1',
      toolName: 'LoadSkill',
      output: 'skill body',
      isError: false
    }

    const bashHandle = observations.index(bashError)
    const mcpHandle = observations.index(mcpResult)
    const runCodeHandle = observations.index(runCodeResult)
    expect(bashHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(mcpHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(runCodeHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(observations.get(bashHandle ?? '')).toBe(bashError.output)
    expect(observations.get(mcpHandle ?? '')).toBe(mcpResult.output)
    expect(observations.get(runCodeHandle ?? '')).toBe(runCodeResult.output)
    expect(observations.index(loadSkill)).toBeUndefined()
  })

  it('user queries observations without a backing store when running in memory, then search readLines and searchRegex work cleanly', () => {
    const observations = new TurnObservations()
    const h1 = observations.storeExternal('alpha init\nalpha error E_TIMEOUT\nalpha done\n', {
      toolName: 'Bash'
    })
    const h2 = observations.storeExternal('beta ok\nbeta warning E_RETRY\n', {
      toolName: 'Read'
    })

    expect(observations.search('E_TIMEOUT')).toMatchObject([
      { handle: h1, toolName: 'Bash', startLine: 2, endLine: 2 }
    ])
    expect(observations.search('alpha', { handle: h2 })).toEqual([])
    expect(observations.readLines(h1, 1, 2)).toEqual({
      text: 'alpha init\nalpha error E_TIMEOUT',
      totalLines: 3,
      startLine: 1,
      endLine: 2
    })
    expect(observations.searchRegex(h2, 'E_[A-Z]+')).toEqual([
      { line: 2, text: 'beta warning E_RETRY' }
    ])
  })

  it('user archives settled Write arguments when budget tightens, then monotonic latches prevent re-inflation across structuredClone', () => {
    const observations = new TurnObservations()
    const argsJson = JSON.stringify({
      file_path: 'src/large.ts',
      content: 'export const x = 1;\n'.repeat(200)
    })
    const makeMessages = (): ChatProviderMessage[] => [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'w-1',
            toolName: 'Write',
            argumentsJson: argsJson
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'w-1',
            toolName: 'Write',
            output: 'Wrote src/large.ts',
            isError: false
          }
        ]
      }
    ]

    const first = makeMessages()
    const archivedCount = archiveSettledWrites(first, observations, 500)
    expect(archivedCount).toBe(1)
    const call0 = first[0].parts[0]
    if (call0.type !== 'tool-call') throw new Error('Expected tool-call part.')
    const handle = /ReadToolResult handle=([a-f0-9]{24})/.exec(call0.argumentsJson)?.[1] ?? ''
    expect(observations.isWriteArchived('w-1', handle)).toBe(true)
    expect(observations.get(handle)).toBe(argsJson)

    // Subsequent step over a cloned fresh history must re-apply the latched archive monotonically.
    const cloned = structuredClone(makeMessages())
    expect(reapplyArchivedWrites(cloned, observations)).toBe(1)
    expect(cloned[0]).toEqual(first[0])
  })

  it('user estimates a request when replaying history, then evidence and edits stay isolated', () => {
    const { store } = createInMemoryBackingStore()
    const observations = new TurnObservations(store)
    const result: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'read-b',
      toolName: 'Read',
      output: 'retained output',
      isError: false
    }
    const handle = observations.index(result) ?? ''
    observations.latchBudget(result, 512, 1, 'idle_ttl')
    observations.recordFirstSeenStep(result, 2, 1)
    const preview = observations.forkForEstimate()
    const clone = structuredClone(result)
    expect(preview.has(handle)).toBe(false)
    expect(preview.getLatchedBudget(clone)).toBeUndefined()
    expect(preview.getLatchedBudgetEntry(clone, 1)).toEqual({ budget: 512, kind: 'idle_ttl' })
    expect(preview.recordFirstSeenStep(clone, 8, 1)).toBe(2)

    preview.latchBudget(clone, 128, 1)
    preview.latchSnip(clone, 'superseded', 1)
    const candidate = preview.storeExternal('speculative output')
    expect(observations.has(candidate)).toBe(false)
    expect(observations.getLatchedBudget(result, 1)).toBe(512)
    expect(observations.getLatchedSnip(result, 1)).toBeUndefined()
  })

  it('user marks, unmarks, forks, and clears applied fold keys when projecting, then fold latches stay isolated', () => {
    const observations = new TurnObservations()

    // First application returns true; repeated application returns false.
    expect(observations.markFoldApplied('span-a')).toBe(true)
    expect(observations.markFoldApplied('span-a')).toBe(false)

    // forkForEstimate inherits existing keys without mutating the parent set.
    const preview = observations.forkForEstimate()
    expect(preview.markFoldApplied('span-a')).toBe(false)
    expect(preview.markFoldApplied('span-b')).toBe(true)
    expect(preview.markFoldApplied('span-b')).toBe(false)
    expect(observations.markFoldApplied('span-b')).toBe(true)
    expect(observations.markFoldApplied('span-b')).toBe(false)

    // unmarkFoldApplied clears only the targeted span key.
    observations.unmarkFoldApplied('span-a')
    expect(observations.markFoldApplied('span-a')).toBe(true)
    expect(observations.markFoldApplied('span-b')).toBe(false)

    // clear() resets all applied fold keys.
    observations.clear()
    expect(observations.markFoldApplied('span-a')).toBe(true)
    expect(observations.markFoldApplied('span-b')).toBe(true)

    // pruneRetaining() also resets applied fold keys across compaction boundaries.
    observations.pruneRetaining(new Set())
    expect(observations.markFoldApplied('span-a')).toBe(true)
    expect(observations.markFoldApplied('span-b')).toBe(true)
  })

  it('user queries a backing store without retrieval methods when handles live on disk, then fallback helpers resolve them', () => {
    const blobs = new Map<string, string>()
    const minimalStore: ObservationBackingStore = {
      get: (handle) => blobs.get(handle),
      has: (handle) => blobs.has(handle),
      put: (handle, text) => {
        if (!blobs.has(handle)) blobs.set(handle, text)
      }
    }
    const writer = new TurnObservations(minimalStore)
    const handle = writer.storeExternal('line one\nneedle hit\nline three\n', { toolName: 'Bash' })

    const reader = new TurnObservations(minimalStore)
    expect(reader.search('needle', { handle })).toMatchObject([
      { handle, toolName: null, startLine: 2, endLine: 2, score: 2 }
    ])
    expect(reader.readLines(handle, 2, 3)).toEqual({
      text: 'needle hit\nline three',
      totalLines: 3,
      startLine: 2,
      endLine: 3
    })
    expect(reader.searchRegex(handle, 'hit$')).toEqual([{ line: 2, text: 'needle hit' }])
  })
})

describe('shared observation retrieval helpers', () => {
  it('user searches observation entries when querying Unicode tokens or multi-line spans, then hits are scored, filtered, and clamped', () => {
    const entries: Array<readonly [string, string, string | null]> = [
      ['h-b', 'café error café\nother line\n', 'Bash'],
      ['h-a', 'café error\nplain line\n', 'Read'],
      ['h-win', 'intro\ncafé token\nmiddle\nerror detail\ntail\n', null]
    ]

    expect(searchObservationEntries(entries, '!!!   ---')).toEqual([])

    const hits = searchObservationEntries(entries, 'CAFÉ !!! error')
    expect(hits).toEqual([
      {
        handle: 'h-b',
        toolName: 'Bash',
        startLine: 1,
        endLine: 1,
        snippet: 'café error café',
        score: 4
      },
      {
        handle: 'h-a',
        toolName: 'Read',
        startLine: 1,
        endLine: 1,
        snippet: 'café error',
        score: 3
      },
      {
        handle: 'h-win',
        toolName: null,
        startLine: 1,
        endLine: 4,
        snippet: 'intro café token middle error detail',
        score: 1
      }
    ])

    expect(searchObservationEntries(entries, 'café error', { handle: 'h-win' })).toEqual([hits[2]])
    expect(searchObservationEntries(entries, 'café error', { limit: 0 })).toEqual([hits[0]])
    expect(searchObservationEntries(entries, 'café error', { limit: Number.NaN })).toHaveLength(3)

    const manyLines = Array.from({ length: 120 }, (_, i) => `match-${i}`).join('\n')
    expect(
      searchObservationEntries([['h-many', manyLines, 'Bash']], 'match', { limit: 500 })
    ).toHaveLength(100)
    expect(
      searchObservationEntries([['h-many', manyLines, 'Bash']], 'match', {
        limit: Number.POSITIVE_INFINITY
      })
    ).toHaveLength(10)
  })

  it('user reads observation line slices when bounds are empty, inverted, fractional, or out of range, then ranges clamp cleanly', () => {
    expect(readObservationLines('', 1, 5)).toEqual({
      text: '',
      totalLines: 0,
      startLine: 1,
      endLine: 0
    })
    expect(readObservationLines('a\nb\nc\n', -2, 2.9)).toEqual({
      text: 'a\nb',
      totalLines: 3,
      startLine: 1,
      endLine: 2
    })
    expect(readObservationLines('a\nb\nc\n', 4, 10)).toEqual({
      text: '',
      totalLines: 3,
      startLine: 4,
      endLine: 3
    })
    expect(readObservationLines('a\nb\nc\n', 3, 2)).toEqual({
      text: '',
      totalLines: 3,
      startLine: 3,
      endLine: 2
    })
  })

  it('user searches observation text by regex when maxMatches is omitted, custom, zero, or non-finite, then match counts obey bounds', () => {
    const text = Array.from({ length: 60 }, (_, i) => `err-${i + 1}`).join('\n') + '\n'
    expect(searchObservationRegex(text, '^err-\\d+$')).toHaveLength(50)
    expect(searchObservationRegex(text, '^err-\\d+$', Number.NaN)).toHaveLength(50)
    expect(searchObservationRegex(text, '^err-\\d+$', 2.8)).toEqual([
      { line: 1, text: 'err-1' },
      { line: 2, text: 'err-2' }
    ])
    expect(searchObservationRegex(text, '^err-\\d+$', 0)).toEqual([])
  })
})
