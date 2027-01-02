import type { JsonObject } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { toolRequestKey } from './tool-request-key'

describe('toolRequestKey', () => {
  it('user compares requests with reordered keys when serializing arguments, then keys match deterministically', () => {
    expect(toolRequestKey('Edit', { b: 2, a: { y: true, x: [1, { k2: 'v2', k1: 'v1' }] } })).toBe(
      toolRequestKey('Edit', { a: { x: [1, { k1: 'v1', k2: 'v2' }], y: true }, b: 2 })
    )
    expect(toolRequestKey('Edit', { b: null, a: [true, 'x', 1] })).toBe(
      '["Edit",{"a":[true,"x",1],"b":null}]'
    )
  })

  it('user keys a request with undefined object properties when runtime inputs have optional gaps, then undefined entries are omitted', () => {
    const withUndefined: JsonObject = { b: 2, a: 1 }
    Object.defineProperty(withUndefined, 'omitted', { value: undefined, enumerable: true })
    expect(toolRequestKey('Edit', withUndefined)).toBe(toolRequestKey('Edit', { a: 1, b: 2 }))
    expect(toolRequestKey('Edit', withUndefined)).toBe('["Edit",{"a":1,"b":2}]')
  })

  it('user hashes a malformed null-slot call when observing failures, then key separates null from empty object', () => {
    expect(toolRequestKey('Read', null)).toBe('["Read",null]')
    expect(toolRequestKey('Read', {})).toBe('["Read",{}]')
    expect(toolRequestKey('Read', null)).not.toBe(toolRequestKey('Read', {}))
  })
})
