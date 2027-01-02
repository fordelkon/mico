import { describe, expect, it } from 'vitest'
import type { EvalScenario } from '../contracts'
import { extractFileHunks, revertSingleHunk } from './patch-analysis'
import { measureCodeNecessity } from './patch-minimality'

const tinyMathScenario: EvalScenario = {
  id: 'dra-tiny-math',
  title: 'Tiny deterministic math fixture for DRA patch minimality',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt: 'Fix add(a, b) in src/math.mjs so it adds instead of subtracting.',
  files: {
    'package.json': '{"name":"dra-tiny","type":"module"}\n',
    'src/math.mjs': [
      'export function add(a, b) {',
      '  return a - b',
      '}',
      '',
      'export function identity(value) {',
      '  return value',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { add } from "../src/math.mjs"',
      'test("adds positive numbers", () => assert.equal(add(2, 3), 5))',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { add, identity } from "../src/math.mjs"',
      'test("adds negative numbers and keeps identity", () => {',
      '  assert.equal(add(-4, 1), -3)',
      '  assert.equal(identity("ok"), "ok")',
      '})',
      ''
    ].join('\n')
  }
}

describe('patch-minimality', () => {
  it('user extracts and reverts individual hunks when a file has multiple edits, then only targeted hunks revert with line endings intact', () => {
    const base = `${['line1', 'old-a', 'mid1', 'mid2', 'old-b', 'tail'].join('\r\n')}\r\n`
    const current = [
      'line1',
      'new-a1',
      'new-a2',
      'mid1',
      'mid2',
      'new-b',
      'tail',
      'extra-eof'
    ].join('\r\n')

    const hunks = extractFileHunks('src/sample.mjs', base, current)
    expect(hunks).toHaveLength(3)
    expect(hunks[0]?.kind).toBe('modify')
    expect(hunks[0]?.removedLines).toEqual(['old-a'])
    expect(hunks[0]?.addedLines).toEqual(['new-a1', 'new-a2'])
    expect(hunks[1]?.removedLines).toEqual(['old-b'])
    expect(hunks[1]?.addedLines).toEqual(['new-b'])

    const withoutFirst = revertSingleHunk(base, current, hunks[0])
    expect(withoutFirst).toBe(
      ['line1', 'old-a', 'mid1', 'mid2', 'new-b', 'tail', 'extra-eof'].join('\r\n')
    )

    const withoutSecond = revertSingleHunk(base, current, hunks[1])
    expect(withoutSecond).toBe(
      ['line1', 'new-a1', 'new-a2', 'mid1', 'mid2', 'old-b', 'tail', 'extra-eof'].join('\r\n')
    )

    expect(extractFileHunks('src/same.mjs', base, base)).toEqual([])

    const addedFileHunks = extractFileHunks('src/new.mjs', undefined, 'export const v = 1\n')
    expect(addedFileHunks).toHaveLength(1)
    expect(addedFileHunks[0]?.kind).toBe('add-file')
    expect(revertSingleHunk(undefined, 'export const v = 1\n', addedFileHunks[0])).toBe('')

    const deletedFileHunks = extractFileHunks('src/gone.mjs', 'export const old = 1\n', undefined)
    expect(deletedFileHunks).toHaveLength(1)
    expect(deletedFileHunks[0]?.kind).toBe('delete-file')
    expect(revertSingleHunk('export const old = 1\n', undefined, deletedFileHunks[0])).toBe(
      'export const old = 1\n'
    )
  })

  it('user measures code necessity when a patch mixes a real fix with over-edits, then default grader isolates and prunes only over-edits', async () => {
    const baseMath = tinyMathScenario.files['src/math.mjs']
    const overEditedMath = [
      'export function add(a, b) {',
      '  return a + b',
      '}',
      '',
      'export function identity(value) {',
      '  return value',
      '}',
      '',
      'export function unusedOverEditHelper(x) {',
      '  return x * 2',
      '}',
      ''
    ].join('\n')

    const baseFiles = new Map<string, string>([['src/math.mjs', baseMath]])
    const currentFiles = new Map<string, string>([
      ['src/math.mjs', overEditedMath],
      ['src/extra-unused.mjs', 'export const UNUSED = 42\n']
    ])

    const result = await measureCodeNecessity({
      scenario: tinyMathScenario,
      baseFiles,
      currentFiles
    })

    expect(result.baselinePassed).toBe(true)
    expect(result.totalHunks).toBe(3)
    expect(result.testedHunks).toBe(3)
    expect(result.necessaryHunks).toBe(1)
    expect(result.unnecessaryHunks).toBe(2)
    expect(result.unnecessaryPatchRatio).toBeCloseTo(2 / 3, 6)
    expect(result.prunedStillPasses).toBe(true)
    expect(result.prunedFiles.has('src/extra-unused.mjs')).toBe(false)
    expect(result.prunedFiles.get('src/math.mjs')).toBe(
      [
        'export function add(a, b) {',
        '  return a + b',
        '}',
        '',
        'export function identity(value) {',
        '  return value',
        '}',
        ''
      ].join('\n')
    )
    expect(result.hunks.find((h) => h.relPath === 'src/extra-unused.mjs')?.necessary).toBe(false)
    expect(
      result.hunks.filter((h) => h.relPath === 'src/math.mjs').map((h) => h.necessary)
    ).toEqual([true, false])
  }, 20_000)

  it('user measures code necessity when the baseline patch fails tests, then analyzer returns null ratio without running hunk ablations', async () => {
    const baseFiles = new Map<string, string>([
      ['src/math.mjs', tinyMathScenario.files['src/math.mjs']]
    ])
    const brokenCurrent = new Map<string, string>([
      ['src/math.mjs', 'export function add(a, b) {\n  return a * b\n}\n']
    ])

    let gradeCalls = 0
    const result = await measureCodeNecessity({
      scenario: tinyMathScenario,
      baseFiles,
      currentFiles: brokenCurrent,
      gradeFn: async () => {
        gradeCalls += 1
        return false
      }
    })

    expect(gradeCalls).toBe(1)
    expect(result.baselinePassed).toBe(false)
    expect(result.totalHunks).toBeGreaterThan(0)
    expect(result.testedHunks).toBe(0)
    expect(result.necessaryHunks).toBe(0)
    expect(result.unnecessaryHunks).toBe(0)
    expect(result.unnecessaryPatchRatio).toBeNull()
    expect(result.prunedStillPasses).toBe(false)
    expect(result.hunks.every((hunk) => !hunk.tested && hunk.necessary === null)).toBe(true)
  })

  it('user measures code necessity when two hunks compensate for each other, then joint pruning flags prunedStillPasses false', async () => {
    const baseFiles = new Map<string, string>([
      ['src/calc.mjs', 'const pathA = false\nconst sep = 1\nconst pathB = false\n']
    ])
    const currentFiles = new Map<string, string>([
      ['src/calc.mjs', 'const pathA = true\nconst sep = 1\nconst pathB = true\n']
    ])

    const result = await measureCodeNecessity({
      scenario: tinyMathScenario,
      baseFiles,
      currentFiles,
      gradeFn: async (candidate) => {
        const content = candidate.get('src/calc.mjs') ?? ''
        // Passes as long as AT LEAST ONE of pathA or pathB is true; fails if both revert to false.
        return content.includes('const pathA = true') || content.includes('const pathB = true')
      }
    })

    expect(result.baselinePassed).toBe(true)
    expect(result.totalHunks).toBe(2)
    expect(result.testedHunks).toBe(2)
    expect(result.necessaryHunks).toBe(0)
    expect(result.unnecessaryHunks).toBe(2)
    expect(result.unnecessaryPatchRatio).toBe(1)
    expect(result.prunedStillPasses).toBe(false)
    expect(result.prunedFiles.get('src/calc.mjs')).toBe(baseFiles.get('src/calc.mjs'))
  })

  it('user caps ablation with maxHunksToTest when a patch has more hunks than the cap, then untested hunks stay preserved', async () => {
    const baseFiles = new Map<string, string>([
      ['src/multi.mjs', 'const a = 0\nconst s1 = 1\nconst b = 0\nconst s2 = 2\nconst c = 0\n']
    ])
    const currentFiles = new Map<string, string>([
      ['src/multi.mjs', 'const a = 1\nconst s1 = 1\nconst b = 1\nconst s2 = 2\nconst c = 1\n']
    ])

    const result = await measureCodeNecessity({
      scenario: tinyMathScenario,
      baseFiles,
      currentFiles,
      maxHunksToTest: 1,
      gradeFn: async () => true
    })

    expect(result.baselinePassed).toBe(true)
    expect(result.totalHunks).toBe(3)
    expect(result.testedHunks).toBe(1)
    expect(result.unnecessaryHunks).toBe(1)
    expect(result.unnecessaryPatchRatio).toBe(1)
    expect(result.prunedStillPasses).toBe(true)
    expect(
      result.hunks.map((hunk) => ({ tested: hunk.tested, necessary: hunk.necessary }))
    ).toEqual([
      { tested: true, necessary: false },
      { tested: false, necessary: null },
      { tested: false, necessary: null }
    ])
    expect(result.prunedFiles.get('src/multi.mjs')).toBe(
      'const a = 0\nconst s1 = 1\nconst b = 1\nconst s2 = 2\nconst c = 1\n'
    )
  })
})
