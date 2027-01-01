import { MAX_MEMORY_PREFERENCES_BYTES, type MemoryRecord } from '@mico/protocol'
import { describe, expect, it } from 'vitest'

import {
  compareFileLookupPriority,
  packRecallSummaries,
  rankSearchRecords,
  recallSummaries,
  selectRecallRecords
} from './index'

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
  it('user recalls a shared key when project data arrives last, then the project wins', () => {
    const shared = makeRecord({
      key: 'test-runner',
      scope: 'user',
      projectId: undefined,
      pinned: true,
      summary: 'Use Jest.'
    })
    const project = makeRecord({ key: shared.key, summary: 'Use Vitest.' })
    const records = [shared, project]
    expect(selectRecallRecords(records, shared.key)).toMatchObject({
      pinnedGuardrails: [],
      exactTopics: [project]
    })
    expect(
      recallSummaries([shared, { ...project, verificationState: 'rejected' }], shared.key)
    ).toBe('')
  })

  it('user recalls similar rules when exceptions differ, then both keep their qualifiers and sources stay private', () => {
    const first = makeRecord({
      key: 'deploy-weekend',
      category: 'feedback',
      summary: 'Deploy automatically.',
      content: 'Internal runbook.',
      conditions: ['Only on staging <branch>.'],
      exceptions: ['Except weekends.'],
      provenance: { sourceKind: 'assistant', sourceSessionId: 'private-session' },
      sourceQuote: 'Private quote.',
      taintLevel: 'untrusted_context',
      evidence: [{ filePath: 'private/path.txt', sha256: 'a'.repeat(64) }]
    })
    const second = { ...first, key: 'deploy-freeze', exceptions: ['Except freezes.'] }
    const output = recallSummaries([first, second], 'Plan the release')
    expect(output).not.toMatch(
      /private-session|Private quote|private\/path|Internal runbook|<branch>/
    )
    expect(output.split('\n').map((line) => JSON.parse(line))).toMatchObject([
      {
        scope: 'project',
        key: first.key,
        revision: 1,
        sourceKind: 'assistant',
        hasSource: true,
        hasEvidence: true,
        taintLevel: 'untrusted_context',
        conditions: first.conditions,
        exceptions: first.exceptions
      },
      { key: second.key, conditions: first.conditions, exceptions: second.exceptions }
    ])
  })

  it('user pins a rule when its conditions exceed the budget, then recall links to the rule without asserting it', () => {
    const guardrail = makeRecord({
      key: 'deploy-checks',
      pinned: true,
      enforcement: 'hard_guardrail',
      summary: 'Approve deployment.',
      conditions: Array.from({ length: 6 }, () => '测'.repeat(190))
    })
    const output = recallSummaries([guardrail], 'deploy')
    expect(output).not.toContain(guardrail.summary)
    expect(JSON.parse(output)).toMatchObject({
      key: guardrail.key,
      revision: 1,
      summary: expect.stringContaining('SearchMemory')
    })
  })

  it('user recalls a topic when top matches cannot fit intact, then the next complete topic fills the budget', () => {
    const clauses = Array.from({ length: 8 }, () => '测'.repeat(200))
    const large = Array.from({ length: 3 }, (_, i) =>
      makeRecord({
        key: 'cache-policy-' + i,
        summary: 'Cache policy',
        conditions: clauses,
        exceptions: clauses
      })
    )
    const small = makeRecord({ key: 'reference', summary: 'Cache policy requirements.' })
    const output = recallSummaries([...large, small], 'cache policy')
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(MAX_MEMORY_PREFERENCES_BYTES)
    expect(output.split('\n').map((line) => JSON.parse(line).key)).toEqual([small.key])
  })

  it('user recalls preferences when evidence changes, then fresh entries lead unless the stale key is named', () => {
    const stale = makeRecord({ key: 'old-format', category: 'user', driftState: 'changed' })
    const fresh = makeRecord({ key: 'new-format', category: 'user', driftState: 'fresh' })
    expect(selectRecallRecords([stale, fresh], '').preferences).toEqual([fresh, stale])
    expect(selectRecallRecords([stale, fresh], stale.key).preferences).toEqual([stale, fresh])
  })

  it('user asks about a saved topic when style notes repeat, then distinct preferences and rules still fit', () => {
    const styles = Array.from({ length: 64 }, (_, index) =>
      makeRecord({
        key: `section-${index}`,
        category: 'user',
        summary: `Use active verbs and short headings in the release notes for appendix ${index}.`
      })
    )
    const topic = makeRecord({ key: 'lifetime', summary: 'Active session expiry is 30 minutes.' })
    const output = recallSummaries(
      [
        ...styles,
        makeRecord({ key: 'language', category: 'user', summary: 'Reply in Chinese.' }),
        {
          ...styles[0],
          key: 'reserved',
          summary: 'Do not use active verbs and short headings in the release notes for appendix 0.'
        },
        { ...styles[0], key: 'brief', conditions: ['For internal reports.'] },
        { ...styles[1], key: 'public', exceptions: ['Except public announcements.'] },
        { ...styles[2], key: 'policy', enforcement: 'default_policy' },
        { ...styles[3], key: 'guard', enforcement: 'hard_guardrail' },
        { ...styles[4], key: 'session-format', content: 'Apply this to the session overview.' },
        { ...styles[5], key: 'named-layout', content: 'Apply this to the appendix.' },
        topic
      ],
      'What is the active session expiry? Also recall named-layout and item 47.'
    )
    const lines = output.split('\n').map((line) => JSON.parse(line))
    expect(lines[0].key).toBe('guard')
    expect(lines.map((line) => line.key)).toEqual(
      expect.arrayContaining([
        'named-layout',
        'language',
        'reserved',
        'policy',
        'session-format',
        'lifetime',
        'section-47'
      ])
    )
    expect(lines.find((line) => line.key === 'brief')?.conditions).toEqual([
      'For internal reports.'
    ])
    expect(lines.find((line) => line.key === 'public')?.exceptions).toEqual([
      'Except public announcements.'
    ])
    expect(Buffer.byteLength(output)).toBeLessThan(3 * 1024)
  })

  it('user asks for related style guidance when notes repeat, then all matching variations stay in order', () => {
    const styles = Array.from({ length: 12 }, (_, section) =>
      makeRecord({
        key: `layout-${section}`,
        category: 'user',
        summary: `Prefer short paragraphs in release notes for section ${section}.`
      })
    )
    const topic = makeRecord({ key: 'guide', summary: 'Release notes go in the project log.' })
    const records = [...styles, topic]
    const output = recallSummaries(records, 'Where should release notes go?')
    expect(output.split('\n').map((line) => JSON.parse(line).key)).toEqual(
      records.map((record) => record.key)
    )
    const unrelated = selectRecallRecords(records, 'project log')
    expect(packRecallSummaries(unrelated).output).not.toContain('layout-11')
    expect(packRecallSummaries(unrelated, undefined, 0).output).toEqual(
      recallSummaries(styles, 'project log')
    )
  })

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
      ...planning.pinnedGuardrails,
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

  it('user queries drifted memories when evidence decays, then stale records are penalized and missing ones omitted unless pinned', async () => {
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
    const ranked = await rankSearchRecords([missing, changed, fresh], 'cache policy redis')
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
    expect(selected.pinnedGuardrails.map((r) => r.key)).toEqual(['guardrail-missing'])
    expect(packRecallSummaries(selected).output).toContain('guardrail-missing')
  })

  it('user recalls episodic feedback when execution focuses, then it routes as a topic and stays suppressed', () => {
    const feedbackEpisodic = makeRecord({
      key: 'release-incident',
      category: 'feedback',
      knowledgeClass: 'episodic',
      summary: 'Staging deployment rollback incident during Friday maintenance.'
    })
    const userBelief = makeRecord({
      key: 'queue-assumption',
      category: 'user',
      knowledgeClass: 'belief',
      summary: 'Deployment queue probably retries staging jobs three times.'
    })
    const defaultFeedback = makeRecord({
      key: 'require-staging-checks',
      category: 'feedback',
      summary: 'Always verify staging health checks before promoting.'
    })

    const records = [feedbackEpisodic, userBelief, defaultFeedback]

    const planning = selectRecallRecords(records, 'staging deployment rollback', {
      taskPhase: 'planning_or_qa'
    })
    expect(planning.preferences.map((r) => r.key)).toEqual(['require-staging-checks'])
    expect(planning.relatedTopics.map((r) => r.key)).toContain('release-incident')

    const focused = selectRecallRecords(records, 'staging deployment rollback', {
      taskPhase: 'focused_execution'
    })
    expect(focused.preferences.map((r) => r.key)).toEqual(['require-staging-checks'])
    expect(focused.relatedTopics.map((r) => r.key)).not.toContain('release-incident')
    expect(focused.relatedTopics.map((r) => r.key)).not.toContain('queue-assumption')

    const verification = selectRecallRecords(records, 'staging deployment rollback', {
      taskPhase: 'verification'
    })
    expect(verification.preferences.map((r) => r.key)).toEqual(['require-staging-checks'])
    expect(verification.relatedTopics.map((r) => r.key)).not.toContain('release-incident')
  })

  it('user sorts file memories when classes and pins differ, then guardrails and explicit classes lead', () => {
    const defaultUser = makeRecord({ key: 'd-user', category: 'user', updatedAt: 400 })
    const defaultRef = makeRecord({ key: 'c-ref', category: 'reference', updatedAt: 300 })
    const defaultProject = makeRecord({ key: 'b-proj', category: 'project', updatedAt: 200 })
    const defaultFeedback = makeRecord({ key: 'a-fb', category: 'feedback', updatedAt: 100 })

    // Default classes order feedback before project, reference and user records.
    const defaultSorted = [defaultUser, defaultRef, defaultProject, defaultFeedback].sort(
      compareFileLookupPriority
    )
    expect(defaultSorted.map((r) => r.key)).toEqual(['a-fb', 'b-proj', 'c-ref', 'd-user'])

    // Pinned / hard_guardrail non-rejected records lead, followed by explicit knowledgeClass,
    // updatedAt descending, and key ascending; rejected pinned records do not jump ahead.
    const pinnedEpisodic = makeRecord({
      key: 'z-pinned-ep',
      category: 'reference',
      knowledgeClass: 'episodic',
      pinned: true,
      updatedAt: 50
    })
    const hardGuardrailUser = makeRecord({
      key: 'y-guard-user',
      category: 'user',
      enforcement: 'hard_guardrail',
      updatedAt: 50
    })
    const rejectedPinned = makeRecord({
      key: 'x-rejected-pinned',
      category: 'feedback',
      pinned: true,
      enforcement: 'hard_guardrail',
      verificationState: 'rejected',
      updatedAt: 999
    })
    const explicitConstraintOnUser = makeRecord({
      key: 'm-user-constraint',
      category: 'user',
      knowledgeClass: 'constraint',
      updatedAt: 500
    })
    const explicitEpisodicOnFeedback = makeRecord({
      key: 'k-fb-episodic',
      category: 'feedback',
      knowledgeClass: 'episodic',
      updatedAt: 900
    })
    const newerConstraint = makeRecord({
      key: 'b-constraint-newer',
      category: 'feedback',
      updatedAt: 600
    })
    const tieKeyA = makeRecord({
      key: 'a-tie',
      category: 'feedback',
      updatedAt: 500
    })

    const sorted = [
      explicitEpisodicOnFeedback,
      defaultUser,
      defaultRef,
      defaultProject,
      tieKeyA,
      explicitConstraintOnUser,
      newerConstraint,
      rejectedPinned,
      pinnedEpisodic,
      hardGuardrailUser
    ].sort(compareFileLookupPriority)

    expect(sorted.map((r) => r.key)).toEqual([
      // Active pinned/hard_guardrail first, ordered by resolved knowledgeClass (preference < episodic)
      'y-guard-user',
      'z-pinned-ep',
      // Next: constraint (including rejected pinned feedback which falls back to normal class rank,
      // ordered by updatedAt desc then key asc)
      'x-rejected-pinned',
      'b-constraint-newer',
      'a-tie',
      'm-user-constraint',
      // Next: procedural, belief, preference, episodic
      'b-proj',
      'c-ref',
      'd-user',
      'k-fb-episodic'
    ])
  })
})
