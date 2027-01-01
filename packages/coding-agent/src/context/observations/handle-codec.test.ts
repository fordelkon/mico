import { describe, expect, it } from 'vitest'
import {
  OBSERVATION_HANDLE_HEX_RE,
  extractObservationHandles,
  formatLandmarkHandleTag,
  formatObservationHandleRef
} from './handle-codec'

describe('observation handle codec', () => {
  const h1 = '00112233445566778899aabb'
  const h2 = 'ccddeeff0011223344556677'
  const h3 = 'abcdef0123456789abcdef01'
  const h4 = '11223344556677889900aabb'
  const h5 = 'fedcba9876543210fedcba98'
  const h6 = '1234567890abcdef12345678'

  it('user formats observation handles when building references and landmark tags, then canonical wire strings match', () => {
    expect(OBSERVATION_HANDLE_HEX_RE.test(h1)).toBe(true)
    expect(OBSERVATION_HANDLE_HEX_RE.test(h1.toUpperCase())).toBe(true)
    expect(OBSERVATION_HANDLE_HEX_RE.test('short')).toBe(false)
    expect(OBSERVATION_HANDLE_HEX_RE.test(`${h1}ff`)).toBe(false)
    expect(OBSERVATION_HANDLE_HEX_RE.test('gggggggggggggggggggggggg')).toBe(false)

    expect(formatObservationHandleRef(h1)).toBe(`ReadToolResult handle=${h1}`)
    expect(formatLandmarkHandleTag(h2)).toBe(`[handle=${h2}]`)
  })

  it('user extracts handles when text contains all five canonical reference forms, then every handle is preserved in order', () => {
    const text = [
      `[Tool output shortened. ReadToolResult handle=${h1}]`,
      `[Folded span s1: searched files (raw observations remain queryable via ReadToolResult handles=${h2},${h3})]`,
      `[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${h4}") to inspect omitted sections.]`,
      `[Full report (65536 bytes) spilled to CAS; call ReadToolResult with handle "${h5}" to inspect.]`,
      `- msg 1-2: Read src/app.ts (truncated) [handle=${h6}]`
    ].join('\n')

    expect(extractObservationHandles(text)).toEqual([h1, h2, h3, h4, h5, h6])
  })

  it('user parses multi-handle fold lists when whitespace and junk tokens appear, then only valid 24-hex handles are returned', () => {
    const text = `ReadToolResult handles=${h1}, not-a-handle, ${h2}extra, ${h3}, short123.`
    expect(extractObservationHandles(text)).toEqual([h1, h3])
  })

  it('user parses repeated handles when formats mix case and syntax, then output is deduplicated and lowercased', () => {
    const upper1 = h1.toUpperCase()
    const upper2 = h2.toUpperCase()
    const text = [
      `ReadToolResult handle=${upper1}`,
      `ReadToolResult(handle='${h1}')`,
      `ReadToolResult with handle '${upper2}'`,
      `ReadToolResult handles=${h1},${upper2},${h3.toUpperCase()}`,
      `[handle=${upper1}]`,
      `[handle=${h3}]`
    ].join('\n')

    expect(extractObservationHandles(text)).toEqual([h1, h2, h3])
  })

  it('user scans text when only junk or boundary-violating hex strings appear, then nothing is extracted', () => {
    const text = [
      `handle=${h1}`,
      `ReadToolResult handle=${h1}0`,
      `ReadToolResult handle=${h1}z`,
      `ReadToolResult handle=${h1.slice(0, 23)}`,
      `ReadToolResult(handle="${h1}00")`,
      `ReadToolResult(handle="not-valid-hex-at-all-1234")`,
      `ReadToolResult with handle "${h1.slice(0, 20)}"`,
      `[handle=${h1}ff]`,
      `[handle=zzzzzzzzzzzzzzzzzzzzzzzz]`,
      'No handles here at all.'
    ].join('\n')

    expect(extractObservationHandles(text)).toEqual([])
  })
})
