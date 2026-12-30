import type { ToolExecution } from '@mico/agent-core'
import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import {
  type CodeModeApprovalPromptHost,
  type CodeModeToolDescriptor,
  createCodeModePlugin,
  createNestedToolCallRunner,
  createRunCodeTool,
  createStepApprovalBridge,
  QuickJsWarmWorkerPool
} from './index'

describe('@mico/plugin-code-mode', () => {
  it('user enables CodeModePlugin when dry-running an edit plan, then PlanEdits produces a planHash without mutating disk', async () => {
    const harness = await createKernelTestHarness({
      files: { 'hello.txt': 'before\n' },
      responses: [
        fauxResponse([
          fauxToolCall(
            'PlanEdits',
            {
              operations: [
                {
                  kind: 'edit',
                  file_path: 'hello.txt',
                  edits: [{ old_string: 'before', new_string: 'after' }]
                }
              ]
            },
            'plan-1'
          )
        ]),
        fauxResponse('Dry run produced a valid planHash.')
      ],
      plugins: [createCodeModePlugin()]
    })
    try {
      expect(harness.session.tools.list()).toEqual([
        'Read',
        'Write',
        'Edit',
        'Bash',
        'PlanEdits',
        'ApplyEditPlan'
      ])
      const result = await harness.prompt('Plan an edit to hello.txt')
      expect(result.toolTraces[0]?.isError).toBe(false)
      expect(result.toolTraces[0]?.output).toContain('planHash')
      expect(await harness.readFile('hello.txt')).toBe('before\n')
    } finally {
      await harness.cleanup()
    }
  })

  it('user runs TypeScript through RunCode when using a structural approval host, then nested calls replay and return structured results', async () => {
    const descriptors: readonly CodeModeToolDescriptor[] = [
      {
        name: 'Read',
        namespace: 'tools',
        method: 'read',
        description: 'Read a file.',
        readOnly: true,
        inputSchema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path']
        }
      },
      {
        name: 'Write',
        namespace: 'tools',
        method: 'write',
        description: 'Write a file.',
        inputSchema: {
          type: 'object',
          properties: { file_path: { type: 'string' }, content: { type: 'string' } },
          required: ['file_path', 'content']
        }
      }
    ]

    const written: Array<{ readonly path: string; readonly content: string }> = []
    const promptedTools: string[] = []
    const approvalHost: CodeModeApprovalPromptHost = {
      cwd: '/tmp/mico-code-mode-test',
      async promptApproval(request) {
        promptedTools.push(request.toolName)
        return true
      }
    }

    const runner = createNestedToolCallRunner({
      dispatch: {
        listDescriptors: () => descriptors,
        isConcurrencySafe: (toolName) => toolName === 'Read',
        async preflight(call) {
          if (call.toolName === 'Write') {
            return {
              status: 'needs_approval',
              reason: 'Approve write',
              toolName: call.toolName,
              input: call.input
            }
          }
          return { status: 'allow' }
        },
        async execute(call): Promise<ToolExecution> {
          if (call.toolName === 'Read') {
            return {
              result: {
                type: 'tool-result',
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                output: 'hello',
                isError: false
              },
              trace: {
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                input: call.input,
                output: 'hello',
                isError: false,
                startedAt: 1,
                finishedAt: 2,
                durationMs: 1
              },
              structuredContent: { content: 'hello' }
            }
          }
          const path = z.string().parse(call.input.file_path)
          const content = z.string().parse(call.input.content)
          written.push({ path, content })
          return {
            result: {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: 'written',
              isError: false
            },
            trace: {
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              input: call.input,
              output: 'written',
              isError: false,
              startedAt: 1,
              finishedAt: 2,
              durationMs: 1
            },
            structuredContent: { path, written: true }
          }
        }
      }
    })

    const pool = new QuickJsWarmWorkerPool({ maxWorkers: 1, minIdleWorkers: 0 })
    try {
      const runCode = createRunCodeTool({
        runner,
        executor: pool,
        requestStepApproval: createStepApprovalBridge(approvalHost)
      })
      const result = await runCode.execute(
        {
          code: [
            'interface Payload { text: string }',
            'const readRes = await tools.read({ file_path: "a.txt" }) as { content: string };',
            'const payload: Payload = { text: readRes.content.toUpperCase() };',
            'await tools.write({ file_path: "b.txt", content: payload.text });',
            'return payload;'
          ].join('\n')
        },
        {
          cwd: '/tmp/mico-code-mode-test',
          toolCallId: 'rc-1',
          signal: new AbortController().signal
        }
      )

      expect(promptedTools).toEqual(['Write'])
      expect(written).toEqual([{ path: 'b.txt', content: 'HELLO' }])
      expect(JSON.parse(result.output)).toEqual({ text: 'HELLO' })
      expect(result.structuredContent).toMatchObject({
        value: { text: 'HELLO' },
        mutatedWorkspace: true
      })
    } finally {
      await pool.dispose()
    }
  })
})
