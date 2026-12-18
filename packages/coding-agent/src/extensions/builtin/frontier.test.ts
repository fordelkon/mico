import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { extractFileOperations } from '../../context/compaction/cut-point'
import { createBashTool } from '../../tools/bash-tool'
import { createEditTool } from '../../tools/filesystem/edit-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { createFrontierHarnessExtensions } from './index'
import { createTestHarness } from '../../harness/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

describe('frontier', () => {
  it('user composes createFrontierHarnessExtensions when disabling individual modules, then only enabled extensions register', () => {
    const full = createFrontierHarnessExtensions()
    expect(full.map((ext) => ext.name)).toEqual([
      'local-context-snapshot',
      'edit-feedback-and-breaker',
      'pre-completion-verification-gate'
    ])
    const partial = createFrontierHarnessExtensions({
      localContext: false,
      verificationGate: { requireSpecAudit: false }
    })
    expect(partial.map((ext) => ext.name)).toEqual([
      'edit-feedback-and-breaker',
      'pre-completion-verification-gate'
    ])
  })

  it('user receives line numbers on ambiguous or missing Edit matches when editing a file, then recovery stays actionable', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-diag-')
    try {
      await writeFile(join(cwd, 'code.ts'), 'const alpha = 1\nconst beta = 2\nconst alpha = 1\n')
      const context = { cwd, toolCallId: 'edit', signal: new AbortController().signal }
      await expect(
        createEditTool().execute(
          { file_path: 'code.ts', old_string: 'const alpha = 1', new_string: 'const alpha = 9' },
          context
        )
      ).rejects.toThrow(/Found 2 matches at line\(s\) 1, 3/)

      await expect(
        createEditTool().execute(
          { file_path: 'code.ts', old_string: '  const beta = 2\n  missing', new_string: 'x' },
          context
        )
      ).rejects.toThrow(/Closest candidate starts near line 2/)
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user compacts history after a failed Write or Edit when extracting file operations, then failed edits stay out of modifiedFiles', () => {
    const ops = extractFileOperations([
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'ok-read',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/ok.ts"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'bad-edit',
            toolName: 'Edit',
            argumentsJson: '{"file_path":"src/ok.ts"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'good-write',
            toolName: 'Write',
            argumentsJson: '{"file_path":"src/saved.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'ok-read',
            toolName: 'Read',
            output: 'x',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'bad-edit',
            toolName: 'Edit',
            output: 'denied',
            isError: true
          },
          {
            type: 'tool-result',
            toolCallId: 'good-write',
            toolName: 'Write',
            output: 'ok',
            isError: false
          }
        ]
      }
    ])

    expect(ops).toEqual({
      readFiles: ['src/ok.ts'],
      modifiedFiles: ['src/saved.ts']
    })
  })

  it('user streams noisy multi-chunk Bash output when exceeding limit, then output keeps a single truncation marker and totalBytes', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-ring-')
    try {
      const tool = createBashTool({
        operations: {
          async exec(_cmd, _cwd, { onStdout }) {
            onStdout('HEAD_START:')
            for (let i = 0; i < 20; i += 1) {
              onStdout('x'.repeat(40_000))
            }
            onStdout(':TAIL_END')
            return { exitCode: 0, timedOut: false }
          }
        }
      })
      const result = await tool.execute(
        { command: 'noisy' },
        { cwd, toolCallId: 'b1', signal: new AbortController().signal }
      )
      expect(result.output.startsWith('HEAD_START:')).toBe(true)
      expect(result.output.endsWith(':TAIL_END')).toBe(true)
      const markerMatches = result.output.match(/\[Output truncated/g) ?? []
      expect(markerMatches).toHaveLength(1)
      expect(result.details).toMatchObject({ truncated: true, totalBytes: 800_020 })
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user compacts mid-turn while steering is queued when autoCompaction triggers, then pending steering still reaches the next model step', async () => {
    const testHarness = await createTestHarness({
      files: { 'src/file.txt': 'line '.repeat(400) },
      autoCompaction: { enabled: true, budgetTokens: 300, midTurn: true, keepRecentTokens: 0 },
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/file.txt' }, 'r1')]),
        // Summary response for mid-turn compaction
        fauxResponse('Summary of read file.'),
        // Final response after compacted step with steering preserved
        fauxResponse('Applied steering after compaction.')
      ]
    })

    try {
      testHarness.harness.subscribe((event) => {
        if (event.type === 'tool_execution_end') {
          testHarness.harness.steer('PRIORITY_STEER_NOTE')
        }
      })
      const result = await testHarness.prompt('Read src/file.txt and summarize.')
      expect(result.text).toBe('Applied steering after compaction.')
      const lastRequest = testHarness.provider.getState().requests.at(-1)
      expect(JSON.stringify(lastRequest?.messages ?? [])).toContain('PRIORITY_STEER_NOTE')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user applies additional_edits atomically and writes invalid JS when using Edit, then diff and syntax error surface inline', async () => {
    const cwd = await createTemporaryWorkspace('mico-multi-edit-')
    try {
      await writeFile(join(cwd, 'mod.mjs'), 'export const a = 1\nexport const b = 2\n')
      const context = { cwd, toolCallId: 'e1', signal: new AbortController().signal }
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
    } finally {
      await removeTemporaryPaths()
    }
  })
})
