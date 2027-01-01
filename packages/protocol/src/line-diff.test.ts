import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_MYERS_DISTANCE,
  diffLineArrays,
  diffLineSlice,
  formatUnifiedHunk,
  type LineDiffOp
} from './line-diff'

function reconstructAfter(
  before: readonly string[],
  prefixCount: number,
  suffixCount: number,
  ops: readonly LineDiffOp[]
): string[] {
  const result: string[] = before.slice(0, prefixCount)
  for (const op of ops) {
    if (op.kind === 'equal' || op.kind === 'add') {
      result.push(op.line)
    }
  }
  if (suffixCount > 0) {
    result.push(...before.slice(before.length - suffixCount))
  }
  return result
}

describe('line-diff Myers kernel and unified hunk formatter', () => {
  it('user diffs identical and empty line arrays when comparing revisions, then trivial cases stay exact', () => {
    expect(DEFAULT_MAX_MYERS_DISTANCE).toBe(2_000)
    expect(diffLineSlice([], [])).toEqual([])
    expect(diffLineArrays([], [])).toEqual({ prefixCount: 0, suffixCount: 0, ops: [] })
    expect(diffLineArrays(['a', 'b'], ['a', 'b'])).toEqual({
      prefixCount: 2,
      suffixCount: 0,
      ops: []
    })

    expect(diffLineSlice([], ['x', 'y'], 3, 5)).toEqual([
      { kind: 'add', line: 'x', oldLine: 3, newLine: 6 },
      { kind: 'add', line: 'y', oldLine: 3, newLine: 7 }
    ])
    expect(diffLineSlice(['x', 'y'], [], 3, 5)).toEqual([
      { kind: 'remove', line: 'x', oldLine: 4, newLine: 5 },
      { kind: 'remove', line: 'y', oldLine: 5, newLine: 5 }
    ])
  })

  it('user diffs modified arrays when trimming common edges, then Myers produces minimal edits with 1-based line numbers', () => {
    const before = ['keep-1', 'old-a', 'keep-mid', 'old-b', 'keep-end']
    const after = ['keep-1', 'new-a', 'keep-mid', 'new-b', 'new-c', 'keep-end']
    const trimmed = diffLineArrays(before, after)

    expect(trimmed.prefixCount).toBe(1)
    expect(trimmed.suffixCount).toBe(1)
    expect(trimmed.ops).toEqual([
      { kind: 'remove', line: 'old-a', oldLine: 2, newLine: 1 },
      { kind: 'add', line: 'new-a', oldLine: 2, newLine: 2 },
      { kind: 'equal', line: 'keep-mid', oldLine: 3, newLine: 3 },
      { kind: 'remove', line: 'old-b', oldLine: 4, newLine: 3 },
      { kind: 'add', line: 'new-b', oldLine: 4, newLine: 4 },
      { kind: 'add', line: 'new-c', oldLine: 4, newLine: 5 }
    ])
    expect(reconstructAfter(before, trimmed.prefixCount, trimmed.suffixCount, trimmed.ops)).toEqual(
      after
    )
  })

  it('user exceeds maxDistance when diffing large rewrites, then linear and null fallback modes behave as configured', () => {
    const before = ['a1', 'a2', 'a3', 'a4']
    const after = ['b1', 'b2', 'b3', 'b4']

    const nullResult = diffLineSlice(before, after, 0, 0, {
      maxDistance: 2,
      onDistanceExceeded: 'null'
    })
    expect(nullResult).toBeNull()

    const trimmedNull = diffLineArrays(['same', ...before, 'tail'], ['same', ...after, 'tail'], {
      maxDistance: 2,
      onDistanceExceeded: 'null'
    })
    expect(trimmedNull).toEqual({ prefixCount: 1, suffixCount: 1, ops: null })

    const linearResult = diffLineSlice(before, after, 10, 20, {
      maxDistance: 2,
      onDistanceExceeded: 'linear'
    })
    expect(linearResult).toHaveLength(8)
    expect(linearResult.slice(0, 4).every((op) => op.kind === 'remove')).toBe(true)
    expect(linearResult.slice(4).every((op) => op.kind === 'add')).toBe(true)
    expect(linearResult[0]).toEqual({ kind: 'remove', line: 'a1', oldLine: 11, newLine: 20 })
    expect(linearResult[4]).toEqual({ kind: 'add', line: 'b1', oldLine: 14, newLine: 21 })
  })

  it('user formats unified hunks when rendering diffs, then standard and spaced styles match exact headers and prefixes', () => {
    const ops: LineDiffOp[] = [
      { kind: 'equal', line: 'const a = 1', oldLine: 4, newLine: 4 },
      { kind: 'remove', line: 'const b = 2', oldLine: 5, newLine: 4 },
      { kind: 'add', line: 'const b = 3', oldLine: 5, newLine: 5 },
      { kind: 'add', line: 'const c = 4', oldLine: 5, newLine: 6 },
      { kind: 'equal', line: 'return a + b', oldLine: 6, newLine: 7 }
    ]

    expect(formatUnifiedHunk(ops)).toBe(
      [
        '@@ -4,3 +4,4 @@',
        ' const a = 1',
        '-const b = 2',
        '+const b = 3',
        '+const c = 4',
        ' return a + b'
      ].join('\n')
    )

    expect(formatUnifiedHunk(ops, 'spaced')).toBe(
      [
        '@@ -4,3 +4,4 @@',
        '  const a = 1',
        '- const b = 2',
        '+ const b = 3',
        '+ const c = 4',
        '  return a + b'
      ].join('\n')
    )

    // Pure insertion hunk computes oldCount=0 using first op's oldLine.
    const pureInsert: LineDiffOp[] = [{ kind: 'add', line: 'inserted', oldLine: 2, newLine: 3 }]
    expect(formatUnifiedHunk(pureInsert)).toBe('@@ -2,0 +3,1 @@\n+inserted')
  })
})
