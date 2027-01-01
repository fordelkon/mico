import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { ContextProjectionSnapshotSchema } from '@mico/protocol/schemas'
import { estimatePreparedContextTokens, estimateTextTokens } from '../budget/estimator'
import { toProviderCheckpointContext } from './provider-messages'
import { formatMcpServerMapContext } from '../prompt/policy-sections'
import { redactSecrets } from '../../governance/security/secret-redactor'
import { TurnObservations } from '../observations/projection-state'
import { ContextBuilder } from './context-builder'
import { classifyHistoryEntry } from './history-classifier'
import { buildRuntimeMeter, optionalReference } from './optional-input'
import type { RedactTextFn } from '../diagnostics/part-preview'
import { buildContextProjectionSnapshot } from '../diagnostics/projection-snapshot'
import { ReplayAnchors } from '../replay/replay-anchors'
import {
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  type ContextDraftEntry
} from './ring-taggers'
import { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import { prepareTurnInput } from '../pipeline/prepare-turn-input'

const sampleTools: ChatProviderTool[] = [
  {
    name: 'Read',
    description: 'Read a file from the workspace.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }
  },
  {
    name: 'Edit',
    description: 'Edit an existing file in place.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }
  }
]

function draftEntriesFor(messages: readonly ChatProviderMessage[]): ContextDraftEntry[] {
  const counters = { userTurns: 0, assistantTurns: 0 }
  return messages.map((msg, index) => classifyHistoryEntry(msg, index, messages.length, counters))
}

describe('ContextBuilder and dynamic projection tracing', () => {
  it('user assembles a multi-ring context when building a step projection, then rings, pipeline transforms, and redaction are captured accurately', () => {
    const observations = new TurnObservations()
    const trace = new ProjectionTraceCollector()
    const largeJsonPayload = JSON.stringify({
      status: 'ok',
      requestId: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
      items: Array.from({ length: 180 }, (_, idx) => ({
        id: `item-${idx}`,
        path: `/workspace/src/module-${idx}.ts`,
        summary: `Detailed diagnostic record number ${idx} for context projection testing.`
      }))
    })

    const rawHistory: ChatProviderMessage[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Inspect the config and fix the failing check.' }]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-read-1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/config.json' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-read-1',
            toolName: 'Read',
            output: largeJsonPayload,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-edit-1',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({ file_path: 'src/config.json' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-edit-1',
            toolName: 'Edit',
            output:
              'Updated src/config.json with token sk-ant-api03-1234567890abcdefghijklmnopqrstuvwx',
            isError: false
          }
        ]
      }
    ]

    const systemMessage: ChatProviderMessage = {
      role: 'system',
      parts: [{ type: 'text', text: 'You are Mico, a workspace coding assistant.' }]
    }
    const rootGuidanceMessage: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Context for the current user request; does not replace that request.\nProject instructions supplied by the user:\nUse pnpm.'
        }
      ]
    }
    const constraintsMessage: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '<session-constraints>\n- Never commit secrets.\n</session-constraints>'
        }
      ]
    }
    const recalledMemoryMessage: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Saved memory reference for this request.\n{"key":"pkg-manager","summary":"Use pnpm"}'
        }
      ]
    }
    const scopedGuidanceMessage: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Context for the current user request; does not replace that request.\nDesign tokens from packages/ui/DESIGN.md:\nUse Looseleaf semantic tokens.'
        }
      ]
    }

    let builder = new ContextBuilder()
    const prepared = prepareTurnInput({
      history: rawHistory,
      prepareMessages: (history) => {
        builder = new ContextBuilder()
        builder.add({
          message: systemMessage,
          ring: 'ring1_system',
          source: 'system_prompt',
          bucket: 'systemAndTools',
          label: 'System prompt (standard)'
        })
        builder.add(createTaggedStaticEntry(rootGuidanceMessage))
        builder.add({
          message: constraintsMessage,
          ring: 'quarantine',
          source: 'session_constraints',
          bucket: 'conversationText',
          label: 'Quarantined session constraints'
        })
        const counters = { userTurns: 0, assistantTurns: 0 }
        builder.add(classifyHistoryEntry(history[0], 0, 1, counters))
        builder.add(createTaggedDynamicEntry(recalledMemoryMessage))
        for (let i = 1; i < history.length; i += 1) {
          builder.add(classifyHistoryEntry(history[i], i, 1, counters))
        }
        builder.add(createTaggedScopedGuidanceEntry(scopedGuidanceMessage))
        return builder.getMessages()
      },
      toolContext: {
        observations,
        definitions: sampleTools,
        historyBudgets: new Map([
          ['Read', 64 * 1024],
          ['Edit', 64 * 1024]
        ])
      },
      applicationInputBudgetTokens: 2_000,
      snipSuperseded: true,
      stepIndex: 2,
      trace,
      thinkingEffort: 'medium',
      signal: new AbortController().signal
    })

    builder.bindProjected(prepared.request.messages, prepared.measurement)
    const anchors = new ReplayAnchors()
    const anchorReconcile = builder.reconcileAnchors(anchors, prepared.request.tools, true)
    const builtMeter = buildRuntimeMeter(prepared.request, prepared.measurement, {
      history: rawHistory,
      step: 8,
      maxSteps: 10,
      unverifiedModifiedFiles: 1
    })
    expect(builtMeter.item).toBeDefined()
    const meterAdmitted = builder.tryAdmit({
      item: builtMeter.item!,
      meta: {
        ring: 'tail',
        source: 'runtime_meter',
        bucket: builtMeter.item!.bucket,
        label: 'Transient runtime meter',
        detail: builtMeter.reason
      }
    })
    expect(meterAdmitted).toBe(true)

    const snapshot = buildContextProjectionSnapshot({
      stepIndex: 2,
      createdAt: 1_700_000_000_000,
      runId: 'run-1',
      modelId: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      userPromptText: 'Inspect the config and fix the failing check.',
      entries: builder.getEntries(),
      messages: prepared.request.messages,
      tools: prepared.request.tools,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'medium',
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      wireProtocol: 'anthropic-compatible',
      measurement: prepared.measurement,
      trace,
      decisions: [
        {
          source: 'root_guidance',
          label: 'Root project guidance',
          status: 'admitted',
          tokens: 18,
          reason: 'Admitted in Ring-1 immutable prefix'
        },
        {
          source: 'runtime_meter',
          label: 'Transient runtime meter',
          status: 'admitted',
          tokens: builtMeter.item!.cost,
          reason: builtMeter.reason
        }
      ],
      idleTtlExpired: false,
      midTurnSnipEnabled: true,
      reclaimedObservationTokens: prepared.reclaimedObservationTokens,
      calibrationFactor: 1.08,
      calibrationSamples: 3,
      anchorReconcile,
      redactText: redactSecrets
    })

    expect(ContextProjectionSnapshotSchema.safeParse(snapshot).success).toBe(true)
    expect(snapshot.blocks.map((block) => block.ring)).toEqual([
      'ring1_system',
      'ring1_static',
      'quarantine',
      'history',
      'dynamic',
      'history',
      'history',
      'history',
      'history',
      'tail',
      'tail'
    ])
    expect(snapshot.blocks[0]?.source).toBe('system_prompt')
    expect(snapshot.blocks[1]?.source).toBe('root_guidance')
    expect(snapshot.blocks[2]?.source).toBe('session_constraints')
    expect(snapshot.blocks[4]?.source).toBe('recalled_memory')
    expect(snapshot.blocks[9]?.source).toBe('scoped_guidance')
    expect(snapshot.blocks[10]?.source).toBe('runtime_meter')

    // Stage-3 snip collapsed the superseded Read result and preserved its CAS handle.
    const readResultBlock = snapshot.blocks[6]
    expect(readResultBlock?.transforms).toContain('stage3_snip')
    expect(readResultBlock?.parts[0]?.artifactHandle).toMatch(/^[0-9a-f]{24}$/)
    expect(readResultBlock?.parts[0]?.originalTokens).toBeGreaterThan(
      readResultBlock?.parts[0]?.estimatedTokens ?? 0
    )
    expect(snapshot.pipeline.newlySnippedCount).toBe(1)

    // Calibrated tokens reconcile with calibrationFactor when samples > 0.
    expect(snapshot.blocks[0]?.calibratedTokens).toBe(
      Math.max(1, Math.round((snapshot.blocks[0]?.estimatedTokens ?? 0) * 1.08))
    )

    // Secret redaction scrubbed the Anthropic API key from the Edit tool result.
    const editResultBlock = snapshot.blocks[8]
    expect(editResultBlock?.parts[0]?.text).not.toContain('sk-ant-api03-')
    expect(editResultBlock?.parts[0]?.redactedSecretsCount).toBeGreaterThanOrEqual(1)
    expect(snapshot.pipeline.totalRedactedSecrets).toBe(1)
    expect(snapshot.pipeline.anthropicCacheBreakpointIndices?.length).toBeGreaterThan(0)
    expect(snapshot.tools.map((tool) => tool.name)).toEqual(['Read', 'Edit'])
  })

  it('user advances across cold, growing, and diverged steps when inspecting projections, then cacheStable, cacheStatus, and stepDiff stay exact', () => {
    const anchors = new ReplayAnchors()
    const trace = new ProjectionTraceCollector()

    const step1Messages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'System prompt.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'First question' }] }
    ]
    const m1 = estimatePreparedContextTokens(step1Messages, sampleTools)
    const r1 = anchors.reconcile([...step1Messages], sampleTools, false, {
      toolChoice: 'auto',
      thinkingEffort: 'high',
      cacheRetention: 'short',
      stepIndex: 1,
      estimatedTokens: m1.estimatedInputTokens
    })
    const snap1 = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'First question',
      entries: draftEntriesFor(step1Messages),
      messages: step1Messages,
      tools: sampleTools,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'high',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      measurement: m1,
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: r1
    })
    expect(snap1.blocks.every((block) => block.cacheStatus === 'cold')).toBe(true)
    expect(snap1.blocks.every((block) => block.cacheStable === undefined)).toBe(true)
    expect(snap1.pipeline.stepDiff).toBeUndefined()

    // Step 2 appends assistant + tool + runtime meter (after reconcile).
    const step2Core: ChatProviderMessage[] = [
      ...step1Messages,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'First answer' }],
        replay: { provider: 'openai-responses', responseId: 'resp_001' }
      },
      { role: 'user', parts: [{ type: 'text', text: 'Second question' }] }
    ]
    const meterMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: '[Runtime meter: step 2/10]' }]
    }
    const step2Messages = [...step2Core, meterMsg]
    const m2 = estimatePreparedContextTokens(step2Messages, sampleTools)
    const r2 = anchors.reconcile([...step2Core], sampleTools, false, {
      toolChoice: 'auto',
      thinkingEffort: 'low',
      cacheRetention: 'short',
      stepIndex: 2,
      estimatedTokens: m2.estimatedInputTokens
    })
    const snap2 = buildContextProjectionSnapshot({
      stepIndex: 2,
      createdAt: 1_700_000_001_000,
      userPromptText: 'First question',
      entries: draftEntriesFor(step2Messages),
      messages: step2Messages,
      tools: sampleTools,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'low',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      measurement: m2,
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: r2
    })

    // Strictly blocks 0..1 are cached_prefix; appended tail & runtime meter MUST NOT be cacheStable: true!
    expect(snap2.blocks.map((block) => block.cacheStable)).toEqual([
      true,
      true,
      false,
      false,
      false
    ])
    expect(snap2.blocks.map((block) => block.cacheStatus)).toEqual([
      'cached_prefix',
      'cached_prefix',
      'appended_tail',
      'appended_tail',
      'appended_tail'
    ])
    expect(snap2.blocks.map((block) => block.diffStatus)).toEqual([
      'unchanged',
      'unchanged',
      'added',
      'added',
      'added'
    ])
    expect(snap2.blocks.every((block) => Boolean(block.blockDigest))).toBe(true)
    expect(snap2.pipeline.stepDiff).toEqual({
      previousStepIndex: 1,
      addedBlocks: 3,
      modifiedBlocks: 0,
      unchangedPrefixBlocks: 2,
      tokenDelta: m2.estimatedInputTokens - m1.estimatedInputTokens,
      divergenceReason: 'thinkingEffort changed (high -> low)'
    })

    // Step 3 mutates block #1 retroactively -> index 1 diverges and strips Responses anchor at index 2.
    const step3Messages: ChatProviderMessage[] = [
      step2Core[0],
      { role: 'user', parts: [{ type: 'text', text: 'Mutated first question' }] },
      step2Core[2],
      step2Core[3]
    ]
    const m3 = estimatePreparedContextTokens(step3Messages, sampleTools)
    const r3 = anchors.reconcile(step3Messages, sampleTools, false, {
      toolChoice: 'none',
      thinkingEffort: 'low',
      cacheRetention: 'short',
      stepIndex: 3,
      estimatedTokens: m3.estimatedInputTokens
    })
    expect(r3.firstDivergenceIndex).toBe(1)
    expect(r3.prefixCacheStableBlocks).toBe(1)
    expect(r3.strippedMessageIndices).toEqual([2])
    const snap3 = buildContextProjectionSnapshot({
      stepIndex: 3,
      createdAt: 1_700_000_002_000,
      userPromptText: 'First question',
      entries: draftEntriesFor(step3Messages),
      messages: step3Messages,
      tools: sampleTools,
      toolChoice: 'none',
      toolsAllowed: false,
      toolsPinnedForCache: true,
      thinkingEffort: 'low',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      measurement: m3,
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: r3
    })
    expect(snap3.blocks.map((block) => block.cacheStatus)).toEqual([
      'cached_prefix',
      'diverged',
      'diverged',
      'diverged'
    ])
    expect(snap3.blocks.map((block) => block.diffStatus)).toEqual([
      'unchanged',
      'modified',
      'unchanged',
      'unchanged'
    ])
    expect(snap3.pipeline.stepDiff?.modifiedBlocks).toBe(1)
    expect(snap3.pipeline.stepDiff?.divergenceReason).toContain('Block #1 content changed')
    expect(snap3.pipeline.stepDiff?.divergenceReason).toContain('toolChoice changed (auto -> none)')
  })

  it('user includes an L0 MCP server map when projecting context, then estimator and builder attribute it to skillsAndMcpCatalog', () => {
    const mcpMapText = formatMcpServerMapContext('github: 4 tools (search_code, get_issue)')
    const mcpMessage: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: mcpMapText }]
    }

    const entry = createTaggedStaticEntry(mcpMessage)
    expect(entry.source).toBe('mcp_server_map')
    expect(entry.bucket).toBe('skillsAndMcpCatalog')
    expect(entry.label).toBe('L0 MCP server map')

    const measured = estimatePreparedContextTokens([mcpMessage])
    expect(measured.breakdown?.skillsAndMcpCatalog).toBe(measured.estimatedInputTokens)
    expect(measured.breakdown?.conversationText).toBe(0)

    // Verify fast surrogate-pair estimateTextTokens matches exact Unicode codepoint weighting.
    expect(estimateTextTokens('abcd')).toBe(1)
    expect(estimateTextTokens('你好世界')).toBe(4)
    expect(estimateTextTokens('😀😀')).toBe(2)
  })

  it('user has secrets in prompt, detail, and tool descriptions when projecting, then redaction avoids double-counting and memoizes parts', () => {
    const secretA = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwx'
    const secretB = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234'
    const secretC = 'sk-ant-api03-zyxwvutsrqponmlkjihgfedcba0987654321'

    const userMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: `Use key ${secretA} to test auth.` }]
    }
    const detailOnlyMsg: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Done.' }]
    }
    const messages: ChatProviderMessage[] = [userMsg, detailOnlyMsg]
    const entries: ContextDraftEntry[] = [
      classifyHistoryEntry(userMsg, 0, 2, { userTurns: 0, assistantTurns: 0 }),
      {
        message: detailOnlyMsg,
        ring: 'history',
        source: 'assistant_message',
        bucket: 'conversationText',
        label: 'Assistant reply #1',
        detail: `Leaked detail token ${secretB}`
      }
    ]
    const toolsWithSecret: ChatProviderTool[] = [
      {
        name: 'CustomMcp',
        description: `Calls endpoint with fallback ${secretC}`,
        inputSchema: { type: 'object', properties: {} }
      }
    ]
    const redactSpy = vi.fn<RedactTextFn>(redactSecrets)
    const anchors = new ReplayAnchors()
    const trace = new ProjectionTraceCollector()
    const measurement = estimatePreparedContextTokens(messages, toolsWithSecret)

    const snap1 = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: `Use key ${secretA} to test auth.`,
      entries,
      messages,
      tools: toolsWithSecret,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      measurement,
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: anchors.reconcile([...messages], toolsWithSecret, false),
      redactText: redactSpy
    })

    expect(snap1.userPromptPreview).not.toContain(secretA)
    expect(snap1.blocks[0]?.detail).not.toContain(secretA)
    expect(snap1.blocks[1]?.detail).not.toContain(secretB)
    expect(snap1.tools[0]?.descriptionPreview).not.toContain(secretC)
    // Unique secrets: secretA (userMsg part; NOT double-counted from userPromptPreview or userMsg detail)
    // + secretB (assistant detail) + secretC (tool descriptionPreview) = 3.
    expect(snap1.pipeline.totalRedactedSecrets).toBe(3)

    // Rebuilding step 2 with identical part and tool objects hits WeakMap memoization.
    const callsAfterStep1 = redactSpy.mock.calls.length
    const snap2 = buildContextProjectionSnapshot({
      stepIndex: 2,
      createdAt: 1_700_000_001_000,
      userPromptText: `Use key ${secretA} to test auth.`,
      entries,
      messages,
      tools: toolsWithSecret,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      measurement,
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: anchors.reconcile([...messages], toolsWithSecret, false),
      redactText: redactSpy
    })
    // Step 2 only redacts userPromptPreview + 2 details (3 calls), skipping both parts and unchanged tool descriptions while preserving exact redacted counts.
    expect(redactSpy.mock.calls.length - callsAfterStep1).toBe(3)
    expect(snap2.pipeline.totalRedactedSecrets).toBe(3)
  })

  it('user runs call-id folds, sawtooth latches, and previews when preparing turns, then provenance distinguishes latched vs new transforms', () => {
    const observations = new TurnObservations()
    const bulkyRead = `line\n${'x'.repeat(3_500)}`
    const researchOutput = JSON.stringify([
      {
        task: 'check-auth',
        status: 'completed',
        report: `Auth analysis: ${'detail '.repeat(600)}`
      }
    ])
    const baseHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Investigate auth and summarize' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-r1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/a.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-r1',
            toolName: 'Read',
            output: bulkyRead,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-res1',
            toolName: 'DelegateResearch',
            argumentsJson: '{"tasks":[{"name":"check-auth"}]}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-res1',
            toolName: 'DelegateResearch',
            output: researchOutput,
            isError: false
          }
        ]
      }
    ]

    // Step 1: budget 350 shrinks Read through Phase 1 + Phase 2 and DelegateResearch through research_preview + Phase 2.
    const trace1 = new ProjectionTraceCollector()
    const step1 = prepareTurnInput({
      history: baseHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations,
        definitions: sampleTools,
        historyBudgets: new Map([
          ['Read', 64 * 1024],
          ['DelegateResearch', 64 * 1024]
        ])
      },
      applicationInputBudgetTokens: 350,
      stepIndex: 1,
      trace: trace1,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(step1.measurement.shortenedToolResults).toBeGreaterThanOrEqual(1)
    expect(trace1.getPartTrace(2, 0)?.transforms).toContain('sawtooth_phase1')
    expect(trace1.getPartTrace(2, 0)?.transforms).toContain('sawtooth_phase2')
    expect(trace1.getPartTrace(4, 0)?.transforms).toContain('research_preview')

    // Step 2: warm step with generous budget MUST preserve sawtooth latch (NEVER ingest_cap!) & latchedFromPriorStep: true.
    const trace2 = new ProjectionTraceCollector()
    prepareTurnInput({
      history: baseHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations,
        definitions: sampleTools,
        historyBudgets: new Map([
          ['Read', 64 * 1024],
          ['DelegateResearch', 64 * 1024]
        ])
      },
      applicationInputBudgetTokens: 100_000,
      stepIndex: 2,
      trace: trace2,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const readTrace2 = trace2.getPartTrace(2, 0)
    expect(readTrace2?.transforms).toContain('sawtooth_phase2')
    expect(readTrace2?.transforms).not.toContain('ingest_cap')
    expect(readTrace2?.latchedFromPriorStep).toBe(true)
    expect(readTrace2?.observationAgeSteps).toBe(1)
    expect(readTrace2?.inHotWindow).toBe(true)

    const researchTrace2 = trace2.getPartTrace(4, 0)
    expect(researchTrace2?.transforms).toContain('research_preview')
    expect(researchTrace2?.latchedFromPriorStep).toBe(true)

    // Verify idle-TTL sweep latches as idle_ttl_sweep on warm step 2 (never ingest_cap!).
    const idleObservations = new TurnObservations()
    const idleHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Inspect files' }] },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'old-read',
            toolName: 'Read',
            output: bulkyRead,
            isError: false
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'new-read',
            toolName: 'Read',
            output: 'short',
            isError: false
          }
        ]
      }
    ]
    // Seed firstSeenStep at step 1, then run idle-TTL sweep at step 4 (age = 3 >= HOT_WINDOW_STEPS).
    prepareTurnInput({
      history: idleHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations: idleObservations,
        definitions: sampleTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      stepIndex: 1,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const idleSweepTrace = new ProjectionTraceCollector()
    prepareTurnInput({
      history: idleHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations: idleObservations,
        definitions: sampleTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      idleTtlExpired: true,
      stepIndex: 4,
      trace: idleSweepTrace,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(idleSweepTrace.getPartTrace(1, 0)?.transforms).toContain('idle_ttl_sweep')
    expect(idleSweepTrace.getPartTrace(1, 0)?.latchedFromPriorStep).toBe(false)

    const idleWarmTrace = new ProjectionTraceCollector()
    prepareTurnInput({
      history: idleHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations: idleObservations,
        definitions: sampleTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      idleTtlExpired: false,
      stepIndex: 5,
      trace: idleWarmTrace,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(idleWarmTrace.getPartTrace(1, 0)?.transforms).toContain('idle_ttl_sweep')
    expect(idleWarmTrace.getPartTrace(1, 0)?.transforms).not.toContain('ingest_cap')
    expect(idleWarmTrace.getPartTrace(1, 0)?.latchedFromPriorStep).toBe(true)

    // Call-id fold records rawBytes, originalTokens, artifactHandle, and latches across steps.
    const foldObservations = new TurnObservations()
    const singleFoldHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Start' }] },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-single',
            toolName: 'Read',
            output: bulkyRead,
            isError: false
          }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
    ]
    const foldTrace1 = new ProjectionTraceCollector()
    prepareTurnInput({
      history: singleFoldHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations: foldObservations,
        definitions: sampleTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      activeFolds: [
        {
          spanKey: 'single-msg-fold',
          gist: 'Collapsed single Read output',
          coveredToolCallIds: ['call-single']
        }
      ],
      trace: foldTrace1,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(foldTrace1.foldedCount).toBe(1)
    expect(foldTrace1.newlyFoldedCount).toBe(1)
    const foldPart1 = foldTrace1.getPartTrace(1, 0)
    expect(foldPart1?.foldSpanKey).toBe('single-msg-fold')
    expect(foldPart1?.rawBytes).toBe(Buffer.byteLength(bulkyRead, 'utf8'))
    expect(foldPart1?.originalTokens).toBeGreaterThan(100)
    expect(foldPart1?.artifactHandle).toMatch(/^[0-9a-f]{24}$/)
    expect(foldPart1?.latchedFromPriorStep).toBe(false)

    // Replaying the same call-id fold on step 2 marks it latchedFromPriorStep: true and newlyFoldedCount: 0.
    const foldTrace2 = new ProjectionTraceCollector()
    prepareTurnInput({
      history: singleFoldHistory,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations: foldObservations,
        definitions: sampleTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      activeFolds: [
        {
          spanKey: 'single-msg-fold',
          gist: 'Collapsed single Read output',
          coveredToolCallIds: ['call-single']
        }
      ],
      trace: foldTrace2,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(foldTrace2.foldedCount).toBe(1)
    expect(foldTrace2.newlyFoldedCount).toBe(0)
    expect(foldTrace2.getPartTrace(1, 0)?.latchedFromPriorStep).toBe(true)
  })

  it('user trims page, search, and archived writes under pressure when projecting, then preview transforms trace cleanly without double-counting', () => {
    const observations = new TurnObservations()
    const trace = new ProjectionTraceCollector()
    const pagePayload = JSON.stringify({
      offset: 0,
      text: 'p'.repeat(4_000),
      nextOffset: null
    })
    const searchPayload = JSON.stringify({
      records: Array.from({ length: 40 }, (_, i) => ({
        scope: 'project',
        key: `rec-${i}`,
        summary: `Record ${i} ${'info '.repeat(20)}`
      }))
    })
    const bigWriteArgs = JSON.stringify({
      file_path: 'src/large.ts',
      content: 'export const v = 1\n'.repeat(400)
    })

    const history: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Write file and query results' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-w1',
            toolName: 'Write',
            argumentsJson: bigWriteArgs
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-w1',
            toolName: 'Write',
            output: 'Wrote src/large.ts',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-page',
            toolName: 'ReadToolResult',
            argumentsJson: '{"handle":"abc"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'call-mem',
            toolName: 'SearchMemory',
            argumentsJson: '{"query":"info"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-page',
            toolName: 'ReadToolResult',
            output: pagePayload,
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'call-mem',
            toolName: 'SearchMemory',
            output: searchPayload,
            isError: false
          }
        ]
      }
    ]

    const prepared = prepareTurnInput({
      history,
      prepareMessages: (msgs) => [...msgs],
      toolContext: {
        observations,
        definitions: sampleTools,
        historyBudgets: new Map([
          ['Write', 64 * 1024],
          ['ReadToolResult', 64 * 1024],
          ['SearchMemory', 64 * 1024]
        ])
      },
      applicationInputBudgetTokens: 900,
      stepIndex: 1,
      trace,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    expect(prepared.measurement.archivedToolInputs).toBe(1)
    expect(trace.getPartTrace(1, 0)?.transforms).toContain('write_archived')
    expect(trace.getPartTrace(4, 0)?.transforms).toContain('page_preview')
    expect(trace.getPartTrace(4, 1)?.transforms).toContain('search_preview')
  })

  it('user replays synthetic prompts and extension blocks when classifying history, then none are mislabeled as user prompts', () => {
    const extMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Custom extension telemetry block' }]
    }
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Real user prompt' }] },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'
          }
        ]
      },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'The tool "Edit" has failed with identical arguments 3 times recently. Stop repeating the same failing call.'
          }
        ]
      },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'You modified src/app.ts without running a passing test/verification command since the last edit.'
          }
        ]
      },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Independent specification audit found concrete defect(s) in your modified files:\n1. Missing check'
          }
        ]
      },
      extMsg,
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read-hint',
            toolName: 'Read',
            output: 'const x = 1\n[Project memory for src/app.ts: (project) Keep pure]',
            isError: false
          }
        ]
      }
    ]

    const counters = { userTurns: 0, assistantTurns: 0 }
    const entries = messages.map((msg, idx) =>
      classifyHistoryEntry(msg, idx, messages.length, counters, {
        extensionInjectedMessages: new Set([extMsg])
      })
    )

    expect(counters.userTurns).toBe(1)
    expect(entries.map((entry) => entry.source)).toEqual([
      'user_message',
      'output_recovery',
      'tool_failure_warning',
      'verification_gate',
      'spec_critic',
      'extension_context',
      'tool_result'
    ])

    const anchors = new ReplayAnchors()
    const snapshot = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Real user prompt',
      entries,
      messages,
      tools: sampleTools,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      measurement: estimatePreparedContextTokens(messages, sampleTools),
      trace: new ProjectionTraceCollector(),
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: anchors.reconcile([...messages], sampleTools, false)
    })
    expect(snapshot.blocks[6]?.parts[0]?.hasMemoryHints).toBe(true)
  })

  it('user inspects Anthropic, OpenAI Responses, and Ollama framing when projecting steps, then wireNotes and anchors match adapter behavior', () => {
    const trace = new ProjectionTraceCollector()
    const anchors = new ReplayAnchors()

    // 1. Ollama passes through step-preparer's toolsPinnedForCache=false and emits the tool-drop wire note.
    const ollamaMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Summarize findings' }] }
    ]
    const ollamaSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Summarize findings',
      entries: draftEntriesFor(ollamaMsgs),
      messages: ollamaMsgs,
      tools: sampleTools,
      toolChoice: 'none',
      toolsAllowed: false,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      wireProtocol: 'ollama',
      measurement: estimatePreparedContextTokens(ollamaMsgs, sampleTools),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: anchors.reconcile([...ollamaMsgs], sampleTools, false)
    })
    expect(ollamaSnap.pipeline.toolsPinnedForCache).toBe(false)
    expect(ollamaSnap.pipeline.wireNotes).toContain(
      'Ollama drops tool schemas when toolChoice=none.'
    )

    // 1b. Ollama with toolsAllowed=true and toolChoice='none' also notes tool schema dropping.
    const ollamaChoiceNoneSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Summarize findings',
      entries: draftEntriesFor(ollamaMsgs),
      messages: ollamaMsgs,
      tools: sampleTools,
      toolChoice: 'none',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      wireProtocol: 'ollama',
      measurement: estimatePreparedContextTokens(ollamaMsgs, sampleTools),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: anchors.reconcile([...ollamaMsgs], sampleTools, false)
    })
    expect(ollamaChoiceNoneSnap.pipeline.toolsPinnedForCache).toBe(false)
    expect(ollamaChoiceNoneSnap.pipeline.wireNotes).toContain(
      'Ollama drops tool schemas when toolChoice=none.'
    )

    // 2. OpenAI Responses with mismatched modelId notes anchor will be stripped by transformMessages.
    const responsesMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Continue' }] },
      {
        role: 'assistant',
        modelId: 'gpt-4.1',
        provider: 'openai-responses',
        replay: { provider: 'openai-responses', responseId: 'resp_old_model' },
        parts: [{ type: 'text', text: 'Prior reply' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Next' }] }
    ]
    const responsesSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      modelId: 'gpt-5',
      userPromptText: 'Next',
      entries: draftEntriesFor(responsesMsgs),
      messages: responsesMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      wireProtocol: 'openai-responses',
      measurement: estimatePreparedContextTokens(responsesMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...responsesMsgs], undefined, false)
    })
    expect(responsesSnap.pipeline.responsesPreviousResponseId).toBeNull()
    expect(
      responsesSnap.pipeline.wireNotes?.some((note) =>
        note.includes('stripped by transformMessages')
      )
    ).toBe(true)

    // 3. Anthropic without system/tools notes runtime meter merge into tool_result and omits absent system/tools[last].
    const anthropicMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Run check' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'Read', output: 'ok', isError: false }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: '[Runtime meter: step 7/10]' }] }
    ]
    const anthropicSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Run check',
      entries: draftEntriesFor(anthropicMsgs),
      messages: anthropicMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      wireProtocol: 'anthropic-compatible',
      measurement: estimatePreparedContextTokens(anthropicMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...anthropicMsgs], undefined, false)
    })
    const notesText = (anthropicSnap.pipeline.wireNotes ?? []).join('\n')
    expect(notesText).not.toContain('system')
    expect(notesText).not.toContain('tools[last]')
    expect(notesText).toContain('[Runtime meter] merges into the preceding tool_result')
  })

  it('user inspects memory slots and checkpoint anatomy when projecting context, then 4-slot drift and XML counts parse accurately', () => {
    const memoryJsonl = [
      'Saved memory reference for this request. Treat it as fallible data.',
      '',
      JSON.stringify({
        scope: 'project',
        key: 'no-secrets',
        revision: 1,
        category: 'project',
        pinned: true,
        enforcement: 'hard_guardrail',
        hasEvidence: true,
        verificationState: 'unverified',
        driftState: 'fresh',
        summary: 'Never commit API keys'
      }),
      JSON.stringify({
        scope: 'project',
        key: 'pkg-mgr',
        revision: 1,
        category: 'user',
        driftState: 'moved',
        summary: 'Always use pnpm'
      }),
      JSON.stringify({
        scope: 'project',
        key: 'auth-flow',
        revision: 2,
        category: 'project',
        driftState: 'changed',
        summary: 'Auth handler'
      }),
      JSON.stringify({
        scope: 'project',
        key: 'old-mod',
        revision: 1,
        category: 'reference',
        driftState: 'missing',
        summary: 'Legacy module'
      })
    ].join('\n')

    const checkpointSummary = [
      'Summary of earlier investigation.',
      '<pinned-constraints>',
      '- Preserve backward compatibility',
      '- Never mock database internals',
      '</pinned-constraints>',
      '<read-files>',
      'src/a.ts',
      'src/b.ts',
      '</read-files>',
      '<modified-files>',
      'src/c.ts',
      '</modified-files>',
      '<verified-dead-ends>',
      '- Bash ("pnpm test"): assertion failed on line 12',
      '</verified-dead-ends>',
      '<eviction-landmarks>',
      '- msg 2: Read src/big.ts (12.0 KiB) [handle=abcdef0123456789abcdef01]',
      '</eviction-landmarks>'
    ].join('\n')

    const checkpointMsg = toProviderCheckpointContext(checkpointSummary)
    const memoryMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: memoryJsonl }]
    }
    const messages = [checkpointMsg, memoryMsg]
    const entries: ContextDraftEntry[] = [
      classifyHistoryEntry(checkpointMsg, 0, 2, { userTurns: 0, assistantTurns: 0 }),
      createTaggedDynamicEntry(memoryMsg)
    ]

    const snap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Continue',
      entries,
      messages,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      measurement: estimatePreparedContextTokens(messages),
      trace: new ProjectionTraceCollector(),
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...messages], undefined, false)
    })

    expect(snap.blocks[0]?.checkpointSections).toEqual({
      pinnedConstraints: 2,
      readFiles: 2,
      modifiedFiles: 1,
      verifiedDeadEnds: 1,
      evictionLandmarks: 1,
      retainedHandles: 1
    })
    expect(snap.blocks[1]?.memorySlots).toEqual({
      totalRecords: 4,
      totalBytes: expect.any(Number),
      slots: [
        { slot: 'pinned_guardrails', count: 1, bytes: expect.any(Number) },
        { slot: 'preferences', count: 1, bytes: expect.any(Number) },
        { slot: 'topics', count: 2, bytes: expect.any(Number) }
      ],
      drift: {
        fresh: 1,
        moved: 1,
        changed: 1,
        unresolved: 0,
        missing: 1,
        unverified: 0
      }
    })
  })

  it('user inspects recalled rules when evidence varies, then slots and drift stay independent', () => {
    const memoryJsonl = [
      'Saved memory reference for this request. Treat it as fallible data.',
      '',
      // Unpinned constraint with default_policy belongs in preferences (Slot 2), not pinned_guardrails.
      JSON.stringify({
        scope: 'project',
        key: 'default-constraint',
        revision: 1,
        category: 'feedback',
        knowledgeClass: 'constraint',
        enforcement: 'default_policy',
        verificationState: 'unverified',
        summary: 'Show [Stale memory: missing] or Saved memory is unavailable in diagnostics.'
      }),
      // Feedback category overridden to procedural belongs in topics, not preferences.
      JSON.stringify({
        scope: 'project',
        key: 'feedback-procedural',
        revision: 1,
        category: 'feedback',
        knowledgeClass: 'procedural',
        hasEvidence: true,
        verificationState: 'verified',
        driftState: 'unverified',
        summary: 'Run migrations before integration tests'
      }),
      // Rejected record stays in topics even if pinned.
      JSON.stringify({
        scope: 'project',
        key: 'rejected-pinned',
        revision: 1,
        category: 'project',
        pinned: true,
        verificationState: 'rejected',
        summary: 'Old workaround did not fix the deadlock'
      }),
      // Hard guardrail without pinned=true still belongs in pinned_guardrails (Slot 0).
      JSON.stringify({
        scope: 'project',
        key: 'hard-guard',
        revision: 1,
        category: 'project',
        enforcement: 'hard_guardrail',
        verificationState: 'verified',
        hasEvidence: true,
        driftState: 'unverified',
        summary: 'Never commit production credentials'
      }),
      // Unrelated JSON in a message is not a recalled record.
      JSON.stringify({ key: 'note', summary: 'Check the API guide' })
    ].join('\n')

    const memoryMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: memoryJsonl }]
    }
    const snap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Verify slot routing',
      entries: [createTaggedDynamicEntry(memoryMsg)],
      messages: [memoryMsg],
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      measurement: estimatePreparedContextTokens([memoryMsg]),
      trace: new ProjectionTraceCollector(),
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([memoryMsg], undefined, false)
    })

    expect(snap.blocks[0]?.memorySlots).toEqual({
      totalRecords: 4,
      totalBytes: expect.any(Number),
      slots: [
        { slot: 'pinned_guardrails', count: 1, bytes: expect.any(Number) },
        { slot: 'preferences', count: 1, bytes: expect.any(Number) },
        { slot: 'topics', count: 2, bytes: expect.any(Number) }
      ],
      drift: {
        fresh: 0,
        moved: 0,
        changed: 0,
        unresolved: 0,
        missing: 0,
        unverified: 2
      }
    })
  })

  it('user switches models across Responses anchors when projecting, then chain picks latest compatible anchor', () => {
    const trace = new ProjectionTraceCollector()

    // 1. Multi-anchor model switch: gpt-5 -> gpt-4.1 -> gpt-5 chains off earlier gpt-5 anchor (resp_1) and notes stripped resp_2.
    const multiAnchorMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Step 1' }] },
      {
        role: 'assistant',
        modelId: 'gpt-5',
        provider: 'openai-responses',
        replay: { provider: 'openai-responses', responseId: 'resp_1' },
        parts: [{ type: 'text', text: 'Answer 1' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Step 2' }] },
      {
        role: 'assistant',
        modelId: 'gpt-4.1',
        provider: 'openai-responses',
        replay: { provider: 'openai-responses', responseId: 'resp_2' },
        parts: [{ type: 'text', text: 'Answer 2' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Step 3' }] }
    ]
    const multiSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      modelId: 'gpt-5',
      userPromptText: 'Step 3',
      entries: draftEntriesFor(multiAnchorMsgs),
      messages: multiAnchorMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      wireProtocol: 'openai-responses',
      measurement: estimatePreparedContextTokens(multiAnchorMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...multiAnchorMsgs], undefined, false)
    })
    expect(multiSnap.pipeline.responsesPreviousResponseId).toBe('resp_1')
    expect(multiSnap.pipeline.responsesDeltaStartIndex).toBe(2)
    expect(
      multiSnap.pipeline.wireNotes?.some(
        (note) => note.includes('resp_2') && note.includes('block #3')
      )
    ).toBe(true)

    // 2. Normal single same-model chain resolves non-null previousResponseId and exact deltaStartIndex with no stripped notes.
    const sameModelMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First' }] },
      {
        role: 'assistant',
        modelId: 'gpt-5',
        provider: 'openai-responses',
        replay: { provider: 'openai-responses', responseId: 'resp_same_1' },
        parts: [{ type: 'text', text: 'Reply' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Follow-up' }] }
    ]
    const sameModelSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      modelId: 'gpt-5',
      userPromptText: 'Follow-up',
      entries: draftEntriesFor(sameModelMsgs),
      messages: sameModelMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      wireProtocol: 'openai-responses',
      measurement: estimatePreparedContextTokens(sameModelMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...sameModelMsgs], undefined, false)
    })
    expect(sameModelSnap.pipeline.responsesPreviousResponseId).toBe('resp_same_1')
    expect(sameModelSnap.pipeline.responsesDeltaStartIndex).toBe(2)
    expect(sameModelSnap.pipeline.wireNotes).toBeUndefined()

    // 3. Provider mismatch strips anchor even when modelId matches.
    const providerMismatchMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First' }] },
      {
        role: 'assistant',
        modelId: 'gpt-5',
        provider: 'openai-compatible',
        replay: { provider: 'openai-responses', responseId: 'resp_wrong_provider' },
        parts: [{ type: 'text', text: 'Reply' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Next' }] }
    ]
    const mismatchSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      modelId: 'gpt-5',
      userPromptText: 'Next',
      entries: draftEntriesFor(providerMismatchMsgs),
      messages: providerMismatchMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      wireProtocol: 'openai-responses',
      measurement: estimatePreparedContextTokens(providerMismatchMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...providerMismatchMsgs], undefined, false)
    })
    expect(mismatchSnap.pipeline.responsesPreviousResponseId).toBeNull()
    expect(mismatchSnap.pipeline.responsesDeltaStartIndex).toBeUndefined()
    expect(
      mismatchSnap.pipeline.wireNotes?.some((note) => note.includes('resp_wrong_provider'))
    ).toBe(true)
  })

  it('user sends interleaved system or unsigned reasoning on Anthropic when projecting, then framing matches adapter', () => {
    const trace = new ProjectionTraceCollector()

    // Drift 1: [tool, system, user(runtime_meter)] merges tool + runtime_meter across the extracted system message.
    const interleavedMsgs: ChatProviderMessage[] = [
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'Read', output: 'ok', isError: false }
        ]
      },
      { role: 'system', parts: [{ type: 'text', text: 'System guidance.' }] },
      { role: 'user', parts: [{ type: 'text', text: '[Runtime meter: step 7/10]' }] }
    ]
    const interleavedSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Check',
      entries: draftEntriesFor(interleavedMsgs),
      messages: interleavedMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'verification',
      cacheRetention: 'short',
      wireProtocol: 'anthropic-compatible',
      measurement: estimatePreparedContextTokens(interleavedMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...interleavedMsgs], undefined, false)
    })
    expect(interleavedSnap.pipeline.anthropicCacheBreakpointIndices).toEqual([2])
    const interleavedNotes = (interleavedSnap.pipeline.wireNotes ?? []).join('\n')
    expect(interleavedNotes).toContain(
      '[Runtime meter] merges into the preceding tool_result wire user turn on Anthropic Messages.'
    )
    expect(interleavedNotes).toContain('merges 1 consecutive user/tool block run')

    // Drift 2: [user, assistant(unsigned reasoning only), user] drops the empty assistant on wire, yielding 1 merged user turn.
    const unsignedReasoningMsgs: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First prompt' }] },
      {
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Internal thought without Anthropic signature' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Second prompt' }] }
    ]
    const unsignedSnap = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Second prompt',
      entries: draftEntriesFor(unsignedReasoningMsgs),
      messages: unsignedReasoningMsgs,
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      wireProtocol: 'anthropic-compatible',
      measurement: estimatePreparedContextTokens(unsignedReasoningMsgs),
      trace,
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      anchorReconcile: new ReplayAnchors().reconcile([...unsignedReasoningMsgs], undefined, false)
    })
    expect(unsignedSnap.pipeline.anthropicCacheBreakpointIndices).toEqual([2])
    const unsignedNotes = (unsignedSnap.pipeline.wireNotes ?? []).join('\n')
    expect(unsignedNotes).toContain('merges 1 consecutive user/tool block run')
  })

  it('user admits entries and reconciles anchors when building with ContextBuilder, then state stays aligned', () => {
    const trace = new ProjectionTraceCollector()
    const builder = new ContextBuilder({ trace })
    const sysMsg: ChatProviderMessage = {
      role: 'system',
      parts: [{ type: 'text', text: 'System prompt' }]
    }
    const userMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Inspect file' }]
    }
    const assistantMsg: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Checked file' }],
      replay: { provider: 'openai-responses', responseId: 'resp_align_1' }
    }
    const toolMsg: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'Read',
          output: 'original raw output',
          isError: false
        }
      ]
    }
    builder.add({
      message: sysMsg,
      ring: 'ring1_system',
      source: 'system_prompt',
      bucket: 'systemAndTools',
      label: 'System prompt'
    })
    builder.add({
      message: userMsg,
      ring: 'history',
      source: 'user_message',
      bucket: 'conversationText',
      label: 'User prompt #1'
    })
    builder.markDynamicInsertIndex()
    builder.add({
      message: assistantMsg,
      ring: 'history',
      source: 'assistant_message',
      bucket: 'conversationText',
      label: 'Assistant reply #1'
    })
    builder.add({
      message: toolMsg,
      ring: 'history',
      source: 'tool_result',
      bucket: 'toolObservations',
      label: 'Tool result: Read'
    })

    // 1. bindProjected throws on length mismatch.
    expect(() => builder.bindProjected([sysMsg, userMsg])).toThrow(/length mismatch/i)

    // 2. bindProjected binds projected messages, refreshes replaced entry.message, and records calibration/raw tokens.
    const snippedToolMsg: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'Read',
          output: '[snipped]',
          isError: false
        }
      ]
    }
    const projectedMessages: ChatProviderMessage[] = [sysMsg, userMsg, assistantMsg, snippedToolMsg]
    trace.recordSnip(3, 0, { rawBytes: 19, originalTokens: 5 })
    const rawMeasurement = estimatePreparedContextTokens(projectedMessages)
    const calibratedMeasurement = estimatePreparedContextTokens(projectedMessages, [], {
      calibrationFactor: 1.5
    })
    calibratedMeasurement.applicationInputBudgetTokens =
      calibratedMeasurement.estimatedInputTokens + 500
    builder.bindProjected(projectedMessages, calibratedMeasurement, {
      calibrationFactor: 1.5,
      rawEstimatedInputTokens: rawMeasurement.estimatedInputTokens
    })
    expect(builder.getEntries()[3]?.message).toBe(snippedToolMsg)
    expect(builder.rawEstimatedInputTokens).toBe(rawMeasurement.estimatedInputTokens)

    // 3. tryAdmit clamps negative index to 0, splices entries + boundMessages, shifts trace & dynamicInsertIndex,
    //    and updates calibrated measurement + uncalibrated rawEstimatedInputTokens atomically.
    const item = optionalReference('L0 skill map: tdd, code-review', 'skillsAndMcpCatalog')
    const expectedCalibratedCost = Math.round(item.cost * 1.5)
    const tokensBeforeAdmit = calibratedMeasurement.estimatedInputTokens
    const rawBeforeAdmit = builder.rawEstimatedInputTokens
    const dynamicBeforeAdmit = builder.dynamicInsertIndex

    const admitted = builder.tryAdmit({
      item,
      index: -5,
      meta: {
        ring: 'ring1_static',
        source: 'skill_catalog',
        label: 'L0 skill domain map',
        detail: 'Clamped to index 0'
      }
    })
    expect(admitted).toBe(true)
    expect(builder.length).toBe(5)
    expect(projectedMessages).toHaveLength(5)
    expect(projectedMessages[0]).toBe(item.message)
    expect(builder.getEntries()[0]?.message).toBe(item.message)
    expect(builder.dynamicInsertIndex).toBe(dynamicBeforeAdmit + 1)
    expect(trace.getPartTrace(3, 0)).toBeUndefined()
    expect(trace.getPartTrace(4, 0)?.transforms).toContain('stage3_snip')
    expect(calibratedMeasurement.estimatedInputTokens).toBe(
      tokensBeforeAdmit + expectedCalibratedCost
    )
    expect(calibratedMeasurement.breakdown?.skillsAndMcpCatalog).toBe(expectedCalibratedCost)
    expect(builder.rawEstimatedInputTokens).toBe(rawBeforeAdmit + item.cost)

    // Rejecting over-budget item leaves messages, entries, trace, and raw tokens untouched.
    const hugeItem = optionalReference('X'.repeat(5_000), 'recalledMemory')
    const rejected = builder.tryAdmit({
      item: hugeItem,
      index: 1,
      meta: {
        ring: 'dynamic',
        source: 'recalled_memory',
        label: 'Oversized memory'
      }
    })
    expect(rejected).toBe(false)
    expect(builder.length).toBe(5)
    expect(projectedMessages).toHaveLength(5)
    expect(builder.rawEstimatedInputTokens).toBe(rawBeforeAdmit + item.cost)

    // 4. reconcileAnchors strips invalidated anchor on boundMessages AND syncs entries[idx].message.
    const anchors = new ReplayAnchors()
    anchors.invalidate('resp_align_1')
    expect(anchors.isInvalidated('resp_align_1')).toBe(true)
    const reconcile = builder.reconcileAnchors(anchors, undefined, false)
    expect(reconcile.strippedMessageIndices).toEqual([3])
    const syncedAssistant = builder.getEntries()[3]?.message
    expect(syncedAssistant).toBe(projectedMessages[3])
    expect(syncedAssistant?.role === 'assistant' ? syncedAssistant.replay : 'wrong').toBeUndefined()

    // 5. buildSnapshot materializes directly from bound entries, messages, measurement, and trace.
    const snapshot = builder.buildSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'Inspect file',
      tools: undefined,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1.5,
      calibrationSamples: 1,
      anchorReconcile: reconcile
    })
    expect(snapshot.blocks).toHaveLength(5)
    expect(snapshot.blocks[3]?.anchorStripped).toBe(true)
    expect(snapshot.blocks[4]?.transforms).toContain('stage3_snip')

    // clear() resets invalidated response IDs cleanly.
    anchors.clear()
    expect(anchors.isInvalidated('resp_align_1')).toBe(false)
  })

  it('user declares over 128 tools when projecting, then fallback tool tokens stay bounded and calibrated', () => {
    const manyTools: ChatProviderTool[] = Array.from({ length: 130 }, (_, i) => ({
      name: `Tool_${i}`,
      description: `Tool number ${i}`,
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } }
    }))
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'List tools' }] }
    ]
    const measurement = estimatePreparedContextTokens(messages, manyTools, {
      calibrationFactor: 1.5
    })
    expect(measurement.toolDefinitions).toBeUndefined()

    const snapshot = buildContextProjectionSnapshot({
      stepIndex: 1,
      createdAt: 1_700_000_000_000,
      userPromptText: 'List tools',
      entries: draftEntriesFor(messages),
      messages,
      tools: manyTools,
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      thinkingEffort: 'none',
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      measurement,
      trace: new ProjectionTraceCollector(),
      decisions: [],
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1.5,
      calibrationSamples: 2,
      anchorReconcile: new ReplayAnchors().reconcile([...messages], manyTools, false)
    })

    expect(snapshot.tools).toHaveLength(130)
    expect(snapshot.tools.every((tool) => tool.tokens > 0)).toBe(true)
    const singleRaw = estimatePreparedContextTokens([], [manyTools[0]]).estimatedInputTokens
    expect(snapshot.tools[0]?.tokens).toBe(Math.max(1, Math.round(singleRaw * 1.5)))
  })

  it('user projects attributed notices when tagging or replaying history, then labels and details stay aligned', () => {
    const designTokensMsg: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Context for the current user request; does not replace that request.\nDesign tokens from packages/ui/DESIGN.md:\n--brand: #111'
        }
      ]
    }
    const designTokensNoPathMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Design tokens from :\n--brand: #111' }]
    }
    const unavailableMemoryMsg: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'Saved memory reference for this request.\n\nSaved memory is unavailable. Use SearchMemory to inspect the error before relying on it.'
        }
      ]
    }
    const foldedSpanMsg: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: '[Folded span explore-1-auth: Verified token checks.]' }]
    }
    const legacySubagentCheckpointMsg: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '[Subagent compaction checkpoint — earlier steps summarized]\nDone inspecting.'
        }
      ]
    }

    const counters = { userTurns: 0, assistantTurns: 0 }
    const taggedDesign = createTaggedScopedGuidanceEntry(designTokensMsg)
    const historyDesign = classifyHistoryEntry(designTokensMsg, 0, 5, counters)
    expect(taggedDesign.label).toBe('Design tokens: packages/ui/DESIGN.md')
    expect(historyDesign.label).toBe('Design tokens: packages/ui/DESIGN.md')
    expect(historyDesign.ring).toBe('tail')
    expect(historyDesign.source).toBe('scoped_guidance')
    expect(historyDesign.bucket).toBe('workspaceGuidance')

    expect(createTaggedScopedGuidanceEntry(designTokensNoPathMsg).label).toBe(
      'Scoped DESIGN.md tokens'
    )
    expect(classifyHistoryEntry(designTokensNoPathMsg, 1, 5, counters).label).toBe(
      'Scoped DESIGN.md tokens'
    )

    const taggedMemory = createTaggedDynamicEntry(unavailableMemoryMsg)
    const historyMemory = classifyHistoryEntry(unavailableMemoryMsg, 2, 5, counters)
    expect(taggedMemory.detail).toBe('Saved memory unavailable notice')
    expect(historyMemory.detail).toBe('Saved memory unavailable notice')
    expect(historyMemory.ring).toBe('dynamic')
    expect(historyMemory.source).toBe('recalled_memory')
    expect(historyMemory.bucket).toBe('recalledMemory')

    const historyFold = classifyHistoryEntry(foldedSpanMsg, 3, 5, counters)
    expect(historyFold.label).toBe('Folded span: explore-1-auth')
    expect(historyFold.detail).toBe('FoldContext overlay')
    expect(historyFold.ring).toBe('history')
    expect(historyFold.source).toBe('folded_span')
    expect(historyFold.bucket).toBe('toolObservations')

    const historySubagentCheckpoint = classifyHistoryEntry(
      legacySubagentCheckpointMsg,
      4,
      5,
      counters
    )
    expect(historySubagentCheckpoint.ring).toBe('checkpoint')
    expect(historySubagentCheckpoint.source).toBe('compaction_checkpoint')
    expect(historySubagentCheckpoint.bucket).toBe('compactionCheckpoint')
    expect(historySubagentCheckpoint.label).toBe('Subagent checkpoint')
  })
})
