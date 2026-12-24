import { describe, expect, it } from 'vitest'

import {
  hasEncodedSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets
} from './secret-redactor'

describe('secret redactor', () => {
  it('user redacts provider tokens and private keys when scanning raw text, then every credential is scrubbed', () => {
    const fakeAwsIdSuffix = 'FAKE2345'.repeat(2)
    const samples = [
      'sk-ant-api03-abcdef1234567890',
      'sk-1234567890abcdef1234',
      'sk-proj-1234567890abcdef',
      'ghp_abcdefghijkl12345678',
      'gho_abcdefghijkl12345678',
      'ghu_abcdefghijkl12345678',
      'ghs_abcdefghijkl12345678',
      'ghr_abcdefghijkl12345678',
      'github_pat_1234567890abcdef',
      `AKIA${fakeAwsIdSuffix}`,
      `ASIA${fakeAwsIdSuffix}`,
      'npm_1234567890abcdef',
      'pypi-AgEIcHlwaS5vcmcCJD123456',
      'xoxb-1234567890-abcdef1234',
      'xoxp-1234567890-abcdef1234',
      'sk_live_1234567890abcdef',
      'rk_live_1234567890abcdef',
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----'
    ]

    const input = samples.join('\n')
    const result = redactSecrets(input)

    expect(result.redactedCount).toBe(samples.length)
    for (const secret of samples) {
      expect(result.text).not.toContain(secret)
    }
    expect(result.text).toContain(REDACTED_SECRET_PLACEHOLDER)
  })

  it('user scans high-entropy credential assignments when checking logs, then only secret values are redacted', () => {
    const raw = [
      'OPENAI_API_KEY=xK9mP2qR7vL4nW8z',
      'password: "MyS3cur3P@ss2026!"',
      '{"clientSecret":"v9K2mP8qR4tX7zL1","mode":"production"}',
      'https://api.example.com/v1?api_key=Ab3dEf9gHi2jKl8m&page=2'
    ].join('\n')

    const result = redactSecrets(raw)

    expect(result.redactedCount).toBe(4)
    expect(result.text).toContain(`OPENAI_API_KEY=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(result.text).toContain(`password: "${REDACTED_SECRET_PLACEHOLDER}"`)
    expect(result.text).toContain(
      `{"clientSecret":"${REDACTED_SECRET_PLACEHOLDER}","mode":"production"}`
    )
    expect(result.text).toContain(
      `https://api.example.com/v1?api_key=${REDACTED_SECRET_PLACEHOLDER}&page=2`
    )
  })

  it('user writes benign words and public keys when redacting output, then word boundaries prevent false positives', () => {
    const benign = [
      'The Secretary completed secretarial duties and called tokenize("hello").',
      'Secretary: "xK9mP2qR7vL4nW8z"',
      'secretarial=Ab3dEf9gHi2jKl8m',
      'tokenize: "v9K2mP8qR4tX7zL1"',
      'tokenizer=P@ssw0rd!9xK2mQ7',
      'task-0123456789abcdefghijkl',
      'Bearer short',
      'api_key=placeholder',
      'token=disabled',
      'password=${DB_PASSWORD}',
      'secret=aaaaaaaaaaaa',
      '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----',
      '-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIBAgIJALa8\n-----END CERTIFICATE-----'
    ].join('\n')

    const result = redactSecrets(benign)

    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(benign)
    expect(hasEncodedSecretMaterial(benign)).toBe(false)
  })

  it('user encounters percent, unicode escape, zero-width, or fullwidth obfuscated secrets when redacting, then original spans are scrubbed', () => {
    const urlEncoded = 'url=sk%2Dant%2Dapi03%2Dabcdef1234567890'
    const jsonEscaped = '{"token":"\\u0073\\u006b-1234567890abcdef1234"}'
    const zeroWidthSplit = 'key=gh\u200Bp_abcdefgh\u202Eijkl12345678'
    const fullwidth = 'leak=ｓｋ－1234567890abcdef1234'
    const encodedPem =
      '-----BEGIN%20PRIVATE%20KEY-----%0AMIIEpAIBAAKCAQEA1234%0A-----END%20PRIVATE%20KEY-----'

    const urlResult = redactSecrets(urlEncoded)
    expect(urlResult.redactedCount).toBe(1)
    expect(urlResult.text).toBe(`url=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasEncodedSecretMaterial(urlEncoded)).toBe(true)

    const jsonResult = redactSecrets(jsonEscaped)
    expect(jsonResult.redactedCount).toBe(1)
    expect(JSON.parse(jsonResult.text)).toEqual({ token: REDACTED_SECRET_PLACEHOLDER })
    expect(hasEncodedSecretMaterial(jsonEscaped)).toBe(true)

    const zwResult = redactSecrets(zeroWidthSplit)
    expect(zwResult.redactedCount).toBe(1)
    expect(zwResult.text).toBe(`key=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasEncodedSecretMaterial(zeroWidthSplit)).toBe(true)

    const fwResult = redactSecrets(fullwidth)
    expect(fwResult.redactedCount).toBe(1)
    expect(fwResult.text).toBe(`leak=${REDACTED_SECRET_PLACEHOLDER}`)
    expect(hasEncodedSecretMaterial(fullwidth)).toBe(true)

    const pemResult = redactSecrets(encodedPem)
    expect(pemResult.redactedCount).toBe(1)
    expect(pemResult.text).toBe(REDACTED_SECRET_PLACEHOLDER)
    expect(hasEncodedSecretMaterial(encodedPem)).toBe(true)
  })

  it('user passes double-encoded non-secret strings when scanning single-layer decoded views, then decoding does not recurse', () => {
    const doubleEncoded = 'ref=%2573%256b%252d1234567890abcdef1234'
    const result = redactSecrets(doubleEncoded)

    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(doubleEncoded)
    expect(hasEncodedSecretMaterial(doubleEncoded)).toBe(false)
  })
})
