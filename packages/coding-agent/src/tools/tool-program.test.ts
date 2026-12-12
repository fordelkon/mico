import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ToolInput } from './contract'
import type { ToolApprovalRequest } from './permissions'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import { createWorkspaceTools } from './workspace-tools'

function program(steps: ToolInput[]) {
  return { toolName: 'RunToolProgram', toolCallId: 'parent', input: { steps } }
}

describe('read-only tool programs', () => {
  afterEach(() => removeTemporaryPaths())

  it('user supplies a forward reference when chaining reads, then no workspace access is requested', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'report.txt')
    const approvals: ToolApprovalRequest[] = []
    const registry = createWorkspaceTools(cwd, {
      hooks: {
        preToolUse: [
          async ({ toolName }) =>
            toolName === 'Read' ? { behavior: 'ask', reason: 'Check this read.' } : undefined
        ]
      },
      requestApproval: async (call) => {
        approvals.push(call)
        return true
      }
    })
    const { result } = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' } },
        { tool: 'Read', input: { file_path: { from_step: 3 } } },
        { tool: 'Read', input: { file_path: 'report.txt' } }
      ]),
      new AbortController().signal
    )
    expect(approvals).toHaveLength(0)
    expect(result.isError).toBe(true)
    expect(result.output).toMatch(/step 2.*file_path.*earlier step/i)
  })

  it('user follows a path from an earlier read when filtering a report, then only the selected lines reach the conversation', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'manifest.txt'), 'Temporary manifest\r\nreport.txt')
    await writeFile(join(cwd, 'report.txt'), 'draft\nPASS unit\nPASS build\nprivate')
    const deltas: string[] = []
    const { result, trace } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'manifest.txt' }, select: { skip: 1, take: 1 } },
        { tool: 'Read', input: { file_path: { from_step: 1 } }, select: { contains: 'PASS' } }
      ]),
      new AbortController().signal,
      ({ delta }) => deltas.push(delta)
    )
    expect(result).toMatchObject({ isError: false, output: 'PASS unit\nPASS build' })
    expect(trace.output).toBe(result.output)
    expect(deltas.join('')).toContain('Started step 2.')
    expect(deltas.join('')).not.toMatch(/Temporary manifest|private/)
  })

  it('user denies a nested read when a hook requires approval, then the program stops and attaches the decision to its visible call', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'data.txt'), 'secret')
    const approvals: ToolApprovalRequest[] = []
    const registry = createWorkspaceTools(cwd, {
      hooks: {
        preToolUse: [
          async ({ toolName }) =>
            toolName === 'Read' ? { behavior: 'ask', reason: 'Check this read.' } : undefined
        ]
      },
      requestApproval: async (call) => {
        approvals.push(call)
        return false
      }
    })
    const { result } = await registry.execute(
      program([
        { tool: 'Read', input: { file_path: 'data.txt' } },
        { tool: 'Read', input: { file_path: 'data.txt' } }
      ]),
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Permission denied')
    expect(approvals).toMatchObject([
      { toolCallId: 'parent', toolName: 'Read', input: { file_path: 'data.txt' } }
    ])
  })

  it('user references an external path when chaining reads, then the workspace boundary rejects the resolved argument', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    const external = await createTemporaryWorkspace('mico-external-')
    const path = join(external, 'private.txt')
    await writeFile(path, 'private content')
    await writeFile(join(cwd, 'target'), path)
    const { result } = await createWorkspaceTools(cwd).execute(
      program([
        { tool: 'Read', input: { file_path: 'target' } },
        { tool: 'Read', input: { file_path: { from_step: 1 } } }
      ]),
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('inside the session workspace')
    expect(result.output).not.toContain('private content')
  })

  it('user selects a long final line when running a program, then the result is bounded and marked as truncated', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-')
    await writeFile(join(cwd, 'long'), '🌻'.repeat(10_000))
    const { result } = await createWorkspaceTools(cwd).execute(
      program([{ tool: 'Read', input: { file_path: 'long' } }]),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
    expect(result.output).toContain('[Result truncated.')
    expect(result.output).not.toContain('�')
  })
})
