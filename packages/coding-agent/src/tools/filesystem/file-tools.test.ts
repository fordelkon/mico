import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { registerTool } from '../contract/contract'
import { MAX_WRITE_BYTES } from '../contract/limits'
import { createEditTool, prepareEditArguments } from './edit-tool'
import { FileContentTracker, computeContentHash, shortContentHash } from './file-content-tracker'
import { createReadTool } from './read-tool'
import { createWriteTool } from './write-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

describe('workspace file tools', () => {
  afterEach(() => removeTemporaryPaths())

  async function createContext() {
    const cwd = await createTemporaryWorkspace('mico-file-tool-')
    return { cwd, toolCallId: 'file', signal: new AbortController().signal }
  }

  async function createStreamingContext() {
    const context = await createContext()
    const deltas: Array<{ stream: string; delta: string }> = []
    return {
      ...context,
      deltas,
      onOutputDelta: (delta: { stream: string; delta: string }) => deltas.push(delta)
    }
  }

  it('user reads a window when offset and limit are set, then it offers a continuation', async () => {
    const context = await createStreamingContext()
    await writeFile(join(context.cwd, 'a.txt'), 'one\ntwo\nthree\n')

    const result = await createReadTool().execute(
      { file_path: 'a.txt', offset: 2, limit: 1 },
      context
    )

    expect(result.output).toBe('two\n\n[More content available. Use offset=3.]')
    expect(context.deltas).toEqual([
      { stream: 'preview', delta: 'two\n\n[More content available. Use offset=3.]' }
    ])
  })

  it('user reads a large file when a line exceeds the page budget, then it continues on that line', async () => {
    const context = await createContext()
    const line = 'Ψ'.repeat(70_000)
    await writeFile(join(context.cwd, 'large.txt'), [line, line, 'final'].join('\n'))
    const tool = createReadTool()
    const first = await tool.execute({ file_path: 'large.txt' }, context)
    expect(first.output).toBe(line + '\n\n[More content available. Use offset=2.]')
    const second = await tool.execute({ file_path: 'large.txt', offset: 2 }, context)
    expect(second.output).toBe(line + '\nfinal')
  })

  it('user skips an oversized line when reading a log, then later lines stay accessible', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'log.txt'), 'Ψ'.repeat(150_000) + '\nfinal\n')
    const tool = createReadTool()
    await expect(tool.execute({ file_path: 'log.txt' }, context)).rejects.toThrow(
      /line 1.*offset=2/i
    )
    const tail = await tool.execute({ file_path: 'log.txt', offset: 2 }, context)
    expect(tail.output).toBe('final\n')
    const empty = await tool.execute({ file_path: 'log.txt', offset: 3 }, context)
    expect(empty.output).toBe('')
    await expect(tool.execute({ file_path: 'log.txt', offset: 4 }, context)).rejects.toThrow(
      /beyond the end/
    )
  })

  it('user edits a file when unrelated bytes are invalid UTF-8, then all bytes survive', async () => {
    const context = await createStreamingContext()
    const path = join(context.cwd, 'mixed.txt')
    const original = Buffer.concat([Buffer.from('before\n'), Buffer.from([0xff])])
    await writeFile(path, original)

    await expect(
      createEditTool().execute(
        { file_path: 'mixed.txt', old_string: 'before', new_string: 'after' },
        context
      )
    ).rejects.toThrow(/UTF-8/)
    expect(context.deltas).toEqual([])
    expect(await readFile(path)).toEqual(original)
  })

  it('user replaces all matches when UTF-8 output exceeds the limit, then no change is previewed or written', async () => {
    const context = await createStreamingContext()
    const path = join(context.cwd, 'repeat.txt')
    const original = 'x'.repeat(1024)
    await writeFile(path, original)
    await expect(
      createEditTool().execute(
        {
          file_path: 'repeat.txt',
          old_string: 'x',
          new_string: '世'.repeat(342),
          replace_all: true
        },
        context
      )
    ).rejects.toThrow(/size limit/)
    expect(context.deltas).toEqual([])
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  it('user edits at the byte limit when a file has BOM and CRLF, then one extra byte is refused', async () => {
    const context = await createContext()
    const path = join(context.cwd, 'limit.txt')
    const prefix = '\uFEFFa\r\n'
    const original = prefix + 'x'.repeat(MAX_WRITE_BYTES - Buffer.byteLength(prefix))
    await writeFile(path, original)
    const tool = createEditTool()
    const input = { file_path: 'limit.txt', old_string: 'a' }
    await expect(tool.execute({ ...input, new_string: 'bb' }, context)).rejects.toThrow(
      /size limit/
    )
    await tool.execute({ ...input, new_string: 'b' }, context)
    expect(await readFile(path, 'utf8')).toBe(original.replace('a', 'b'))
  })

  it('user gets an error when an edit is ambiguous or misses nearby lines, then line diagnostics aid recovery without modifying the file', async () => {
    const context = await createContext()
    const original = 'const alpha = 1\nconst beta = 2\nconst alpha = 1\n'
    await writeFile(join(context.cwd, 'code.ts'), original)

    await expect(
      createEditTool().execute(
        { file_path: 'code.ts', old_string: 'const alpha = 1', new_string: 'const alpha = 9' },
        context
      )
    ).rejects.toThrow(/must match exactly once.*Found 2 matches at line\(s\) 1, 3/)

    await expect(
      createEditTool().execute(
        { file_path: 'code.ts', old_string: '  const beta = 2\n  missing', new_string: 'x' },
        context
      )
    ).rejects.toThrow(/Closest candidate starts near line 2/)

    await expect(readFile(join(context.cwd, 'code.ts'), 'utf8')).resolves.toBe(original)
  })

  it('user applies additional_edits atomically and writes invalid JS when editing, then diff counts and syntax errors surface inline', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'mod.mjs'), 'export const a = 1\nexport const b = 2\n')

    const multi = await createEditTool().execute(
      {
        file_path: 'mod.mjs',
        old_string: 'const a = 1',
        new_string: 'const a = 10',
        additional_edits: [{ old_string: 'const b = 2', new_string: 'const b = 20' }]
      },
      context
    )
    expect(multi.output).toContain('Successfully applied 2 edit(s)')
    expect(multi.details).toMatchObject({ editsApplied: 2, replacements: 2 })

    const broken = await createEditTool().execute(
      {
        file_path: 'mod.mjs',
        old_string: 'export const b = 20',
        new_string: 'export const b = ((('
      },
      context
    )
    expect(broken.output).toContain('[Syntax error detected in mod.mjs]')
    expect(broken.details).toHaveProperty('syntaxError')
  })

  it('user gets a recovery hint when an edit changes nothing, then the tool refuses before writing', async () => {
    const cwd = await createTemporaryWorkspace('mico-file-tool-')
    await writeFile(join(cwd, 'a.txt'), 'unchanged\n')
    const registry = createWorkspaceTools(cwd)

    const { result } = await registry.execute(
      {
        toolCallId: 'call-noop',
        toolName: 'Edit',
        input: { file_path: 'a.txt', old_string: 'unchanged', new_string: 'unchanged' }
      },
      new AbortController().signal
    )

    expect(result).toMatchObject({ isError: true })
    expect(result.output).toContain('Re-read the file and provide an actual change.')
    await expect(readFile(join(cwd, 'a.txt'), 'utf8')).resolves.toBe('unchanged\n')
  })

  it('user edits overlapping matches when replace_all is omitted, then the file stays unchanged', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'a.txt'), 'aaa')
    await expect(
      createEditTool().execute(
        {
          file_path: 'a.txt',
          old_string: 'aa',
          new_string: 'b'
        },
        context
      )
    ).rejects.toThrow('must match exactly once')
    await expect(readFile(join(context.cwd, 'a.txt'), 'utf8')).resolves.toBe('aaa')
  })

  it('user creates a nested file when writing a new path, then a rewrite replaces it', async () => {
    const context = await createStreamingContext()

    await expect(
      createWriteTool().execute({ file_path: 'nested/a.txt', content: 'ok' }, context)
    ).resolves.toEqual({
      output: 'Created nested/a.txt.',
      details: {
        path: 'nested/a.txt',
        subject: { path: 'nested/a.txt' },
        operation: 'created',
        bytesWritten: 2,
        contentHash: shortContentHash(computeContentHash('ok'))
      },
      structuredContent: {
        path: 'nested/a.txt',
        operation: 'created',
        bytesWritten: 2,
        contentHash: shortContentHash(computeContentHash('ok'))
      }
    })

    await expect(readFile(join(context.cwd, 'nested/a.txt'), 'utf8')).resolves.toBe('ok')
    await expect(
      createWriteTool().execute({ file_path: 'nested/a.txt', content: 'updated' }, context)
    ).resolves.toEqual({
      output: 'Replaced nested/a.txt.',
      details: {
        path: 'nested/a.txt',
        subject: { path: 'nested/a.txt' },
        operation: 'replaced',
        bytesWritten: 7,
        contentHash: shortContentHash(computeContentHash('updated'))
      },
      structuredContent: {
        path: 'nested/a.txt',
        operation: 'replaced',
        bytesWritten: 7,
        contentHash: shortContentHash(computeContentHash('updated'))
      }
    })
    await expect(readFile(join(context.cwd, 'nested/a.txt'), 'utf8')).resolves.toBe('updated')
    expect(context.deltas).toEqual([
      { stream: 'preview', delta: 'ok' },
      { stream: 'preview', delta: 'updated' }
    ])
  })

  it('user sees what changed when an edit runs, then a diff-style preview is emitted', async () => {
    const context = await createStreamingContext()
    await writeFile(join(context.cwd, 'a.txt'), 'before\n')

    await createEditTool().execute(
      { file_path: 'a.txt', old_string: 'before', new_string: 'after\nnext' },
      context
    )

    expect(context.deltas).toEqual([{ stream: 'preview', delta: '- before\n+ after\n+ next' }])
    await expect(readFile(join(context.cwd, 'a.txt'), 'utf8')).resolves.toBe('after\nnext\n')
  })

  it('user edits a BOM and CRLF file with ASCII quotes when fuzzy fallback runs, then formatting and diff details stay intact', async () => {
    const context = await createContext()
    await writeFile(
      join(context.cwd, 'bom.txt'),
      '\uFEFFconst keep = \u201Cuntouched\u201D\r\nconst msg = \u201Chello \u2014 world\u201D  \r\nconst end = 1\r\n'
    )

    const result = await createEditTool().execute(
      {
        file_path: 'bom.txt',
        old_string: 'const msg = "hello - world"',
        new_string: 'const msg = "updated"'
      },
      context
    )

    expect(result.output).toBe('Successfully replaced 1 occurrence(s) in bom.txt.')
    expect(result.details).toMatchObject({
      path: 'bom.txt',
      replacements: 1,
      matchMode: 'fuzzy',
      firstChangedLine: 2,
      addedLines: 1,
      removedLines: 1
    })
    expect(result.details).toEqual(
      expect.objectContaining({
        diff: expect.stringContaining('@@ -1,3 +1,3 @@')
      })
    )
    await expect(readFile(join(context.cwd, 'bom.txt'), 'utf8')).resolves.toBe(
      '\uFEFFconst keep = \u201Cuntouched\u201D\r\nconst msg = "updated"  \r\nconst end = 1\r\n'
    )
  })

  it('user gets an error when fuzzy edit matches multiple lines, then the file stays unchanged', async () => {
    const context = await createContext()
    const original = 'say \u201Chi\u201D\nsay \u201Chi\u201D\n'
    await writeFile(join(context.cwd, 'dup.txt'), original)

    await expect(
      createEditTool().execute(
        { file_path: 'dup.txt', old_string: 'say "hi"', new_string: 'say "bye"' },
        context
      )
    ).rejects.toThrow('must match exactly once')
    await expect(readFile(join(context.cwd, 'dup.txt'), 'utf8')).resolves.toBe(original)
  })

  it('user reads with pluggable operations when inspecting a file, then structured read details are returned', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'custom.txt'), 'disk')
    const tool = createReadTool({
      operations: {
        async readWindow() {
          return { text: 'line1\nline2', linesReturned: 2, hasMore: true, nextOffset: 3 }
        }
      }
    })

    const result = await tool.execute({ file_path: 'custom.txt', offset: 1, limit: 2 }, context)
    expect(result).toEqual({
      output: 'line1\nline2\n\n[More content available. Use offset=3.]',
      details: {
        path: 'custom.txt',
        offset: 1,
        limit: 2,
        linesReturned: 2,
        hasMore: true,
        nextOffset: 3
      },
      structuredContent: {
        path: 'custom.txt',
        content: 'line1\nline2',
        offset: 1,
        limit: 2,
        linesReturned: 2,
        hasMore: true,
        nextOffset: 3,
        mode: 'full'
      }
    })
  })

  it('user runs concurrent writes to the same file when using pluggable operations, then mutations serialize cleanly', async () => {
    const context = await createContext()
    const order: string[] = []
    const firstWriting = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    let stored = ''

    const tool = createWriteTool({
      operations: {
        async exists() {
          return stored.length > 0
        },
        async mkdir() {},
        async writeFile(_targetPath, content) {
          order.push(`start:${content}`)
          if (content === 'first') {
            firstWriting.resolve()
            await releaseFirst.promise
          }
          stored = content
          order.push(`end:${content}`)
        }
      }
    })

    const p1 = tool.execute({ file_path: 'race.txt', content: 'first' }, context)
    await firstWriting.promise
    const p2 = tool.execute({ file_path: 'race.txt', content: 'second' }, context)
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['start:first'])

    releaseFirst.resolve()
    await Promise.all([p1, p2])
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second'])
    expect(stored).toBe('second')
  })

  it('user reads a lockfile when no narrow limit is set, then Read returns lockfile guard guidance without loading raw content', async () => {
    const context = await createStreamingContext()
    const sentinel = 'SECRET_LOCKFILE_PAYLOAD_SHOULD_NOT_LOAD'
    await writeFile(
      join(context.cwd, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'\n# ${sentinel}\npackages:\n  foo@1.0.0: {}\n`
    )
    await writeFile(join(context.cwd, 'Cargo.lock'), `version = 3\n# ${sentinel}\n`)

    let readWindowCalls = 0
    const guardedTool = createReadTool({
      operations: {
        async readWindow() {
          readWindowCalls += 1
          return { text: sentinel, linesReturned: 1, hasMore: false }
        }
      }
    })

    const unbounded = await guardedTool.execute({ file_path: 'pnpm-lock.yaml' }, context)
    expect(readWindowCalls).toBe(0)
    expect(unbounded.output).not.toContain(sentinel)
    expect(unbounded.output).toContain('package.json')
    expect(unbounded.output).toContain('Grep')
    expect(unbounded.output).toContain('limit <= 200')
    expect(unbounded.details).toMatchObject({
      path: 'pnpm-lock.yaml',
      linesReturned: 0,
      hasMore: true,
      mode: 'lockfile-guard',
      lockfile: 'pnpm-lock.yaml'
    })
    expect(context.deltas).toEqual([{ stream: 'preview', delta: unbounded.output }])

    const tooWide = await guardedTool.execute(
      { file_path: 'pnpm-lock.yaml', offset: 1, limit: 500 },
      context
    )
    expect(readWindowCalls).toBe(0)
    expect(tooWide.output).not.toContain(sentinel)
    expect(tooWide.details).toMatchObject({ mode: 'lockfile-guard', lockfile: 'pnpm-lock.yaml' })

    const cargoBlocked = await createReadTool().execute({ file_path: 'Cargo.lock' }, context)
    expect(cargoBlocked.output).not.toContain(sentinel)
    expect(cargoBlocked.output).toContain('Cargo.toml')
    expect(cargoBlocked.details).toMatchObject({ mode: 'lockfile-guard', lockfile: 'Cargo.lock' })
  })

  it('user reads a lockfile when an explicit narrow limit is set, then Read returns exact requested lines', async () => {
    const context = await createContext()
    const lockLines = Array.from({ length: 50 }, (_, i) => `pkg-${i + 1}: 1.0.${i}`)
    await writeFile(join(context.cwd, 'pnpm-lock.yaml'), `${lockLines.join('\n')}\n`)

    const result = await createReadTool().execute(
      { file_path: 'pnpm-lock.yaml', offset: 1, limit: 20 },
      context
    )

    expect(result.output).toBe(
      `${lockLines.slice(0, 20).join('\n')}\n\n[More content available. Use offset=21.]`
    )
    expect(result.details).toEqual({
      path: 'pnpm-lock.yaml',
      offset: 1,
      limit: 20,
      linesReturned: 20,
      hasMore: true,
      nextOffset: 21
    })
  })

  function buildLargeTypeScriptSource() {
    const lines: string[] = [
      "import { EventEmitter } from 'node:events'",
      "import { join } from 'node:path'",
      ''
    ]
    for (let i = 4; i <= 36; i += 1) {
      lines.push(`// Module dependency and protocol note line ${i}`)
    }
    lines.push('export interface BatchItem { id: string; payload: string }')
    lines.push('export type BatchStatus = "pending" | "done"')
    lines.push('export const DEFAULT_BATCH_SIZE = 32')
    lines.push('')

    const firstHandlerStart = lines.length + 1
    for (let fnIndex = 0; fnIndex < 19; fnIndex += 1) {
      lines.push(
        `export async function processBatch${fnIndex}(items: BatchItem[], dir: string): Promise<number> {`
      )
      for (let bodyLine = 0; bodyLine < 44; bodyLine += 1) {
        lines.push(
          `  const step${bodyLine} = join(dir, items[${bodyLine % 4}]?.id ?? 'item-${fnIndex}-${bodyLine}')`
        )
      }
      lines.push('  return items.length + step0.length')
      lines.push('}')
      lines.push('')
    }
    const firstHandlerEnd = firstHandlerStart + 46

    const serviceClassStart = lines.length + 1
    lines.push('export class BatchCoordinator extends EventEmitter {')
    for (let m = 0; lines.length < 999; m += 1) {
      lines.push(`  readonly slot${m} = DEFAULT_BATCH_SIZE + ${m}`)
    }
    lines.push('}')
    const serviceClassEnd = lines.length

    return {
      content: lines.join('\n'),
      firstHandlerStart,
      firstHandlerEnd,
      serviceClassStart,
      serviceClassEnd
    }
  }

  it('user reads a large source file when offset and limit are omitted, then Read returns an outline with header lines and JumpTable', async () => {
    const context = await createStreamingContext()
    const fixture = buildLargeTypeScriptSource()
    await writeFile(join(context.cwd, 'big-service.ts'), fixture.content)

    const result = await createReadTool().execute({ file_path: 'big-service.ts' }, context)

    expect(result.details).toEqual({
      path: 'big-service.ts',
      offset: 1,
      limit: 2_000,
      linesReturned: 40,
      hasMore: true,
      mode: 'outline',
      totalLines: 1_000,
      symbolCount: 23
    })
    expect(result.output).toContain(
      'Use Read(file_path, offset, limit) to read a specific symbol or section.'
    )
    expect(result.output).toContain('[Lines 1-40 (imports & declarations)]')
    expect(result.output).toContain("import { EventEmitter } from 'node:events'")
    expect(result.output).toContain('export interface BatchItem { id: string; payload: string }')
    expect(result.output).toContain('export const DEFAULT_BATCH_SIZE = 32')
    expect(result.output).toContain('[Symbol outline (JumpTable)]')
    expect(result.output).toContain(
      `L${fixture.firstHandlerStart}-L${fixture.firstHandlerEnd}  export async function processBatch0(items: BatchItem[], dir: string): Promise<number>`
    )
    expect(result.output).toContain(
      `L${fixture.serviceClassStart}-L${fixture.serviceClassEnd}  export class BatchCoordinator extends EventEmitter`
    )
    expect(result.output.length).toBeLessThan(fixture.content.length * 0.25)
    expect(context.deltas).toEqual([{ stream: 'preview', delta: result.output }])
  })

  it('user reads a large source file when explicit offset or limit is set, then Read returns verbatim paginated lines', async () => {
    const context = await createContext()
    const fixture = buildLargeTypeScriptSource()
    await writeFile(join(context.cwd, 'big-service.ts'), fixture.content)
    const tool = createReadTool()
    const allLines = fixture.content.split('\n')

    const symbolLen = fixture.firstHandlerEnd - fixture.firstHandlerStart + 1
    const slice = await tool.execute(
      { file_path: 'big-service.ts', offset: fixture.firstHandlerStart, limit: symbolLen },
      context
    )
    const expectedSlice = allLines
      .slice(fixture.firstHandlerStart - 1, fixture.firstHandlerEnd)
      .join('\n')
    expect(slice.output).toBe(
      `${expectedSlice}\n\n[More content available. Use offset=${fixture.firstHandlerEnd + 1}.]`
    )
    expect(slice.details).toEqual({
      path: 'big-service.ts',
      offset: fixture.firstHandlerStart,
      limit: symbolLen,
      linesReturned: symbolLen,
      hasMore: true,
      nextOffset: fixture.firstHandlerEnd + 1
    })

    const explicitOffsetOnly = await tool.execute(
      { file_path: 'big-service.ts', offset: 1 },
      context
    )
    expect(explicitOffsetOnly.output).toBe(fixture.content)
    expect(explicitOffsetOnly.details).toEqual({
      path: 'big-service.ts',
      offset: 1,
      limit: 2_000,
      linesReturned: 1_000,
      hasMore: false
    })
  })

  it('user reads a small source file when below outline thresholds, then Read returns full verbatim content', async () => {
    const context = await createContext()
    const smallSource = [
      'export interface Small { ok: boolean }',
      'export function check(value: Small): boolean {',
      '  return value.ok',
      '}'
    ].join('\n')
    await writeFile(join(context.cwd, 'small.ts'), smallSource)

    const result = await createReadTool().execute({ file_path: 'small.ts' }, context)

    expect(result.output).toBe(smallSource)
    expect(result.details).toEqual({
      path: 'small.ts',
      offset: 1,
      limit: 2_000,
      linesReturned: 4,
      hasMore: false
    })
  })

  it('user passes aliased keys or malformed additional_edits when calling Edit, then prepareArguments repairs them without mutating input', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'repair.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n')

    const frozenRaw = Object.freeze({
      path: 'repair.ts',
      oldText: 'const a = 1',
      newText: 'const a = 10',
      additional_edits: JSON.stringify([{ old_text: 'const b = 2', new_text: 'const b = 20' }])
    })
    const registered = registerTool(createEditTool())
    const prepared = await registered.prepare(frozenRaw, context)
    const firstResult = await prepared.execute()

    expect(firstResult.output).toContain('Successfully applied 2 edit(s)')
    expect(frozenRaw).toEqual({
      path: 'repair.ts',
      oldText: 'const a = 1',
      newText: 'const a = 10',
      additional_edits: JSON.stringify([{ old_text: 'const b = 2', new_text: 'const b = 20' }])
    })
    await expect(readFile(join(context.cwd, 'repair.ts'), 'utf8')).resolves.toBe(
      'const a = 10\nconst b = 20\nconst c = 3\n'
    )

    // Single plain-object additional_edits with aliases is wrapped into a 1-element array.
    const singleObjRaw = Object.freeze({
      file_path: 'repair.ts',
      old_text: 'const a = 10',
      new_text: 'const a = 100',
      additional_edits: Object.freeze({ oldText: 'const c = 3', newText: 'const c = 300' })
    })
    const preparedObj = await registered.prepare(singleObjRaw, context)
    await preparedObj.execute()
    await expect(readFile(join(context.cwd, 'repair.ts'), 'utf8')).resolves.toBe(
      'const a = 100\nconst b = 20\nconst c = 300\n'
    )

    // Alias is NOT promoted when the canonical key is already present, so strict schema rejects duplicates.
    const conflicting = prepareEditArguments({
      file_path: 'repair.ts',
      path: 'other.ts',
      old_string: 'a',
      new_string: 'b'
    })
    expect(conflicting).toEqual({
      file_path: 'repair.ts',
      path: 'other.ts',
      old_string: 'a',
      new_string: 'b'
    })
    await expect(registered.prepare(conflicting, context)).rejects.toThrow(/Invalid tool input/)
  })

  it('user submits overlapping additional_edits when calling Edit, then Edit rejects the overlap and leaves the file untouched', async () => {
    const context = await createContext()
    const original = 'export const total = left + right\n'
    await writeFile(join(context.cwd, 'overlap.ts'), original)

    await expect(
      createEditTool().execute(
        {
          file_path: 'overlap.ts',
          old_string: 'total = left + right',
          new_string: 'total = 0',
          additional_edits: [{ old_string: 'left + right', new_string: '1' }]
        },
        context
      )
    ).rejects.toThrow(/overlapping or nested spans near line 1/)

    await expect(readFile(join(context.cwd, 'overlap.ts'), 'utf8')).resolves.toBe(original)
  })

  it('user edits a file after external drift when contentTracker is active, then conflict shows live hash and snippet for recovery', async () => {
    const context = await createContext()
    const tracker = new FileContentTracker()
    const readTool = createReadTool({ contentTracker: tracker })
    const editTool = createEditTool({ contentTracker: tracker })
    const filePath = join(context.cwd, 'cas.ts')
    const initial = ['const keep = 1', 'const target = "v1"', 'const tail = 3'].join('\n')
    await writeFile(filePath, initial)

    // Windowed read still records the full-file CAS baseline for local files.
    const windowed = await readTool.execute({ file_path: 'cas.ts', offset: 2, limit: 1 }, context)
    expect(windowed.output).toBe('const target = "v1"\n\n[More content available. Use offset=3.]')

    // Simulate external out-of-band edit on disk.
    const externalContent = ['const keep = 1', 'const target = "v2"', 'const tail = 3'].join('\n')
    await writeFile(filePath, externalContent)
    const livePrefix = shortContentHash(computeContentHash(externalContent))

    await expect(
      editTool.execute(
        {
          file_path: 'cas.ts',
          old_string: 'const target = "v1"',
          new_string: 'const target = "v3"'
        },
        context
      )
    ).rejects.toThrow(
      new RegExp(`Edit conflict on cas\\.ts.*${livePrefix}[\\s\\S]*2\\| const target = "v2"`)
    )

    // Retry using the live 16-hex expected_hash surfaced by the conflict error succeeds and records new hash.
    const recovered = await editTool.execute(
      {
        file_path: 'cas.ts',
        old_string: 'const target = "v2"',
        new_string: 'const target = "v3"',
        expected_hash: livePrefix
      },
      context
    )
    const afterRecovery = ['const keep = 1', 'const target = "v3"', 'const tail = 3'].join('\n')
    expect(recovered.details).toMatchObject({
      path: 'cas.ts',
      subject: { path: 'cas.ts' },
      contentHash: shortContentHash(computeContentHash(afterRecovery))
    })

    // Subsequent Edit immediately succeeds against the updated tracker baseline.
    const followUp = await editTool.execute(
      {
        file_path: 'cas.ts',
        old_string: 'const tail = 3',
        new_string: 'const tail = 4'
      },
      context
    )
    expect(followUp.output).toContain('Successfully replaced 1 occurrence(s)')
  })

  it('user reads and edits a UTF-8 BOM file when contentTracker is shared, then BOM baseline matches without false conflict', async () => {
    const context = await createContext()
    const tracker = new FileContentTracker()
    const readTool = createReadTool({ contentTracker: tracker })
    const editTool = createEditTool({ contentTracker: tracker })
    await writeFile(join(context.cwd, 'bom-cas.txt'), '\uFEFFalpha\r\nbeta\r\n')

    const readRes = await readTool.execute({ file_path: 'bom-cas.txt' }, context)
    expect(readRes.output).toBe('alpha\r\nbeta\r\n')

    const editRes = await editTool.execute(
      { file_path: 'bom-cas.txt', old_string: 'beta', new_string: 'gamma' },
      context
    )
    expect(editRes.details).toMatchObject({
      path: 'bom-cas.txt',
      subject: { path: 'bom-cas.txt' },
      contentHash: shortContentHash(computeContentHash('\uFEFFalpha\r\ngamma\r\n'))
    })
    await expect(readFile(join(context.cwd, 'bom-cas.txt'), 'utf8')).resolves.toBe(
      '\uFEFFalpha\r\ngamma\r\n'
    )
  })

  it('user overwrites an existing file with Write when disk drifted or expected_hash mismatches, then Write blocks the stale write cleanly', async () => {
    const context = await createContext()
    const tracker = new FileContentTracker()
    const readTool = createReadTool({ contentTracker: tracker })
    const writeTool = createWriteTool({ contentTracker: tracker })
    const filePath = join(context.cwd, 'guarded.txt')
    await writeFile(filePath, 'v1\n')

    await readTool.execute({ file_path: 'guarded.txt' }, context)
    await writeFile(filePath, 'v2-external\n')
    const livePrefix = shortContentHash(computeContentHash('v2-external\n'))

    await expect(
      writeTool.execute({ file_path: 'guarded.txt', content: 'v3-stale\n' }, context)
    ).rejects.toThrow(new RegExp(`Write conflict on guarded\\.txt.*${livePrefix}`))
    await expect(readFile(filePath, 'utf8')).resolves.toBe('v2-external\n')

    // Missing file with explicit expected_hash fails closed.
    await expect(
      writeTool.execute(
        { file_path: 'missing.txt', content: 'x', expected_hash: livePrefix },
        context
      )
    ).rejects.toThrow(/Write conflict on missing\.txt.*does not exist/)

    // Overwriting with the matching expected_hash prefix succeeds and updates tracker metadata.
    const written = await writeTool.execute(
      { file_path: 'guarded.txt', content: 'v3-safe\n', expected_hash: livePrefix },
      context
    )
    expect(written.details).toEqual({
      path: 'guarded.txt',
      subject: { path: 'guarded.txt' },
      operation: 'replaced',
      bytesWritten: 8,
      contentHash: shortContentHash(computeContentHash('v3-safe\n'))
    })
    await expect(readFile(filePath, 'utf8')).resolves.toBe('v3-safe\n')
  })
})
