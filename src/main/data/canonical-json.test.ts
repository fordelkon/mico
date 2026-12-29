import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { canonicalJson, canonicalJsonFromUnknown } from './canonical-json'

type LegacyJsonValue = boolean | LegacyJsonObject | LegacyJsonValue[] | null | number | string
type LegacyJsonObject = { [key: string]: LegacyJsonValue }

type RandomToJsonBox = {
  toJSON: () => { converted: number; dropped: undefined }
}

type RandomObject = { [key: string]: RandomValue }
type RandomValue =
  boolean | number | string | null | undefined | RandomToJsonBox | RandomValue[] | RandomObject

const LegacyJsonSchema = z.json()

function legacyCanonicalJson(value: LegacyJsonValue): string {
  if (Array.isArray(value)) return `[${value.map(legacyCanonicalJson).join(',')}]`
  if (Object.prototype.toString.call(value) === '[object Object]') {
    // SAFETY: LegacyJsonValue permits plain objects only through LegacyJsonObject.
    const object = value as LegacyJsonObject
    return `{${Object.entries(object)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${legacyCanonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function legacySerializeValue(value: RandomValue): string {
  const normalized = LegacyJsonSchema.parse(JSON.parse(JSON.stringify(value)))
  return legacyCanonicalJson(normalized)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const KEY_POOL = [
  'a',
  'A',
  'b',
  'B',
  'z',
  'Z',
  'id',
  'isError',
  'toolCallId',
  'toolName',
  'stepIndex',
  'resultBlobDigest',
  'resultHandle',
  'traceMeta',
  '__proto_safe',
  '0',
  '1',
  '10',
  '2',
  '_private',
  '$meta',
  'café',
  'cafe',
  'Äpfel',
  'apfel',
  '中文键',
  '键A',
  'a-b',
  'a_b',
  'quote"key',
  'line\nkey'
]

const STRING_POOL = [
  '',
  'hello',
  'Line 1\nLine 2\t"quoted"\\slash',
  'Unicode: café 🚀 中文',
  '\u0000\u001fcontrol'
]

function generateRandomLeaf(rand: () => number, allowUndefined: boolean): RandomValue {
  const pick = Math.floor(rand() * (allowUndefined ? 8 : 7))
  switch (pick) {
    case 0:
      return null
    case 1:
      return rand() < 0.5
    case 2:
      return Math.floor((rand() - 0.5) * 100_000)
    case 3: {
      const specials = [-0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 3.14159]
      return specials[Math.floor(rand() * specials.length)]
    }
    case 4:
      return STRING_POOL[Math.floor(rand() * STRING_POOL.length)]
    case 5: {
      const converted = Math.floor(rand() * 100)
      return { toJSON: () => ({ converted, dropped: undefined }) }
    }
    case 6: {
      const empty: RandomValue[] = []
      return empty
    }
    default:
      return undefined
  }
}

function generateRandomValue(
  rand: () => number,
  depth: number,
  allowUndefined: boolean
): RandomValue {
  if (depth >= 4) {
    return generateRandomLeaf(rand, allowUndefined)
  }

  const kind = Math.floor(rand() * 4)
  if (kind === 0) {
    return generateRandomLeaf(rand, allowUndefined)
  }
  if (kind === 1) {
    const length = Math.floor(rand() * 6)
    const arr: RandomValue[] = []
    for (let i = 0; i < length; i += 1) {
      arr.push(generateRandomValue(rand, depth + 1, true))
    }
    return arr
  }
  // SAFETY: Object.create(null) creates a dictionary object conforming to RandomObject.
  const obj: RandomObject = kind === 2 ? (Object.create(null) as RandomObject) : {}
  const fieldCount = Math.floor(rand() * 8)
  for (let i = 0; i < fieldCount; i += 1) {
    const key = KEY_POOL[Math.floor(rand() * KEY_POOL.length)]
    obj[key] = generateRandomValue(rand, depth + 1, true)
  }
  return obj
}

describe('canonicalJson', () => {
  it('user hashes persisted events when mixed-case and Unicode keys appear, then 1,000 randomized payloads match legacy SHA-256 digests', () => {
    const rand = createPrng(0x20261229)

    for (let i = 0; i < 1_000; i += 1) {
      const candidate = generateRandomValue(rand, 0, false)
      const expected = legacySerializeValue(candidate)
      const actualFromUnknown = canonicalJsonFromUnknown(candidate)

      expect(actualFromUnknown).toBe(expected)
      expect(sha256(actualFromUnknown)).toBe(sha256(expected))

      const parsedJson = LegacyJsonSchema.parse(JSON.parse(expected))
      const actualFromTyped = canonicalJson(parsedJson)
      expect(actualFromTyped).toBe(expected)
    }
  })

  it('user passes non-JSON root values when serializing canonical JSON, then serialization throws TypeError', () => {
    expect(() => canonicalJsonFromUnknown(undefined)).toThrow(TypeError)
    expect(() => canonicalJsonFromUnknown(10n)).toThrow(TypeError)
  })
})
