import { describe, expect, it } from 'vitest'
import { canonicalizeJson, type JsonObject } from './json'

describe('canonicalizeJson', () => {
  it('user hashes JSON payloads when object keys arrive in different orders, then canonical output uses deterministic code-unit order', () => {
    expect(canonicalizeJson({ b: 1, A: 2, a: 3 })).toBe('{"A":2,"a":3,"b":1}')
    expect(canonicalizeJson({ z: { b: true, a: null }, a: [1, 'x', false] })).toBe(
      '{"a":[1,"x",false],"z":{"a":null,"b":true}}'
    )
  })

  it('user canonicalizes an object when optional runtime fields are undefined, then undefined entries are omitted like JSON.stringify', () => {
    const withUndefined: JsonObject = { b: 1, a: 2 }
    Object.defineProperty(withUndefined, 'omitted', { value: undefined, enumerable: true })
    expect(canonicalizeJson(withUndefined)).toBe('{"a":2,"b":1}')
  })
})
