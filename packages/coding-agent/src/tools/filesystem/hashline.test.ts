import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { MAX_WRITE_BYTES, registerTool } from '../contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import {
  HASHLINE_ALPHABET,
  HashlineMismatchError,
  applyHashlineEdits,
  computeLineHash,
  createHashlineEditTool,
  formatHashlineContent,
  parseHashlineAnchor,
  type HashlineEditOp
} from './hashline'

function anchorFor(lines: readonly string[], lineNumber: number): string {
  return `${lineNumber}#${computeLineHash(lines[lineNumber - 1], lineNumber)}`
}

function captureHashlineMismatch(
  source: string,
  edits: readonly HashlineEditOp[]
): HashlineMismatchError {
  try {
    applyHashlineEdits(source, edits)
  } catch (error) {
    if (error instanceof HashlineMismatchError) return error
    throw error
  }
  throw new Error('Expected HashlineMismatchError to be thrown')
}

describe('hashline v2', () => {
  afterEach(() => removeTemporaryPaths())

  it('user formats content with hashline when lines include repeated braces and blanks, then tags use the alphabet and disambiguate', () => {
    const content = [
      'function run() {',
      '  if (ready) {',
      '    return 1',
      '  }',
      '',
      '  if (done) {',
      '    return 2',
      '  }',
      '',
      '}'
    ].join('\n')

    const formatted = formatHashlineContent(content)
    const rows = formatted.split('\n')
    expect(rows).toHaveLength(10)

    const alphabetPattern = new RegExp(`^\\d+#[${HASHLINE_ALPHABET}]{2}:`)
    for (const row of rows) {
      expect(row).toMatch(alphabetPattern)
    }

    // Significant lines hash whitespace-stripped content deterministically.
    expect(computeLineHash('  return value  ', 1)).toBe(computeLineHash('returnvalue', 99))

    // Punctuation-only and blank lines mix line numbers so repeated lines disambiguate.
    const braceHashes = new Set(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((lineNo) => computeLineHash('}', lineNo))
    )
    const blankHashes = new Set(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((lineNo) => computeLineHash('', lineNo))
    )
    expect(braceHashes.size).toBeGreaterThan(5)
    expect(blankHashes.size).toBeGreaterThan(5)

    // Custom startLine offsets displayed line numbers and omits phantom trailing empty lines.
    const offsetFormatted = formatHashlineContent('\uFEFFalpha\r\nbeta\r\n', 12)
    expect(offsetFormatted.split('\n')).toEqual([
      `12#${computeLineHash('alpha', 12)}:alpha`,
      `13#${computeLineHash('beta', 13)}:beta`
    ])
  })

  it('user parses valid and suffixed hashline anchors when editing, then valid forms normalize and malformed anchors reject', () => {
    expect(parseHashlineAnchor('12#ZP')).toEqual({ line: 12, hash: 'ZP' })
    expect(parseHashlineAnchor('  7#qm  ')).toEqual({ line: 7, hash: 'QM' })
    expect(parseHashlineAnchor('12#ZP:  return value')).toEqual({ line: 12, hash: 'ZP' })

    expect(() => parseHashlineAnchor('0#ZP')).toThrow(/Invalid hashline anchor/)
    expect(() => parseHashlineAnchor('-3#ZP')).toThrow(/Invalid hashline anchor/)
    expect(() => parseHashlineAnchor('12#AA')).toThrow(/Invalid hashline anchor/)
    expect(() => parseHashlineAnchor('12#Z')).toThrow(/Invalid hashline anchor/)
    expect(() => parseHashlineAnchor('12#ZPQ')).toThrow(/Invalid hashline anchor/)
    expect(() => parseHashlineAnchor('not-an-anchor')).toThrow(/Invalid hashline anchor/)
  })

  it('user applies single replace, range replace, append, and prepend ops when anchors match, then lines update accurately', () => {
    const lines = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']
    const source = `${lines.join('\n')}\n`

    const single = applyHashlineEdits(source, [
      { op: 'replace', start: anchorFor(lines, 2), lines: ['line 2 updated'] }
    ])
    expect(single.content).toBe('line 1\nline 2 updated\nline 3\nline 4\nline 5\n')

    const range = applyHashlineEdits(source, [
      {
        op: 'replace',
        start: `${anchorFor(lines, 2)}:line 2`,
        end: `${anchorFor(lines, 4)}:line 4`,
        lines: ['merged middle']
      }
    ])
    expect(range.content).toBe('line 1\nmerged middle\nline 5\n')

    const appended = applyHashlineEdits(source, [
      { op: 'append', after: anchorFor(lines, 3), lines: ['after 3a', 'after 3b'] }
    ])
    expect(appended.content).toBe('line 1\nline 2\nline 3\nafter 3a\nafter 3b\nline 4\nline 5\n')

    const prepended = applyHashlineEdits(source, [
      { op: 'prepend', before: anchorFor(lines, 1), lines: ['header'] }
    ])
    expect(prepended.content).toBe('header\nline 1\nline 2\nline 3\nline 4\nline 5\n')
  })

  it('user passes null or empty lines to replace when deleting lines, then the targeted line or range is removed', () => {
    const lines = ['alpha', 'beta', 'gamma', 'delta']
    const source = `${lines.join('\n')}\n`

    const deleteSingle = applyHashlineEdits(source, [
      { op: 'replace', start: anchorFor(lines, 2), lines: null }
    ])
    expect(deleteSingle.content).toBe('alpha\ngamma\ndelta\n')

    const deleteRange = applyHashlineEdits(source, [
      { op: 'replace', start: anchorFor(lines, 2), end: anchorFor(lines, 3), lines: [] }
    ])
    expect(deleteRange.content).toBe('alpha\ndelta\n')

    const deleteAll = applyHashlineEdits(source, [
      { op: 'replace', start: anchorFor(lines, 1), end: anchorFor(lines, 4), lines: null }
    ])
    expect(deleteAll.content).toBe('')
  })

  it('user submits multiple unsorted non-overlapping edits when editing one file, then bottom-up application updates every target', () => {
    const lines = ['one', 'two', 'three', 'four', 'five', 'six']
    const source = `${lines.join('\n')}\n`

    const result = applyHashlineEdits(source, [
      { op: 'prepend', before: anchorFor(lines, 1), lines: ['zero'] },
      { op: 'replace', start: anchorFor(lines, 5), end: anchorFor(lines, 6), lines: ['FIVE-SIX'] },
      { op: 'append', after: anchorFor(lines, 1), lines: ['one-point-five'] },
      { op: 'replace', start: anchorFor(lines, 3), lines: null }
    ])

    expect(result.editsApplied).toBe(4)
    expect(result.content).toBe(
      ['zero', 'one', 'one-point-five', 'two', 'four', 'FIVE-SIX'].join('\n') + '\n'
    )
  })

  it('user submits stale or out-of-bounds anchors when applying edits, then HashlineMismatchError renders a live window without mutating', () => {
    const lines = [
      'const a = 1',
      'const b = 2',
      'const c = 3',
      'const d = 4',
      'const e = 5',
      'const f = 6',
      'const g = 7',
      'const h = 8',
      'const i = 9'
    ]
    const source = `${lines.join('\n')}\n`
    const wrongHash2 = computeLineHash(lines[1], 2) === 'ZZ' ? 'PP' : 'ZZ'
    const wrongHash8 = computeLineHash(lines[7], 8) === 'MM' ? 'QQ' : 'MM'

    const error = captureHashlineMismatch(source, [
      { op: 'replace', start: `2#${wrongHash2}`, lines: ['const b = 20'] },
      { op: 'append', after: `8#${wrongHash8}`, lines: ['const afterH = 0'] },
      { op: 'prepend', before: '99#ZP', lines: ['oob'] }
    ])

    expect(error.mismatches).toHaveLength(3)
    expect(error.mismatches[0]).toMatchObject({
      editIndex: 0,
      line: 2,
      expectedHash: wrongHash2,
      actualHash: computeLineHash(lines[1], 2)
    })
    expect(error.mismatches[2]).toMatchObject({
      editIndex: 2,
      line: 99,
      actualHash: null
    })

    // Verifies ±2 window markers around mismatched lines and disjoint window separator.
    expect(error.message).toContain(`    1#${computeLineHash(lines[0], 1)}:const a = 1`)
    expect(error.message).toContain(`>>> 2#${computeLineHash(lines[1], 2)}:const b = 2`)
    expect(error.message).toContain(`    4#${computeLineHash(lines[3], 4)}:const d = 4`)
    expect(error.message).toContain('...')
    expect(error.message).toContain(`>>> 8#${computeLineHash(lines[7], 8)}:const h = 8`)
    expect(error.message).toContain('out of bounds (file has 9 line(s))')

    const emptyError = captureHashlineMismatch('', [
      { op: 'replace', start: '1#ZP', lines: ['first'] }
    ])
    expect(emptyError.mismatches).toHaveLength(1)
    expect(emptyError.message).toContain('The file is currently empty.')
  })

  it('user submits overlapping or conflicting hashline edits when applying changes, then validation rejects before mutating', () => {
    const lines = ['a', 'b', 'c', 'd', 'e']
    const source = `${lines.join('\n')}\n`

    // Overlapping replace ranges.
    expect(() =>
      applyHashlineEdits(source, [
        { op: 'replace', start: anchorFor(lines, 1), end: anchorFor(lines, 3), lines: ['x'] },
        { op: 'replace', start: anchorFor(lines, 3), end: anchorFor(lines, 4), lines: ['y'] }
      ])
    ).toThrow(/Conflicting hashline edits.*overlaps/)

    // Append after line 2 and prepend before line 3 target the same boundary.
    expect(() =>
      applyHashlineEdits(source, [
        { op: 'append', after: anchorFor(lines, 2), lines: ['mid-1'] },
        { op: 'prepend', before: anchorFor(lines, 3), lines: ['mid-2'] }
      ])
    ).toThrow(/Conflicting hashline edits.*same insertion boundary/)

    // Insertion anchored to a line inside a replaced range.
    expect(() =>
      applyHashlineEdits(source, [
        { op: 'replace', start: anchorFor(lines, 2), end: anchorFor(lines, 4), lines: ['block'] },
        { op: 'append', after: anchorFor(lines, 3), lines: ['inside'] }
      ])
    ).toThrow(/Conflicting hashline edits.*targets a line inside/)

    // Reversed replace range (end < start).
    expect(() =>
      applyHashlineEdits(source, [
        { op: 'replace', start: anchorFor(lines, 4), end: anchorFor(lines, 2), lines: ['bad'] }
      ])
    ).toThrow(/replace end line 2 is before start line 4/)
  })

  it('user repeats an identical edit in one batch when applying changes, then exact duplicates deduplicate cleanly', () => {
    const lines = ['first', 'second', 'third']
    const source = `${lines.join('\n')}\n`
    const anchor2 = anchorFor(lines, 2)

    const result = applyHashlineEdits(source, [
      { op: 'replace', start: anchor2, lines: ['SECOND'] },
      { op: 'replace', start: anchor2, end: anchor2, lines: ['SECOND'] }
    ])

    expect(result.editsApplied).toBe(1)
    expect(result.deduplicatedEdits).toBe(1)
    expect(result.content).toBe('first\nSECOND\nthird\n')
  })

  it('user edits files with BOM, CRLF, or missing trailing newline when applying hashline edits, then original formatting is preserved', () => {
    const crlfLines = ['alpha', 'beta', 'gamma']
    const bomCrlf = `\uFEFF${crlfLines.join('\r\n')}\r\n`

    const updatedCrlf = applyHashlineEdits(bomCrlf, [
      { op: 'replace', start: anchorFor(crlfLines, 2), lines: ['BETA'] }
    ])
    expect(updatedCrlf.content).toBe('\uFEFFalpha\r\nBETA\r\ngamma\r\n')

    const noTrailing = 'one\ntwo'
    const updatedNoTrailing = applyHashlineEdits(noTrailing, [
      { op: 'append', after: anchorFor(['one', 'two'], 2), lines: ['three'] }
    ])
    expect(updatedNoTrailing.content).toBe('one\ntwo\nthree')
  })

  it('user supplies escaped leading tabs for a tab-indented file when applying edits, then leading tabs self-heal without touching literals', () => {
    const tabLines = ['func main() {', '\tname := "a\\tb"', '\treturn', '}']
    const tabSource = `${tabLines.join('\n')}\n`

    const healed = applyHashlineEdits(tabSource, [
      {
        op: 'replace',
        start: anchorFor(tabLines, 2),
        lines: ['\\tname := "x\\ty"', '\\t\\tfmt.Println(name)']
      }
    ])

    expect(healed.autocorrections).toBe(2)
    expect(healed.content).toBe(
      ['func main() {', '\tname := "x\\ty"', '\t\tfmt.Println(name)', '\treturn', '}'].join('\n') +
        '\n'
    )

    // Space-indented lines must NOT rewrite literal \t sequences.
    const spaceLines = ['const a = 1', '  const b = 2']
    const spaceSource = `${spaceLines.join('\n')}\n`
    const untouched = applyHashlineEdits(spaceSource, [
      { op: 'replace', start: anchorFor(spaceLines, 2), lines: ['\\tliteral'] }
    ])
    expect(untouched.autocorrections).toBe(0)
    expect(untouched.content).toBe('const a = 1\n\\tliteral\n')
  })

  it('user echoes surviving boundary lines around a replace range when editing, then unambiguous echoes are stripped safely', () => {
    const lines = [
      'export function calc(x: number) {',
      '  const a = x + 1',
      '  const b = a * 2',
      '  return b',
      '}'
    ]
    const source = `${lines.join('\n')}\n`

    // Model accidentally echoes line 1 before and line 4 after replacing lines 2..3.
    const stripped = applyHashlineEdits(source, [
      {
        op: 'replace',
        start: anchorFor(lines, 2),
        end: anchorFor(lines, 3),
        lines: [
          'export function calc(x: number) {',
          '  const a = x + 10',
          '  const b = a * 3',
          '  return b'
        ]
      }
    ])
    expect(stripped.autocorrections).toBe(2)
    expect(stripped.content).toBe(
      [
        'export function calc(x: number) {',
        '  const a = x + 10',
        '  const b = a * 3',
        '  return b',
        '}'
      ].join('\n') + '\n'
    )

    // Non-alphanumeric boundary lines like `}` or blank lines are never stripped.
    const braceLines = ['function outer() {', '  if (a) {', '    work()', '  }', '}']
    const braceSource = `${braceLines.join('\n')}\n`
    const keepBraces = applyHashlineEdits(braceSource, [
      {
        op: 'replace',
        start: anchorFor(braceLines, 3),
        end: anchorFor(braceLines, 4),
        lines: ['    if (b) {', '      more()', '    }', '  }']
      }
    ])
    expect(keepBraces.autocorrections).toBe(0)
    expect(keepBraces.content).toBe(
      [
        'function outer() {',
        '  if (a) {',
        '    if (b) {',
        '      more()',
        '    }',
        '  }',
        '}'
      ].join('\n') + '\n'
    )
  })

  it('user submits a hashline edit that produces identical content when applying changes, then the operation rejects as a no-op', () => {
    const lines = ['const x = 1', 'const y = 2']
    const source = `${lines.join('\n')}\n`

    expect(() =>
      applyHashlineEdits(source, [
        { op: 'replace', start: anchorFor(lines, 1), lines: ['const x = 1'] }
      ])
    ).toThrow(/produced no change/)
  })

  it('user runs createHashlineEditTool on workspace files when editing, then diffs stream and post-write syntax errors surface inline', async () => {
    const cwd = await createTemporaryWorkspace('mico-hashline-tool-')
    const target = join(cwd, 'math.ts')
    const initialLines = [
      'export function add(a: number, b: number): number {',
      '  return a + b',
      '}'
    ]
    await writeFile(target, `${initialLines.join('\n')}\n`, 'utf8')

    const tool = createHashlineEditTool()
    const registered = registerTool(tool)
    expect(registered.definition.name).toBe('HashlineEdit')
    expect(registered.definition.inputSchema).toHaveProperty('type', 'object')

    const deltas: Array<{ stream: string; delta: string }> = []
    const context = {
      cwd,
      toolCallId: 'hl-1',
      signal: new AbortController().signal,
      onOutputDelta: (delta: { stream: string; delta: string }) => deltas.push(delta)
    }

    const prepared = await registered.prepare(
      {
        file_path: 'math.ts',
        edits: [
          {
            op: 'replace',
            start: anchorFor(initialLines, 2),
            lines: ['  const sum = a + b', '  return sum']
          }
        ]
      },
      context
    )
    expect(prepared.operation).toEqual({
      kind: 'file-write',
      path: 'math.ts',
      allowMissing: false
    })

    const result = await prepared.execute()
    expect(result.output).toContain('Successfully applied 1 hashline edit(s) in math.ts.')
    expect(result.details).toMatchObject({
      path: 'math.ts',
      editsApplied: 1,
      firstChangedLine: 2,
      addedLines: 2,
      removedLines: 1
    })
    expect(deltas).toHaveLength(1)
    expect(deltas[0].stream).toBe('preview')
    await expect(readFile(target, 'utf8')).resolves.toBe(
      [
        'export function add(a: number, b: number): number {',
        '  const sum = a + b',
        '  return sum',
        '}'
      ].join('\n') + '\n'
    )

    // Introducing a syntax error surfaces the diagnostic inline in the tool result.
    const nextLines = [
      'export function add(a: number, b: number): number {',
      '  const sum = a + b',
      '  return sum',
      '}'
    ]
    const broken = await tool.execute(
      {
        file_path: 'math.ts',
        edits: [{ op: 'replace', start: anchorFor(nextLines, 2), lines: ['  const sum = a + )'] }]
      },
      context
    )
    expect(broken.output).toContain('[Syntax error detected in math.ts]')
    expect(broken.details).toMatchObject({
      path: 'math.ts',
      syntaxError: expect.any(String)
    })
  })

  it('user violates workspace, size, or anchor validation guards when calling HashlineEdit, then execution fails closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-hashline-guard-')
    await writeFile(join(cwd, 'ok.txt'), 'hello\n', 'utf8')
    const context = { cwd, toolCallId: 'hl-guard', signal: new AbortController().signal }

    // Invalid anchor syntax fails during prepare/validateInput.
    const registered = registerTool(createHashlineEditTool())
    await expect(
      registered.prepare(
        { file_path: 'ok.txt', edits: [{ op: 'replace', start: 'bad', lines: ['x'] }] },
        context
      )
    ).rejects.toThrow(/Invalid hashline anchor/)

    // Path outside workspace is blocked by resolveWorkspacePath.
    await expect(
      createHashlineEditTool().execute(
        { file_path: '../escape.txt', edits: [{ op: 'replace', start: '1#ZP', lines: ['x'] }] },
        context
      )
    ).rejects.toThrow(/outside|workspace|escapes/i)

    // Files exceeding MAX_WRITE_BYTES reject cleanly via custom operations boundary.
    const oversizedTool = createHashlineEditTool({
      operations: {
        readFile: async () => 'a'.repeat(MAX_WRITE_BYTES + 1),
        writeFile: async () => {}
      }
    })
    await expect(
      oversizedTool.execute(
        { file_path: 'ok.txt', edits: [{ op: 'replace', start: '1#ZP', lines: ['x'] }] },
        context
      )
    ).rejects.toThrow(/HashlineEdit size limit/)

    await expect(
      createHashlineEditTool().execute(
        {
          file_path: 'ok.txt',
          edits: [
            { op: 'append', after: anchorFor(['hello'], 1), lines: ['x'.repeat(MAX_WRITE_BYTES)] }
          ]
        },
        context
      )
    ).rejects.toThrow(/HashlineEdit size limit/)
    expect(await readFile(join(cwd, 'ok.txt'), 'utf8')).toBe('hello\n')
  })
})
