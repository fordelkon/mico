import type { MemoryRecord } from '@mico/coding-agent'
import { describe, expect, it } from 'vitest'

import {
  formatRecallSummaries,
  rankSearchRecordsDetailed,
  recallSummaries,
  selectRecallRecords
} from './recall'
import { MAX_MEMORY_PREFERENCES_BYTES } from './schema'

function makeRecord(overrides: Partial<MemoryRecord> & { key: string }): MemoryRecord {
  return {
    scope: 'project',
    projectId: 'proj-a',
    category: 'reference',
    summary: `Summary for ${overrides.key}.`,
    content: `Content for ${overrides.key}.`,
    revision: 1,
    updatedAt: 100,
    ...overrides
  }
}

describe('TypeRetrieve recall, taskPhase routing, and drift penalties', () => {
  it('user has pinned hard_guardrail constraints when many preferences exist, then Slot 0 reserves space and never gets crowded out', () => {
    const preferences = Array.from({ length: 40 }, (_, index) =>
      makeRecord({
        scope: 'user',
        projectId: undefined,
        category: 'user',
        knowledgeClass: 'preference',
        enforcement: 'soft_style',
        key: `pref-${index}`,
        summary: `Style rule ${index}: ${'z'.repeat(120)}`
      })
    )
    const guardrail = makeRecord({
      key: 'no-force-push',
      category: 'feedback',
      knowledgeClass: 'constraint',
      enforcement: 'hard_guardrail',
      pinned: true,
      summary: 'Never force-push to main.'
    })

    const output = recallSummaries([...preferences, guardrail], 'push commits')
    const lines = output.split('\n').map((line) => JSON.parse(line))
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(MAX_MEMORY_PREFERENCES_BYTES)
    expect(lines[0]).toMatchObject({
      key: 'no-force-push',
      enforcement: 'hard_guardrail',
      pinned: true
    })
  })

  it('user switches taskPhase when memories span classes, then recall routes each phase deterministically', () => {
    const records: MemoryRecord[] = [
      makeRecord({
        key: 'episodic-retro',
        category: 'project',
        knowledgeClass: 'episodic',
        summary: 'Cache outage retrospective from last Friday.'
      }),
      makeRecord({
        key: 'belief-unbacked',
        category: 'reference',
        knowledgeClass: 'belief',
        summary: 'Cache eviction probably uses LRU.'
      }),
      makeRecord({
        key: 'belief-backed',
        category: 'reference',
        knowledgeClass: 'belief',
        summary: 'Cache TTL is configured in src/cache.ts.',
        evidence: [{ filePath: 'src/cache.ts', sha256: 'a'.repeat(64) }]
      }),
      makeRecord({
        key: 'proc-cache',
        category: 'project',
        knowledgeClass: 'procedural',
        summary: 'Run cache warm-up script after flushing.'
      }),
      makeRecord({
        key: 'deadend-cache',
        category: 'feedback',
        knowledgeClass: 'constraint',
        verificationState: 'rejected',
        summary: 'Do not use synchronous fs cache flush.'
      }),
      makeRecord({
        scope: 'user',
        projectId: undefined,
        key: 'soft-tone',
        category: 'user',
        knowledgeClass: 'preference',
        enforcement: 'soft_style',
        summary: 'Use upbeat greetings.'
      })
    ]

    // planning_or_qa runs full TypeRetrieve (includes episodic, belief, procedural, preferences; excludes rejected).
    const planning = selectRecallRecords(records, 'cache', { taskPhase: 'planning_or_qa' })
    const planningKeys = [
      ...(planning.pinnedGuardrails ?? []),
      ...planning.exactTopics,
      ...planning.preferences,
      ...planning.relatedTopics
    ].map((r) => r.key)
    expect(planningKeys).toContain('soft-tone')
    expect(planningKeys).not.toContain('deadend-cache')
    expect(
      selectRecallRecords(records, 'cache outage retrospective', { taskPhase: 'planning_or_qa' })
        .relatedTopics
    ).toMatchObject([{ key: 'episodic-retro' }])

    // focused_execution suppresses episodic and non-file-bound belief, keeping file-bound belief & procedural.
    const focused = selectRecallRecords(records, 'cache', { taskPhase: 'focused_execution' })
    const focusedTopicKeys = focused.relatedTopics.map((r) => r.key)
    expect(focusedTopicKeys).not.toContain('episodic-retro')
    expect(focusedTopicKeys).not.toContain('belief-unbacked')
    expect(focusedTopicKeys).toEqual(expect.arrayContaining(['belief-backed', 'proc-cache']))

    // verification favors constraint + procedural + rejected dead-ends and suppresses soft_style + episodic.
    const verification = selectRecallRecords(records, 'cache flush', { taskPhase: 'verification' })
    expect(verification.preferences.map((r) => r.key)).not.toContain('soft-tone')
    expect(verification.relatedTopics.map((r) => r.key)).toContain('deadend-cache')
    expect(verification.relatedTopics.map((r) => r.key)).not.toContain('episodic-retro')
  })

  it('user queries drifted memories when evidence decays, then stale records are penalized and missing ones omitted unless pinned', () => {
    const fresh = makeRecord({
      key: 'cache-fresh',
      summary: 'Cache policy for Redis cluster primary.',
      content: 'Cache policy uses Redis cluster with 30s TTL.',
      driftState: 'fresh'
    })
    const changed = makeRecord({
      key: 'cache-changed',
      summary: 'Cache policy for Redis cluster replica.',
      content: 'Cache policy uses Redis cluster with 30s TTL.',
      driftState: 'changed'
    })
    const missing = makeRecord({
      key: 'cache-missing',
      summary: 'Cache policy for Redis cluster backup.',
      content: 'Cache policy uses Redis cluster with 30s TTL.',
      driftState: 'missing'
    })
    const pinnedMissing = makeRecord({
      key: 'guardrail-missing',
      category: 'feedback',
      knowledgeClass: 'constraint',
      enforcement: 'hard_guardrail',
      pinned: true,
      summary: 'Never disable Redis TLS.',
      driftState: 'missing'
    })

    // Search ranks fresh (1.0x) ahead of changed (0.5x) ahead of missing (0.2x).
    const ranked = rankSearchRecordsDetailed([missing, changed, fresh], 'cache policy redis')
    expect(ranked.records.map((r) => r.key)).toEqual([
      'cache-fresh',
      'cache-changed',
      'cache-missing'
    ])

    // Auto-recall omits non-pinned missing records while retaining pinned guardrails.
    const selected = selectRecallRecords(
      [missing, changed, fresh, pinnedMissing],
      'cache policy redis'
    )
    expect(selected.relatedTopics.map((r) => r.key)).toEqual(['cache-fresh', 'cache-changed'])
    expect(selected.pinnedGuardrails?.map((r) => r.key)).toEqual(['guardrail-missing'])
    expect(formatRecallSummaries(selected)).toContain('guardrail-missing')
  })
})
