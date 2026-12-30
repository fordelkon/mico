import { describe, expect, it } from 'vitest'
import { crushStructuredJsonObservation, previewStructuredJson } from './smart-crusher'

const SAMPLE_HANDLE = '0123456789abcdef01234567'

describe('crushStructuredJsonObservation', () => {
  it('user crushes a large JSON payload when over budget, then valid JSON preserves keys identifiers and handle', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const payload = {
      status: 'error',
      code: 'E_AUTH_EXPIRED',
      requestId: uuid,
      path: 'src/auth/session-refresh.ts',
      padding: 'a'.repeat(400),
      items: Array.from({ length: 30 }, (_, i) => ({
        id: i,
        label: `entry-${i}`
      }))
    }
    const raw = JSON.stringify(payload, null, 2)
    const budget = 512

    const crushed = crushStructuredJsonObservation(raw, budget, SAMPLE_HANDLE)
    expect(crushed).not.toBeNull()
    const output = crushed ?? ''
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(budget)

    const parsed = JSON.parse(output)
    expect(parsed.status).toBe('error')
    expect(parsed.code).toBe('E_AUTH_EXPIRED')
    expect(parsed.requestId).toBe(uuid)
    expect(parsed.path).toBe('src/auth/session-refresh.ts')
    expect(Array.isArray(parsed.items)).toBe(true)
    expect(output).toContain(`ReadToolResult handle=${SAMPLE_HANDLE}`)
  })

  it('user crushes a huge JSON object under a tight budget when profiles cannot fit, then compact valid JSON envelope preserves handle', () => {
    const wide = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`key_${i}`, 'value-'.repeat(20)])
    )
    const budget = 140
    const crushed = crushStructuredJsonObservation(JSON.stringify(wide), budget, SAMPLE_HANDLE)
    expect(crushed).not.toBeNull()
    const output = crushed ?? ''
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(budget)
    expect(JSON.parse(output)).toMatchObject({
      truncated: true,
      handle: expect.stringContaining(SAMPLE_HANDLE)
    })
  })

  it('user passes non-JSON text or sub-minimum budgets when calling smart crusher, then null delegates to text fallback', () => {
    expect(crushStructuredJsonObservation('plain text output', 512, SAMPLE_HANDLE)).toBeNull()
    expect(crushStructuredJsonObservation('{"a":1}', 32, SAMPLE_HANDLE)).toBeNull()
    expect(crushStructuredJsonObservation('{broken json', 512, SAMPLE_HANDLE)).toBeNull()
  })

  it('user previews an already-decoded structured value when sampling within budget, then previewStructuredJson fits or returns null', () => {
    const sample = previewStructuredJson(
      {
        ok: true,
        items: Array.from({ length: 20 }, (_, i) => ({ index: i, note: 'text '.repeat(30) }))
      },
      400
    )
    expect(sample).not.toBeNull()
    expect(Buffer.byteLength(JSON.stringify(sample), 'utf8')).toBeLessThanOrEqual(400)
    expect(previewStructuredJson({ a: 'x'.repeat(100) }, 4)).toBeNull()
  })
})
