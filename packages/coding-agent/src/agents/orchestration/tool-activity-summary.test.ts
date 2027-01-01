import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import {
  extractToolTarget,
  MAX_TOOL_INPUT_FIELD_CHARS,
  MAX_TOOL_SUMMARY_CHARS,
  MAX_TOOL_TARGET_CHARS,
  sanitizeToolInputPreview,
  summarizeToolResult
} from './execution/tool-activity-summary'

describe('tool-activity-summary', () => {
  describe('extractToolTarget', () => {
    it('user inspects file tools when paths are relative or deep, then targets abbreviate cleanly', () => {
      expect(extractToolTarget('Read', { file_path: './src/app.ts' })).toBe('src/app.ts')
      expect(
        extractToolTarget('Edit', {
          file_path:
            '/Users/alice/projects/workspace/packages/coding-agent/src/orchestration/runner.ts'
        })
      ).toBe('…/src/orchestration/runner.ts')
      expect(extractToolTarget('Write', { path: 'docs/guide.md' })).toBe('docs/guide.md')
      expect(extractToolTarget('LoadSkill', { skill_id: 'code-review' })).toBe('code-review')
      expect(
        extractToolTarget('ReadSkillResource', {
          skill_id: 'code-review',
          relative_path: 'references/checklist.md'
        })
      ).toBe('code-review/references/checklist.md')
    })

    it('user inspects Bash calls when commands start with cd or secrets, then targets stay concise and redacted', () => {
      expect(
        extractToolTarget('Bash', {
          command: 'cd /tmp/worktree && pnpm vitest run src/index.test.ts\necho done'
        })
      ).toBe('pnpm vitest run src/index.test.ts')
      expect(
        extractToolTarget('Bash', {
          command: '# run check\ncd "packages/app" && npm test'
        })
      ).toBe('npm test')
      const redacted = extractToolTarget('Bash', {
        command: 'curl https://api.example.com?api_key=Ab3dEf9gHi2jKl8m'
      })
      expect(redacted).toContain('[REDACTED_SECRET]')
      expect(redacted).not.toContain('Ab3dEf9gHi2jKl8m')
    })

    it('user inspects search, code, MCP, and agent tools when running, then targets summarize each call', () => {
      expect(extractToolTarget('Glob', { pattern: '**/*.ts', path: 'src/main' })).toBe(
        '**/*.ts in src/main'
      )
      expect(extractToolTarget('Grep', { pattern: 'SubagentRunner', path: '.' })).toBe(
        'SubagentRunner'
      )
      expect(
        extractToolTarget('RunCode', {
          code: '\n// Gather module exports\nconst files = await tools.glob({ pattern: "*.ts" })'
        })
      ).toBe('Gather module exports')
      expect(extractToolTarget('RunCode', { code: '\n\n' })).toBe('RunCode')
      expect(
        extractToolTarget('RunCodeProgram', { description: 'Inspect routes', code: 'return 1' })
      ).toBe('Inspect routes')
      expect(extractToolTarget('CallMcpTool', { serverName: 'github', tool: 'list_issues' })).toBe(
        'github/list_issues'
      )
      expect(extractToolTarget('CallMcpTool', { tool: 'list_issues' })).toBe('list_issues')
      expect(extractToolTarget('SearchMcpTools', { query: 'pull requests' })).toBe('pull requests')
      expect(
        extractToolTarget('SpawnAgent', {
          agents: [
            { role: 'explorer', title: 'Audit IPC' },
            { role: 'coder', title: 'Update runner' }
          ]
        })
      ).toBe('2 agents (Audit IPC, Update runner)')
      expect(extractToolTarget('SendAgent', { runId: 'run-1', message: 'secret body' })).toBe(
        'run-1'
      )
      expect(extractToolTarget('WaitAgents', { runIds: ['r1', 'r2'] })).toBe('r1, r2')
      expect(extractToolTarget('WaitAgents', { runIds: ['r1', 'r2', 'r3'] })).toBe('3 agents')
      expect(extractToolTarget('StopAgent', { runId: 'run-1', mode: 'wrap_up' })).toBe(
        'run-1 (wrap_up)'
      )
      expect(extractToolTarget('MessageParent', { message: 'unreviewed report' })).toBeUndefined()
    })

    it('user inspects a tool when its target is very long, then the target truncates within 200 chars', () => {
      const target = extractToolTarget('Grep', { pattern: 'a'.repeat(500) })
      expect(target).toBeDefined()
      expect(target!.length).toBeLessThanOrEqual(MAX_TOOL_TARGET_CHARS)
      expect(target!.endsWith('…')).toBe(true)
    })
  })

  describe('sanitizeToolInputPreview', () => {
    it('user inspects tool inputs when bodies or secrets exist, then only bounded redacted scalars remain', () => {
      const preview = sanitizeToolInputPreview('Write', {
        file_path: 'src/index.ts',
        content: 'HUGE_FILE_BODY_SHOULD_BE_EXCLUDED',
        offset: 1,
        limit: 100
      })
      expect(preview).toEqual({ file_path: 'src/index.ts', offset: 1, limit: 100 })

      const bashPreview = sanitizeToolInputPreview('Bash', {
        command: `API_KEY=Ab3dEf9gHi2jKl8m ${'x'.repeat(800)}`,
        description: 'Run integration checks'
      })
      expect(bashPreview).toBeDefined()
      const commandPreview = z.string().parse(bashPreview?.command)
      expect(commandPreview).not.toContain('Ab3dEf9gHi2jKl8m')
      expect(commandPreview).toContain('[REDACTED_SECRET]')
      expect(commandPreview.length).toBeLessThanOrEqual(MAX_TOOL_INPUT_FIELD_CHARS)
      expect(bashPreview?.description).toBe('Run integration checks')

      expect(sanitizeToolInputPreview('RunCode', { code: 'const secret = 1;' })).toBeUndefined()
      expect(
        sanitizeToolInputPreview('MessageParent', { message: 'unreviewed report' })
      ).toBeUndefined()
    })
  })

  describe('summarizeToolResult', () => {
    it('user inspects tool results when calls finish or fail, then compact redacted summaries are produced', () => {
      expect(summarizeToolResult('Read', {}, 'a\nb\nc\n', false)).toEqual({ summary: '3 lines' })
      expect(
        summarizeToolResult('Read', {}, 'outline', false, { mode: 'outline', totalLines: 620 })
      ).toEqual({ summary: 'Outline (620 lines)' })
      expect(summarizeToolResult('Write', { content: 'line1\nline2' }, 'Created', false)).toEqual({
        summary: 'Wrote 2 lines'
      })
      expect(
        summarizeToolResult('Edit', {}, 'Successfully replaced 1 occurrence.', false, {
          addedLines: 4,
          removedLines: 2
        })
      ).toEqual({ summary: '+4 -2' })
      expect(summarizeToolResult('Edit', {}, 'Successfully replaced.', false)).toEqual({
        summary: 'Updated'
      })
      expect(summarizeToolResult('Glob', {}, 'Found 7 file(s).\na.ts', false)).toEqual({
        summary: '7 files'
      })
      expect(summarizeToolResult('Grep', {}, 'Found 12 result(s).\na.ts:1', false)).toEqual({
        summary: '12 matches'
      })
      expect(summarizeToolResult('Grep', {}, 'No matches found.', false)).toEqual({
        summary: '0 matches'
      })
      expect(
        summarizeToolResult('Bash', {}, '\u001B[32mRunning...\u001B[0m\n\nTests 10 passed\n', false)
      ).toEqual({ summary: 'Tests 10 passed' })

      const err = summarizeToolResult(
        'Bash',
        {},
        `\n\u001B[31mError: failed with api_key=Ab3dEf9gHi2jKl8m ${'z'.repeat(300)}\u001B[0m\nstack...`,
        true
      )
      expect(err.errorLine).toBeDefined()
      expect(err.summary).toBe(err.errorLine)
      expect(err.errorLine).not.toContain('Ab3dEf9gHi2jKl8m')
      expect(err.errorLine).toContain('[REDACTED_SECRET]')
      expect(err.errorLine!.length).toBeLessThanOrEqual(MAX_TOOL_SUMMARY_CHARS)
    })
  })
})
