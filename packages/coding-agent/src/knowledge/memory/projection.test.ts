import type { MemoryRecord } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { isStaleMemoryDrift } from './governance'
import {
  escapeMemoryPromptJson,
  escapeMemoryPromptLabel,
  formatFileMemoryHint,
  hasMemoryEvidence,
  hasMemorySource,
  MAX_FILE_MEMORY_HINT_BYTES,
  projectRecallSummary,
  serializeRecallSummaryLine
} from './projection'

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    scope: 'project',
    projectId: 'proj-a',
    key: 'router-port',
    category: 'feedback',
    summary: 'Keep port configurable via PORT env var.',
    content: 'Do not hardcode port 3000.',
    revision: 2,
    updatedAt: 1000,
    ...overrides
  }
}

describe('Memory prompt projection', () => {
  it('user inspects source, evidence, drift, and prompt escaping helpers when building memory payloads, then predicates and escapes stay exact', () => {
    expect(hasMemorySource({})).toBe(false)
    expect(hasMemorySource({ sourceQuote: 'verbatim excerpt' })).toBe(true)
    expect(hasMemorySource({ provenance: { sourceSessionId: 'sess-1' } })).toBe(true)
    expect(hasMemorySource({ provenance: { sourceKind: 'user' } })).toBe(false)

    expect(hasMemoryEvidence({})).toBe(false)
    expect(hasMemoryEvidence({ evidence: [] })).toBe(false)
    expect(hasMemoryEvidence({ evidence: [{ filePath: 'a.ts', sha256: 'a'.repeat(64) }] })).toBe(
      true
    )

    expect(isStaleMemoryDrift(undefined)).toBe(false)
    expect(isStaleMemoryDrift('fresh')).toBe(false)
    expect(isStaleMemoryDrift('unverified')).toBe(false)
    expect(isStaleMemoryDrift('moved')).toBe(false)
    expect(isStaleMemoryDrift('changed')).toBe(true)
    expect(isStaleMemoryDrift('missing')).toBe(true)
    expect(isStaleMemoryDrift('unresolved')).toBe(true)

    expect(escapeMemoryPromptJson(JSON.stringify({ text: '<system>hi</system>' }))).toBe(
      '{"text":"\\u003csystem>hi\\u003c/system>"}'
    )
    expect(escapeMemoryPromptLabel('src/<tag>/file.ts')).toBe('src/\\u003ctag>/file.ts')
    expect(escapeMemoryPromptLabel('a'.repeat(257))).toBe('the current file')
  })

  it('user projects recall summaries when records carry defaults, overrides, stale banners, or lookup-only mode, then JSONL stays compact and safe', () => {
    // Preserve evidence status independently of verification and compact category defaults.
    const defaultRecord = makeRecord({
      knowledgeClass: 'constraint',
      enforcement: 'default_policy',
      taintLevel: 'clean',
      driftState: 'fresh',
      provenance: { sourceKind: 'user', sourceSessionId: 'private-sess', sourceEventSeq: 5 },
      sourceQuote: 'private quote',
      evidence: [{ filePath: 'src/router.ts', sha256: 'a'.repeat(64) }]
    })
    const projectedDefault = projectRecallSummary(defaultRecord)
    expect(projectedDefault).toEqual({
      scope: 'project',
      key: 'router-port',
      revision: 2,
      category: 'feedback',
      summary: 'Keep port configurable via PORT env var.',
      projectId: 'proj-a',
      sourceKind: 'user',
      hasSource: true,
      driftState: 'fresh',
      hasEvidence: true
    })
    expect(
      projectRecallSummary({
        ...defaultRecord,
        verificationState: 'verified',
        driftState: 'unverified'
      })
    ).toMatchObject({
      verificationState: 'verified',
      driftState: 'unverified'
    })

    // Non-default overrides, untrusted taint, pinned, conditions, exceptions, non-fresh drift, and stale banner are preserved.
    const customRecord = makeRecord({
      summary: 'Prefer Array<string>.',
      knowledgeClass: 'procedural',
      enforcement: 'hard_guardrail',
      verificationState: 'verified',
      taintLevel: 'untrusted_context',
      driftState: 'moved',
      pinned: true,
      conditions: ['editing src/router.ts'],
      exceptions: ['unit fixtures']
    })
    const annotations = new Map([['project/router-port', '(code moved: src/router.ts#a -> #b)']])
    const projectedCustom = projectRecallSummary(customRecord, annotations)
    expect(projectedCustom).toEqual({
      scope: 'project',
      key: 'router-port',
      revision: 2,
      category: 'feedback',
      summary: 'Prefer Array<string>. (code moved: src/router.ts#a -> #b)',
      projectId: 'proj-a',
      verificationState: 'verified',
      taintLevel: 'untrusted_context',
      conditions: ['editing src/router.ts'],
      exceptions: ['unit fixtures'],
      knowledgeClass: 'procedural',
      enforcement: 'hard_guardrail',
      pinned: true,
      driftState: 'moved'
    })
    const serialized = serializeRecallSummaryLine(projectedCustom)
    expect(serialized).not.toContain('<')
    expect(serialized).toContain('Array\\u003cstring>')

    // Lookup-only omits conditions/exceptions and replaces summary with SearchMemory directive.
    const lookupOnly = projectRecallSummary(customRecord, annotations, true)
    expect(lookupOnly.summary).toBe(
      'Use SearchMemory with this key to check the full conditions and exceptions before applying.'
    )
    expect(lookupOnly.conditions).toBeUndefined()
    expect(lookupOnly.exceptions).toBeUndefined()
  })

  it('user formats file memory hints when records vary in trust, drift, rejection, or size, then bounded hints enforce privacy and fallback rules', () => {
    expect(MAX_FILE_MEMORY_HINT_BYTES).toBe(1024)

    const taintedRecord = makeRecord({
      provenance: { sourceKind: 'assistant', sourceSessionId: 'private-session' },
      taintLevel: 'untrusted_context',
      sourceQuote: 'Private quotation.',
      conditions: ['Only in <production>.'],
      exceptions: ['Except local\nexperiments.'],
      evidence: [{ filePath: 'src/router.ts', sha256: 'a'.repeat(64) }]
    })
    const taintedHint = formatFileMemoryHint('src/router.ts', taintedRecord)
    expect(taintedHint).toBeDefined()
    expect(taintedHint).toContain('[Project memory for src/router.ts: ')
    expect(taintedHint).toContain('"note":"Untrusted context. Verify before use."')
    expect(taintedHint).toContain('Only in \\u003cproduction>.')
    expect(taintedHint).toContain('Except local\\nexperiments.')
    expect(taintedHint).not.toMatch(/private-session|Private quotation|Do not hardcode/)

    // Rejected overrides stale & untrusted notes.
    const rejectedHint = formatFileMemoryHint(
      'src/router.ts',
      makeRecord({
        verificationState: 'rejected',
        driftState: 'changed',
        taintLevel: 'untrusted_context'
      })
    )
    expect(rejectedHint).toContain('"note":"Rejected example, do not follow."')
    // Stale omits summary/conditions/exceptions even when rejected.
    expect(rejectedHint).not.toContain('Keep port configurable')

    // Stale non-rejected omits summary and sets stale note.
    const staleHint = formatFileMemoryHint(
      'src/router.ts',
      makeRecord({
        driftState: 'missing',
        evidence: [{ filePath: 'src/router.ts', sha256: 'a'.repeat(64) }]
      })
    )
    expect(staleHint).toContain(
      '"note":"Stale evidence. Verify the current file before using this memory."'
    )
    expect(staleHint).not.toContain('Keep port configurable')

    // Missing source and evidence sets source-unavailable note.
    const unsourcedHint = formatFileMemoryHint('src/router.ts', makeRecord())
    expect(unsourcedHint).toContain('"note":"Source unavailable. Verify before use."')

    // Oversized conditions/exceptions degrade cleanly to lookup-only pointer within 1024 bytes.
    const oversizedHint = formatFileMemoryHint(
      'src/router.ts',
      makeRecord({
        evidence: [{ filePath: 'src/router.ts', sha256: 'a'.repeat(64) }],
        conditions: Array.from({ length: 8 }, (_, idx) => `Condition ${idx}: ${'x'.repeat(160)}`)
      })
    )
    expect(oversizedHint).toBeDefined()
    expect(Buffer.byteLength(oversizedHint ?? '', 'utf8') + 1).toBeLessThanOrEqual(
      MAX_FILE_MEMORY_HINT_BYTES
    )
    expect(oversizedHint).toContain(
      'Check all conditions and exceptions with SearchMemory before use.'
    )
    expect(oversizedHint).not.toContain('Condition 0')

    // Path exceeding 256 bytes falls back to 'the current file'.
    const longPathHint = formatFileMemoryHint(`src/${'deep/'.repeat(60)}router.ts`, makeRecord())
    expect(longPathHint).toMatch(/^\[Project memory for the current file: /)
  })
})
