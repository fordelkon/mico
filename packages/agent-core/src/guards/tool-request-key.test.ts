import { describe, expect, it } from 'vitest'
import { stableStringify, toolRequestKey } from './tool-request-key'

describe('toolRequestKey', () => {
  it('user compares requests with reordered keys when serializing arguments, then keys match deterministically', () => {
    expect(toolRequestKey('Edit', { b: 2, a: { y: true, x: [1, { k2: 'v2', k1: 'v1' }] } })).toBe(
      toolRequestKey('Edit', { a: { x: [1, { k1: 'v1', k2: 'v2' }], y: true }, b: 2 })
    )
    expect(stableStringify({ b: null, a: [true, 'x', 1] })).toBe('{"a":[true,"x",1],"b":null}')
  })

  it('user hashes a malformed null-slot call when observing failures, then key separates null from empty object', () => {
    expect(toolRequestKey('Read', null)).toBe('["Read",null]')
    expect(toolRequestKey('Read', {})).toBe('["Read",{}]')
    expect(toolRequestKey('Read', null)).not.toBe(toolRequestKey('Read', {}))
  })
})
