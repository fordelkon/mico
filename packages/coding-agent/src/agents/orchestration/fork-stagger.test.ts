import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ChatProvider,
  type ChatProviderMessage,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import { DEFAULT_SUBAGENT_PROFILES, type SubagentStreamEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { defineAgentTool, registerTool } from '../../tools/contract/contract'
import { ToolRegistry } from '../../tools/registry/registry'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../../tools/filesystem/search-tool'
import { SubagentCoordinator } from './coordinator'
import { computeForkPrefixDigest, createForkStaggerPlan } from './planning/fork-stagger'
import { DEFAULT_FORK_STAGGER_MS } from './types'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

function makeProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

describe('Warm-prefix-aware fork stagger and early stream-start release', () => {
  it('user plans a forked batch when models, toolsets, or warm flags differ, then digests separate incompatible prefixes and skip warm entries', () => {
    expect(DEFAULT_FORK_STAGGER_MS).toBe(1_500)

    const prefix: readonly ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'System instructions' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Analyze the architecture' }] }
    ]

    const baseDigest = computeForkPrefixDigest(prefix)
    const modelADigest = computeForkPrefixDigest(prefix, {
      modelKey: 'model-a',
      toolNames: ['Glob', 'Read']
    })
    const modelBDigest = computeForkPrefixDigest(prefix, {
      modelKey: 'model-b',
      toolNames: ['Glob', 'Read']
    })
    const widerToolsDigest = computeForkPrefixDigest(prefix, {
      modelKey: 'model-a',
      toolNames: ['Bash', 'Glob', 'Read']
    })

    expect(baseDigest).toBe(computeForkPrefixDigest(prefix))
    expect(modelADigest).not.toBe(modelBDigest)
    expect(modelADigest).not.toBe(widerToolsDigest)

    const warmPlan = createForkStaggerPlan([
      { index: 0, effectiveContextMode: 'fork', prefixDigest: modelADigest, prefixCacheWarm: true },
      { index: 1, effectiveContextMode: 'fork', prefixDigest: modelADigest, prefixCacheWarm: true },
      { index: 2, effectiveContextMode: 'fork', prefixDigest: modelADigest, prefixCacheWarm: true }
    ])
    expect(warmPlan.every((slot) => !slot.isStaggerLeader && !slot.isStaggerFollower)).toBe(true)

    const coldPlan = createForkStaggerPlan([
      { index: 0, effectiveContextMode: 'fork', prefixDigest: modelADigest },
      { index: 1, effectiveContextMode: 'fork', prefixDigest: modelADigest },
      { index: 2, effectiveContextMode: 'fork', prefixDigest: modelBDigest },
      { index: 3, effectiveContextMode: 'fork', prefixDigest: modelBDigest }
    ])
    expect(coldPlan[0]?.isStaggerLeader).toBe(true)
    expect(coldPlan[1]?.isStaggerFollower).toBe(true)
    expect(coldPlan[2]?.isStaggerLeader).toBe(true)
    expect(coldPlan[3]?.isStaggerFollower).toBe(true)
  })

  it('user spawns 8 forked workers when prefixCacheWarm is true, then all workers launch concurrently with 0ms stagger', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-warm-fork-8-')
    const registry = new ToolRegistry(cwd, [
      registerTool(createReadTool()),
      registerTool(createGlobTool()),
      registerTool(createGrepTool())
    ])

    const enteredTasks: string[] = []
    const allEntered = Promise.withResolvers<void>()
    const releaseAll = Promise.withResolvers<void>()
    const events: SubagentStreamEvent[] = []

    const provider = makeProvider(async (request) => {
      const serialized = JSON.stringify(request.messages)
      const match = /WARM_WORKER_(\d+)/.exec(serialized)
      const label = match ? `WARM_WORKER_${match[1]}` : 'UNKNOWN'
      enteredTasks.push(label)
      if (enteredTasks.length === 8) {
        allEntered.resolve()
      }
      await releaseAll.promise
      return streamParts(
        { type: 'text-delta', id: 't1', delta: `Completed ${label}` },
        providerFinish({ reason: 'stop' })
      )
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'warm-fork-8',
      provider,
      parentRegistry: registry,
      maxActiveWorkers: 8,
      forkStaggerMs: 5_000,
      eventSink: { emit: (evt) => events.push(evt) },
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Parent system prompt.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Warm parent prefix.' }] }
        ],
        tools: registry.definitions,
        sessionId: 'parent-warm-session',
        prefixCacheWarm: true
      })
    })

    const spawnPromise = coordinator.spawn({
      agents: Array.from({ length: 8 }, (_, idx) => ({
        role: 'explorer' as const,
        task: `Inspect WARM_WORKER_${idx}`,
        contextMode: 'fork' as const
      }))
    })

    // Without advancing fake timers at all (t = 0ms), all 8 workers enter provider.stream!
    await allEntered.promise
    expect(enteredTasks).toHaveLength(8)
    expect(
      events.some((evt) => evt.type === 'event' && evt.event.payload?.phase === 'stagger_wait')
    ).toBe(false)

    releaseAll.resolve()
    const result = await spawnPromise
    expect(result.runs).toHaveLength(8)
    expect(result.runs.every((run) => run.state === 'completed')).toBe(true)
    expect(result.runs.every((run) => run.effectiveContextMode === 'fork')).toBe(true)
  })

  it('user spawns a cold-cache forked batch when leader starts a slow tool, then followers launch immediately before the tool finishes', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-cold-fork-early-release-')
    await writeFile(join(cwd, 'target.txt'), 'hello\n')

    const toolStarted = Promise.withResolvers<void>()
    const releaseSlowTool = Promise.withResolvers<void>()
    const followerEntered = Promise.withResolvers<void>()

    const slowInspectTool = registerTool(
      defineAgentTool({
        name: 'SlowInspect',
        description: 'Simulates a slow read-only inspection tool.',
        inputSchema: z.strictObject({ label: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute(input) {
          if (input.label === 'LEADER') {
            toolStarted.resolve()
            await releaseSlowTool.promise
          }
          return { output: `inspected:${input.label}` }
        }
      })
    )

    const registry = new ToolRegistry(cwd, [registerTool(createReadTool()), slowInspectTool])
    const explorerWithSlowTool = {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      allowedTools: ['Read', 'SlowInspect']
    }

    const enteredOrder: string[] = []
    const callCounts = new Map<string, number>()
    const provider = makeProvider(async (request) => {
      const text = JSON.stringify(request.messages)
      const isLeader = text.includes('COLD_LEADER')
      const workerTag = isLeader ? 'LEADER' : 'FOLLOWER'
      const step = (callCounts.get(workerTag) ?? 0) + 1
      callCounts.set(workerTag, step)

      if (step === 1) {
        enteredOrder.push(workerTag)
        if (workerTag === 'FOLLOWER') {
          followerEntered.resolve()
          return streamParts(
            { type: 'text-delta', id: 'f1', delta: 'Follower finished immediately.' },
            providerFinish({ reason: 'stop' })
          )
        }
        return streamParts(
          {
            type: 'tool-input-available',
            toolCallId: 'tc-slow-1',
            toolName: 'SlowInspect',
            input: { label: 'LEADER' }
          },
          providerFinish({ reason: 'tool-calls' })
        )
      }
      return streamParts(
        { type: 'text-delta', id: 'l2', delta: 'Leader finished after slow tool.' },
        providerFinish({ reason: 'stop' })
      )
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'cold-fork-early',
      provider,
      parentRegistry: registry,
      profiles: [explorerWithSlowTool],
      forkStaggerMs: 5_000,
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Cold cache prefix.' }] }
        ]
      })
    })

    const batchPromise = coordinator.spawn({
      agents: [
        { role: 'explorer', task: 'Run COLD_LEADER', contextMode: 'fork' },
        { role: 'explorer', task: 'Run COLD_FOLLOWER', contextMode: 'fork' }
      ]
    })

    // Leader finishes step-1 prefill and enters SlowInspect, which blocks on releaseSlowTool.
    // Follower must be released immediately at t = 0ms without advancing the 5,000ms stagger timer!
    await toolStarted.promise
    await followerEntered.promise
    expect(enteredOrder).toEqual(['LEADER', 'FOLLOWER'])

    releaseSlowTool.resolve()
    const outcome = await batchPromise
    expect(outcome.runs.map((r) => r.state)).toEqual(['completed', 'completed'])
  })
})
