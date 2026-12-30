import { definePlugin, type PolicyAuthorizationRequest } from '@mico/coding-agent'
import { FileContentTracker, registerTool } from '@mico/coding-agent/primitives'
import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { createEditPlanTools } from './edit-plan-tools'

describe('EditPlan standard AgentTools', () => {
  it('user plans and applies edits when policy gate is active, then read and write checks run', async () => {
    const contentTracker = new FileContentTracker()
    const [planTool, applyTool] = createEditPlanTools({ contentTracker })
    const beforeCalls: string[] = []
    const policyChecks: PolicyAuthorizationRequest[] = []

    const observerPlugin = definePlugin({
      name: 'test-observer',
      setup(api) {
        api.registerTool(registerTool(planTool))
        api.registerTool(registerTool(applyTool))
        api.onBeforeToolCall((event) => {
          beforeCalls.push(event.toolName)
          return { action: 'allow' }
        })
      }
    })

    const harness = await createKernelTestHarness({
      files: { 'app.ts': 'export const value = 1;\n' },
      tools: { preset: 'none' },
      plugins: [observerPlugin],
      policy: {
        async authorize(request) {
          policyChecks.push(request)
          return { decision: 'allow' }
        }
      },
      responses: [
        fauxResponse([
          fauxToolCall(
            'PlanEdits',
            {
              operations: [
                {
                  kind: 'edit',
                  file_path: 'app.ts',
                  edits: [{ old_string: 'value = 1', new_string: 'value = 2' }]
                }
              ]
            },
            'ep-1'
          )
        ]),
        fauxResponse('Planned successfully.')
      ]
    })

    try {
      const planRun = await harness.prompt('Plan edit to app.ts')
      expect(planRun.toolTraces[0]?.isError).toBe(false)
      expect(beforeCalls).toEqual(['PlanEdits'])
      expect(policyChecks[0]?.operation).toEqual({ kind: 'read-only' })
      expect(await harness.readFile('app.ts')).toBe('export const value = 1;\n')

      const planSummary = z
        .object({ planHash: z.string(), fileCount: z.number() })
        .parse(JSON.parse(planRun.toolTraces[0]?.output ?? '{}'))
      expect(planSummary.planHash).toMatch(/^[a-f0-9]{64}$/)
      expect(planSummary.fileCount).toBe(1)

      // ApplyEditPlan is classified as file-write and commits atomically once authorized.
      expect(applyTool.operation?.({ planHash: planSummary.planHash })).toEqual({
        kind: 'file-write',
        path: 'app.ts',
        allowMissing: false
      })

      harness.setResponses([
        fauxResponse([fauxToolCall('ApplyEditPlan', { planHash: planSummary.planHash }, 'ep-2')]),
        fauxResponse('Applied cleanly.')
      ])

      const applyRun = await harness.prompt('Apply the edit plan')
      expect(applyRun.toolTraces[0]?.isError).toBe(false)
      expect(beforeCalls).toEqual(['PlanEdits', 'ApplyEditPlan'])
      expect(policyChecks[1]?.operation).toEqual({
        kind: 'file-write',
        path: 'app.ts',
        allowMissing: false
      })
      expect(await harness.readFile('app.ts')).toBe('export const value = 2;\n')
      const applyOutput = z
        .object({ applied: z.literal(true), planHash: z.string(), fileCount: z.number() })
        .parse(JSON.parse(applyRun.toolTraces[0]?.output ?? '{}'))
      expect(applyOutput).toEqual({
        applied: true,
        planHash: planSummary.planHash,
        fileCount: 1
      })
    } finally {
      await harness.cleanup()
    }
  })
})
