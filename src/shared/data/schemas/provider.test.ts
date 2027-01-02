import { describe, expect, it } from 'vitest'

import {
  type CustomProvider,
  ModelExtraBodySchema,
  ProviderBaseUrlSchema,
  toCustomProviderConfiguration
} from './provider'

describe('provider schemas', () => {
  it.each(['', '   ', 'not-a-url', 'http://', '://missing-scheme'])(
    'user enters a malformed base URL %j when validating a provider, then parsing fails without throwing',
    (value) => {
      const result = ProviderBaseUrlSchema.safeParse(value)
      expect(result.success).toBe(false)
      expect(result.error?.issues[0]?.message).toBe('Enter a valid HTTP or HTTPS base URL.')
    }
  )

  it.each(['ftp://example.com', 'file:///etc/hosts', 'javascript:alert(1)'])(
    'user enters a non-HTTP base URL %j when validating a provider, then only HTTP or HTTPS is accepted',
    (value) => {
      const result = ProviderBaseUrlSchema.safeParse(value)
      expect(result.success).toBe(false)
      expect(result.error?.issues[0]?.message).toBe('Base URL must use HTTP or HTTPS.')
    }
  )

  it('user enters an HTTP or HTTPS base URL when validating a provider, then it parses cleanly', () => {
    expect(ProviderBaseUrlSchema.safeParse('  https://api.example.com/v1  ')).toEqual({
      success: true,
      data: 'https://api.example.com/v1'
    })
    expect(ProviderBaseUrlSchema.safeParse('http://localhost:11434')).toEqual({
      success: true,
      data: 'http://localhost:11434'
    })
  })

  it.each(['openai-compatible', 'openai-responses', 'anthropic-compatible'] as const)(
    'user converts a custom %s provider when preparing a request, then connection fields map without leaking unset keys',
    (apiFormat) => {
      const withoutKey: CustomProvider = {
        id: 'custom-1',
        name: 'Custom',
        apiFormat,
        baseUrl: 'https://api.example.com/v1',
        headers: { 'x-env': 'test' },
        icon: 'cloud'
      }
      expect(toCustomProviderConfiguration(withoutKey)).toEqual({
        provider: apiFormat,
        baseUrl: 'https://api.example.com/v1',
        headers: { 'x-env': 'test' }
      })
      expect('apiKey' in toCustomProviderConfiguration(withoutKey)).toBe(false)

      const withKey: CustomProvider = { ...withoutKey, apiKey: 'sk-test' }
      expect(toCustomProviderConfiguration(withKey)).toEqual({
        provider: apiFormat,
        baseUrl: 'https://api.example.com/v1',
        headers: { 'x-env': 'test' },
        apiKey: 'sk-test'
      })
    }
  )

  it('user configures extra request body when serialized JSON exceeds 8 KiB in UTF-8 bytes, then schema rejects it', () => {
    // {"text":"..."} has 11 bytes of JSON overhead; 2,727 CJK chars * 3 + 11 = 8,192 bytes.
    expect(ModelExtraBodySchema.safeParse({ text: '偏'.repeat(2727) }).success).toBe(true)
    const oversized = ModelExtraBodySchema.safeParse({ text: '偏'.repeat(2728) })
    expect(oversized.success).toBe(false)
    expect(oversized.error?.issues[0]?.message).toBe('Extra request body must be 8 KiB or smaller.')
  })
})
