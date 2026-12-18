import { createWorkspaceTools } from '../workspace-tools'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createEditTool } from './edit-tool'
import { createReadTool } from './read-tool'
import { createWriteTool } from './write-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'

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

  it('user gets an error when an edit is ambiguous, then the file is unchanged', async () => {
    const context = await createContext()
    await writeFile(join(context.cwd, 'a.txt'), 'same\nsame\n')

    await expect(
      createEditTool().execute(
        { file_path: 'a.txt', old_string: 'same', new_string: 'new' },
        context
      )
    ).rejects.toThrow('must match exactly once')
    await expect(readFile(join(context.cwd, 'a.txt'), 'utf8')).resolves.toBe('same\nsame\n')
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
      details: { path: 'nested/a.txt', operation: 'created', bytesWritten: 2 }
    })

    await expect(readFile(join(context.cwd, 'nested/a.txt'), 'utf8')).resolves.toBe('ok')
    await expect(
      createWriteTool().execute({ file_path: 'nested/a.txt', content: 'updated' }, context)
    ).resolves.toEqual({
      output: 'Replaced nested/a.txt.',
      details: { path: 'nested/a.txt', operation: 'replaced', bytesWritten: 7 }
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
})
