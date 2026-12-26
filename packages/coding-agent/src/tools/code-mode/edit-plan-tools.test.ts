import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { registerTool } from '../contract'
import { FileContentTracker } from '../filesystem/file-content-tracker'
import { ToolRegistry } from '../registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { createEditPlanTools } from './edit-plan-tools'

describe('EditPlan standard AgentTools', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user plans and applies edits through ToolRegistry when hooks and approvals are active, then zero governance checks are bypassed', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-tools-')
    await writeFile(join(cwd, 'app.ts'), 'export const value = 1;\n', 'utf8')

    const contentTracker = new FileContentTracker()
    const [planTool, applyTool] = createEditPlanTools({ contentTracker })
    const beforeCalls: string[] = []
    const requestApproval = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)

    const registry = new ToolRegistry(cwd, [registerTool(planTool), registerTool(applyTool)], {
      permissionMode: 'default',
      requestApproval,
      interceptors: {
        beforeToolCall(ctx) {
          beforeCalls.push(ctx.toolName)
          return { action: 'allow' }
        }
      }
    })
    const signal = new AbortController().signal

    // PlanEdits is read-only: auto-approves without prompting and produces planHash + structuredContent.
    const planned = await registry.execute(
      {
        toolCallId: 'ep-1',
        toolName: 'PlanEdits',
        input: {
          operations: [
            {
              kind: 'edit',
              file_path: 'app.ts',
              edits: [{ old_string: 'value = 1', new_string: 'value = 2' }]
            }
          ]
        }
      },
      signal
    )
    expect(planned.result.isError).toBe(false)
    expect(requestApproval).not.toHaveBeenCalled()
    expect(beforeCalls).toEqual(['PlanEdits'])

    const planSummary = z.object({ planHash: z.string() }).parse(JSON.parse(planned.result.output))
    expect(planSummary.planHash).toMatch(/^[a-f0-9]{64}$/)
    expect(planned.structuredContent).toMatchObject({
      planHash: planSummary.planHash,
      fileCount: 1
    })

    // ApplyEditPlan is file-write: requires approval in default mode and triggers beforeToolCall.
    const preflight = await registry.preflight(
      {
        toolCallId: 'ep-2',
        toolName: 'ApplyEditPlan',
        input: { planHash: planSummary.planHash }
      },
      signal
    )
    expect(preflight.status).toBe('needs_approval')

    const applied = await registry.execute(
      {
        toolCallId: 'ep-2',
        toolName: 'ApplyEditPlan',
        input: { planHash: planSummary.planHash }
      },
      signal
    )
    expect(applied.result.isError).toBe(false)
    expect(requestApproval).toHaveBeenCalledOnce()
    expect(beforeCalls).toEqual(['PlanEdits', 'ApplyEditPlan', 'ApplyEditPlan'])
    expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toBe('export const value = 2;\n')
    expect(applied.structuredContent).toMatchObject({
      applied: true,
      planHash: planSummary.planHash,
      fileCount: 1
    })
  })
})
