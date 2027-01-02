import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import { defineExtension } from '../../../extensions/types'
import { SessionApprovalRules } from '../../../governance/authorization'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import { ToolRegistry } from '../../registry/registry'
import type { ToolApprovalRequest } from '../../../governance/authorization/types'
import { createTestHarness } from '../../../testing'
import { registerTool } from '../../contract/contract'
import { FileContentTracker } from '../file-content-tracker'
import { createEditPlanTools } from './edit-plan-tools'

describe('EditPlan standard AgentTools', () => {
  it('user approves one directory when a plan spans two, then preview and dispatch review both files', async () => {
    const cwd = await createTemporaryWorkspace('mico-plan-permissions-')
    try {
      const rules = new SessionApprovalRules()
      expect(await rules.addRule(cwd, { scope: 'file_dir', value: 'src' })).toBe(true)
      const requests: ToolApprovalRequest[] = []
      const audit: string[] = []
      const [plan, apply] = createEditPlanTools()
      const registry = new ToolRegistry(cwd, [registerTool(plan), registerTool(apply)], {
        sessionRules: rules,
        requestApproval: async (request) => {
          requests.push(request)
          return false
        },
        onAuthorizationDecision: (record) => audit.push(record.reason)
      })
      const signal = new AbortController().signal
      const planCall = async (second: string) => {
        const planned = await registry.execute(
          {
            toolCallId: `plan-${second}`,
            toolName: 'PlanEdits',
            input: {
              operations: ['src/a.ts', second].map((file_path) => ({
                kind: 'write',
                file_path,
                content: 'export {}'
              }))
            }
          },
          signal
        )
        const input = z.object({ planHash: z.string() }).parse(planned.structuredContent)
        return { toolCallId: `apply-${second}`, toolName: 'ApplyEditPlan', input }
      }
      expect(await registry.preflight(await planCall('src/b.ts'), signal)).toMatchObject({
        status: 'allow',
        decision: 'session_rule_approved'
      })
      const protectedPlan = await registry.execute(
        {
          toolCallId: 'plan-package.json',
          toolName: 'PlanEdits',
          input: {
            operations: ['src/a.ts', 'package.json'].map((file_path) => ({
              kind: 'write',
              file_path,
              content: 'export {}'
            }))
          }
        },
        signal
      )
      expect(protectedPlan.result.isError).toBe(true)
      expect(protectedPlan.result.output).toContain('package.json')
      const call = await planCall('tests/a.ts')
      const preview = await registry.preflight(call, signal)
      expect(preview.status).toBe('needs_approval')
      expect(requests).toHaveLength(0)
      const result = await registry.execute(call, signal)
      expect(result.trace.errorKind).toBe('denied')
      expect(requests).toHaveLength(1)
      expect(requests[0].suggestedSessionRule).toBeUndefined()
      expect(requests[0].suggestedGrant).toBeUndefined()
      for (const file of ['src/a.ts', 'tests/a.ts']) {
        expect(requests[0].reason).toContain(file)
        expect(audit.at(-1)).toContain(file)
        expect(preview.status === 'needs_approval' && preview.request.reason).toContain(file)
      }
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user plans and applies edits when policy gate is active, then read and write checks run', async () => {
    const contentTracker = new FileContentTracker()
    const [planTool, applyTool] = createEditPlanTools({ contentTracker })
    const beforeCalls: string[] = []
    const approvalRequests: ToolApprovalRequest[] = []

    const observerExtension = defineExtension({
      name: 'test-observer',
      setup(api) {
        api.onToolCall((event) => {
          beforeCalls.push(event.toolName)
          return { action: 'allow' }
        })
      }
    })

    const harness = await createTestHarness({
      files: { 'app.ts': 'export const value = 1;\n' },
      tools: {
        includeTools: [],
        customTools: [registerTool(planTool), registerTool(applyTool)]
      },
      extensions: [observerExtension],
      policy: {
        approval: async (request) => {
          approvalRequests.push(request)
          return true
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
      // PlanEdits is read-only so no approval prompt fires.
      expect(approvalRequests).toEqual([])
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
      expect(approvalRequests.map((req) => req.toolName)).toEqual(['ApplyEditPlan'])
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
