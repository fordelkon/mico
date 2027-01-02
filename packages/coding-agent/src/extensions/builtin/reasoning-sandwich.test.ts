import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createTestHarness } from '../../testing'
import { createReasoningSandwichExtension } from './reasoning-sandwich'

describe('reasoning-sandwich', () => {
  it('user runs ReasoningSandwich when using a budget-mode provider or hitting test failures, then budget mode stays passive and failures escalate', async () => {
    // 1. Budget-mode provider (thinkingMode === 'budget') must stay passive (no mid-turn effort change).
    const budgetTest = await createTestHarness({
      files: { 'src/a.mjs': 'export const a = 1\n' },
      thinkingEffort: 'medium',
      extensions: [
        createReasoningSandwichExtension({
          provider: {
            getProtocolCapabilities: () => ({
              thinkingMode: 'budget',
              supportsStatefulContinuation: false,
              continuationRequiresOriginalToolCallIds: false
            })
          },
          planningEffort: 'high',
          implementationEffort: 'low',
          verificationEffort: 'high'
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 1', new_string: 'a = 2' },
            'e1'
          )
        ]),
        fauxResponse('Done on budget mode.')
      ]
    })

    try {
      await budgetTest.prompt('Update a.')
      expect(budgetTest.provider.getState().requests.map((req) => req.thinkingEffort)).toEqual([
        'medium',
        'medium'
      ])
    } finally {
      await budgetTest.cleanup()
    }

    // 2. Adaptive provider escalates from low -> high after 2 consecutive verification failures.
    const escalateTest = await createTestHarness({
      files: {
        'src/a.mjs': 'export const a = 1\n',
        'test/a.test.mjs': [
          "import test from 'node:test'",
          "import assert from 'node:assert/strict'",
          "import { a } from '../src/a.mjs'",
          "test('is 3', () => assert.equal(a, 3))"
        ].join('\n')
      },
      thinkingEffort: 'medium',
      extensions: [
        createReasoningSandwichExtension({
          provider: {
            getProtocolCapabilities: () => ({
              thinkingMode: 'adaptive',
              supportsStatefulContinuation: false,
              continuationRequiresOriginalToolCallIds: false
            })
          },
          planningEffort: 'high',
          implementationEffort: 'low',
          escalationEffort: 'high',
          escalateAfterVerifyFailures: 2,
          verificationEffort: 'xhigh'
        })
      ],
      responses: [
        // Step 1 (planning -> high): edit to 2
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 1', new_string: 'a = 2' },
            'e1'
          )
        ]),
        // Step 2 (impl -> low): test fails (#1)
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b1')]),
        // Step 3 (impl -> still low after 1 failure): test fails (#2)
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b2')]),
        // Step 4 (escalated -> high after 2 consecutive failures!): fix to 3
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 2', new_string: 'a = 3' },
            'e2'
          )
        ]),
        // Step 5 (still escalated -> high until test passes): run passing test
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b3')]),
        // Step 6 (verified clean -> xhigh): finish
        fauxResponse('Fixed after escalation.')
      ]
    })

    try {
      const result = await escalateTest.prompt('Make a equal 3.')
      expect(result.text).toBe('Fixed after escalation.')
      expect(escalateTest.provider.getState().requests.map((req) => req.thinkingEffort)).toEqual([
        'high',
        'low',
        'low',
        'high',
        'high',
        'xhigh'
      ])
    } finally {
      await escalateTest.cleanup()
    }
  })
})
