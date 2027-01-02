import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import type { ContextProjectionSnapshot, TurnStartRequest } from '@mico/protocol/schemas'
import { afterEach, describe, expect, it } from 'vitest'
import { createReasoningSandwichExtension } from '../../extensions/builtin/reasoning-sandwich'
import { createExtensionRunner } from '../../extensions/runner'
import { defineExtension } from '../../extensions/types'
import { SessionModelProfile } from '../../runtime/session/model-profile'
import type { SessionStore, TurnRunHandle } from '../../ports/session-store'
import { createSessionRuntimeState, SessionRuntime } from '../../runtime/session/runtime'
import {
  collectTurnEvents,
  createMockTurnHandle,
  createTestModels,
  TEST_PROFILE
} from '../../runtime/__tests__/test-helpers'
import { TurnExecutor } from '../../runtime/turn/executor'
import { captureTurnContext } from '../../runtime/turn/capture'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

const executors: TurnExecutor[] = []

afterEach(async () => {
  for (const executor of executors.splice(0)) {
    executor.dispose()
    await executor.drain()
  }
  await removeTemporaryPaths()
})

describe('ContextBuilder runtime projection integration', () => {
  it('user admits MCP failure, handoff, and skill matches when stepping 1 to 2, then order stays identical and decisions carry forward', async () => {
    const cwd = await createTemporaryWorkspace('mico-admit-order-')
    for (const name of ['z-payroll', ...Array.from({ length: 8 }, (_, i) => `other-${i}`)]) {
      const base = join(cwd, '.agents/skills', name)
      await mkdir(base, { recursive: true })
      await writeFile(
        join(base, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name === 'z-payroll' ? 'Net salary calculation' : 'Chart layout '.repeat(60)}\n---\nProcedure`
      )
    }
    const userMsg = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Explain salary calculation' }]
    }
    const sessionState = createSessionRuntimeState()
    const captured = await captureTurnContext(
      userMsg,
      { cwd, projectId: 'project', contextMessages: undefined },
      {
        sessionId: 'sess-order',
        sessionState,
        mcp: {
          snapshot: async () => {
            throw new Error('MCP down')
          }
        },
        memories: {
          openContext: () => ({
            preferences: async () => {
              throw new Error('Memory DB offline')
            },
            search: async () => ({ records: [], truncated: false }),
            remember: async () => ({ scope: 'project', key: 'k', revision: 1, deleted: false }),
            forget: async () => ({ scope: 'project', key: 'k', revision: 1, deleted: true })
          })
        }
      },
      new AbortController().signal
    )

    const handle = {
      ...createMockTurnHandle(cwd),
      replayMessages: [userMsg],
      checkpointTaskProgress: {
        goal: 'Finish payroll audit',
        completed: ['Read spec'],
        next: ['Verify deductions'],
        blockers: []
      }
    }
    const turn = captured.accept(handle)
    const step1 = turn.prepareStep(turn.history, 'medium', true, undefined, {
      step: 1,
      maxSteps: 10,
      elapsedMs: 10
    })
    const step2 = turn.prepareStep(turn.history, 'medium', true, undefined, {
      step: 2,
      maxSteps: 10,
      elapsedMs: 25
    })

    // Step 1 and Step 2 messages MUST be byte-identical (no Step 1 -> Step 2 reordering cache bust!).
    expect(step2.request.messages).toEqual(step1.request.messages)
    expect(step2.projection?.pipeline.firstDivergenceIndex).toBeNull()
    expect(step2.projection?.pipeline.prefixCacheStableBlocks).toBe(step1.request.messages.length)

    // System prompt section anatomy populated on Block #0.
    expect(step1.projection?.blocks[0]?.sections?.length).toBeGreaterThan(0)
    expect(step1.projection?.blocks[0]?.sections?.some((s) => s.id === 'identity')).toBe(true)

    // Unavailable memory marked as skipped_policy instead of admitted, and memorySlots.unavailable is true.
    const memoryDecision = step1.projection?.decisions.find((d) => d.source === 'recalled_memory')
    expect(memoryDecision?.status).toBe('skipped_policy')
    expect(memoryDecision?.reason).toContain('unavailable')
    const memoryBlock = step1.projection?.blocks.find((b) => b.source === 'recalled_memory')
    expect(memoryBlock?.memorySlots?.unavailable).toBe(true)

    // Step 2 updates carried-forward decision reasons cleanly.
    const step2Handoff = step2.projection?.decisions.find((d) => d.source === 'task_handoff')
    expect(step2Handoff?.reason).toBe('Carried forward from step 1')
    const step2Matches = step2.projection?.decisions.find((d) => d.source === 'skill_suggestions')
    expect(step2Matches?.reason).toBe('Carried forward from step 1')

    // PlanFence & Young-Daly & SessionTaint live runtime guards populated.
    expect(step1.projection?.pipeline.planFence).toEqual({
      goal: 'Finish payroll audit',
      nextCount: 1,
      blockerCount: 0,
      staleFiles: [],
      staleMemories: []
    })
    expect(step1.projection?.pipeline.youngDaly).toEqual({
      stepsSinceLastVerify: 0,
      recommendedInterval: expect.any(Number),
      unverifiedModifiedFiles: 0
    })
    expect(step1.projection?.pipeline.sessionTaint).toEqual({
      privateDataRead: false,
      untrustedExternalIngested: false
    })
  })

  it('user overflows budget or overrides thinking via extension when running TurnExecutor, then overflow and override snapshots persist', async () => {
    const recordedSnapshots: ContextProjectionSnapshot[] = []

    const createRuntimeWithRecorder = (replayMsg: ChatProviderMessage): SessionStore => ({
      previewTurn: () => ({
        existing: false,
        profile: undefined,
        cwd: null,
        projectId: null,
        contextMessages: undefined,
        replayMessages: [replayMsg]
      }),
      beginTurn: (input) => {
        const handle: TurnRunHandle = {
          ...createMockTurnHandle(null),
          runId: 'run-budget-1',
          replayMessages: [replayMsg],
          profile: input.profile,
          recordContextProjection: (_stepIndex, projection) => {
            recordedSnapshots.push(projection)
          }
        }
        return handle
      },
      renameSessionIfCurrentTitle: () => null,
      getRetryProfile: () => TEST_PROFILE,
      getCompactionSource: () => null,
      getLatestCheckpointCoverage: () => 0,
      getDefaultProfile: () => null,
      updateDefaultProfile: () => {},
      updateDefaultProfileIfCurrent: () => {},
      beginCompaction: () => {},
      endCompaction: () => {},
      acceptContextCheckpoint: () => ({ checkpointEventId: 'cp-1' }),
      recordCompactionNotice: () => {}
    })

    // 1. StepBudgetExceeded STILL persists prepared.projection with pipeline.budgetExceeded = true!
    // Admission fits within 200 tokens; an extension inflates Step 1 over budget so StepBudgetExceeded fires in prepareStep.
    const shortOverflowMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Check budget' }]
    }
    const inflateExt = defineExtension({
      name: 'inflate-for-budget-test',
      setup(api) {
        api.onBeforeModelStep((event) => ({
          messages: [
            ...event.messages,
            { role: 'user', parts: [{ type: 'text', text: 'B'.repeat(2_000) }] }
          ]
        }))
      }
    })
    const overflowProvider = createFauxChatProvider({ responses: [fauxResponse('Never sent')] })
    const overflowRuntime = createRuntimeWithRecorder(shortOverflowMsg)
    const overflowRunner = await createExtensionRunner([inflateExt])
    const sessionRuntime = new SessionRuntime()
    const overflowExecutor = new TurnExecutor({
      profiles: new SessionModelProfile({
        models: createTestModels(overflowProvider),
        runtime: overflowRuntime
      }),
      runtime: overflowRuntime,
      requestApproval: async () => false,
      applicationInputBudgetTokens: 200,
      getSessionState: (sessionId) => sessionRuntime.forTurn(sessionId),
      getExtensionRunner: () => Promise.resolve(overflowRunner)
    })
    executors.push(overflowExecutor)

    const overflowReq: TurnStartRequest = {
      sessionId: 'sess-overflow',
      requestId: 'req-overflow',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Check budget' }] }
    }
    const overflowEvents = collectTurnEvents()
    overflowExecutor.startTurn({ ownerId: 'win-1', request: overflowReq }, overflowEvents.emit)
    await overflowEvents.terminal
    expect(overflowEvents.events.some((event) => event.type === 'error')).toBe(true)
    expect(recordedSnapshots.length).toBe(1)
    expect(recordedSnapshots[0]?.pipeline.budgetExceeded).toBe(true)

    // 2. Reasoning Sandwich extension override + activeExtensions telemetry captured cleanly.
    recordedSnapshots.length = 0
    const shortMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Hello' }]
    }
    const okProvider = createFauxChatProvider({
      responses: [fauxResponse('Done')],
      capabilities: {
        availability: 'supported',
        selectableEfforts: ['none', 'low', 'medium', 'high'],
        defaultEffort: 'medium'
      }
    })
    const okRuntime = createRuntimeWithRecorder(shortMsg)
    const customExt = defineExtension({
      name: 'custom-note-ext',
      setup(api) {
        api.onBeforeModelStep((event) => ({
          messages: [
            { role: 'user', parts: [{ type: 'text', text: 'Injected extension note' }] },
            ...event.messages
          ]
        }))
      }
    })
    const okRunner = await createExtensionRunner([
      createReasoningSandwichExtension({ planningEffort: 'high', allowBudgetMode: true }),
      customExt
    ])
    const okExecutor = new TurnExecutor({
      profiles: new SessionModelProfile({
        models: createTestModels(okProvider),
        runtime: okRuntime
      }),
      runtime: okRuntime,
      requestApproval: async () => false,
      getSessionState: (sessionId) => sessionRuntime.forTurn(sessionId),
      getExtensionRunner: () => Promise.resolve(okRunner)
    })
    executors.push(okExecutor)

    const okReq: TurnStartRequest = {
      sessionId: 'sess-ext',
      requestId: 'req-ext',
      thinkingEffort: 'low',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
    }
    const okEvents = collectTurnEvents()
    okExecutor.startTurn({ ownerId: 'win-1', request: okReq }, okEvents.emit)
    await okEvents.terminal
    expect(recordedSnapshots.length).toBe(1)
    expect(recordedSnapshots[0]?.pipeline.thinkingEffort).toBe('high')
    expect(recordedSnapshots[0]?.pipeline.thinkingEffortOriginal).toBe('low')
    expect(recordedSnapshots[0]?.pipeline.thinkingEffortOverrideReason).toContain(
      'reasoning-sandwich'
    )
    expect(recordedSnapshots[0]?.pipeline.activeExtensions).toEqual([
      'reasoning-sandwich',
      'custom-note-ext'
    ])
    expect(recordedSnapshots[0]?.blocks.some((b) => b.source === 'extension_context')).toBe(true)
  })
})
