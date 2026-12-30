import type { MemoryRememberInput } from '@mico/coding-agent/knowledge'
import { assertSafeKnowledgeText, unsafeKnowledgeReason } from '@mico/protocol'

const INVISIBLE_CONTROL_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu

const EXTENDED_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])(?:sk|rk)_live_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])gh[usr]_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])ASIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/,
  /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/
]

function isHexCharCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  )
}

function parseHexByte(text: string, offset: number): number | null {
  if (offset + 2 > text.length) return null
  if (!isHexCharCode(text.charCodeAt(offset)) || !isHexCharCode(text.charCodeAt(offset + 1))) {
    return null
  }
  return Number.parseInt(text.slice(offset, offset + 2), 16)
}

function parseHex4(text: string, offset: number): number | null {
  if (offset + 4 > text.length) return null
  for (let i = 0; i < 4; i += 1) {
    if (!isHexCharCode(text.charCodeAt(offset + i))) return null
  }
  return Number.parseInt(text.slice(offset, offset + 4), 16)
}

/**
 * Single-layer decoded-view normalization (URL percent-decode + JSON `\uXXXX` decode +
 * NFKD) so encoded secrets and prompt-injection payloads cannot slip into persistent memory.
 */
function decodeKnowledgeSafetyView(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 0x25) {
      const firstByte = parseHexByte(text, index + 1)
      if (firstByte !== null) {
        if (firstByte < 0x80) {
          out += String.fromCharCode(firstByte)
          index += 3
          continue
        }
        let byteCount = 0
        if ((firstByte & 0xe0) === 0xc0) byteCount = 2
        else if ((firstByte & 0xf0) === 0xe0) byteCount = 3
        else if ((firstByte & 0xf8) === 0xf0) byteCount = 4
        if (byteCount > 0 && index + byteCount * 3 <= text.length) {
          let valid = true
          for (let step = 1; step < byteCount; step += 1) {
            const pos = index + step * 3
            if (text.charCodeAt(pos) !== 0x25) {
              valid = false
              break
            }
            const nextByte = parseHexByte(text, pos + 1)
            if (nextByte === null || (nextByte & 0xc0) !== 0x80) {
              valid = false
              break
            }
          }
          if (valid) {
            try {
              out += decodeURIComponent(text.slice(index, index + byteCount * 3))
              index += byteCount * 3
              continue
            } catch {
              // Fall through to literal character if UTF-8 sequence is invalid.
            }
          }
        }
      }
    }
    if (code === 0x5c && text.charCodeAt(index + 1) === 0x75) {
      const firstUnit = parseHex4(text, index + 2)
      if (firstUnit !== null) {
        if (
          firstUnit >= 0xd800 &&
          firstUnit <= 0xdbff &&
          text.charCodeAt(index + 6) === 0x5c &&
          text.charCodeAt(index + 7) === 0x75
        ) {
          const lowUnit = parseHex4(text, index + 8)
          if (lowUnit !== null && lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
            out += String.fromCharCode(firstUnit, lowUnit)
            index += 12
            continue
          }
        }
        out += String.fromCharCode(firstUnit)
        index += 6
        continue
      }
    }
    out += text[index]
    index += 1
  }
  return out.normalize('NFKD')
}

function assertSafeMemoryWrite(
  input: Pick<
    MemoryRememberInput,
    'key' | 'summary' | 'content' | 'conditions' | 'exceptions' | 'sourceQuote'
  >
): void {
  const fields: string[] = [input.key, input.summary, input.content]
  if (input.conditions?.length) fields.push(...input.conditions)
  if (input.exceptions?.length) fields.push(...input.exceptions)
  if (input.sourceQuote) fields.push(input.sourceQuote)

  assertSafeKnowledgeText(fields, 'Memory write blocked')

  const decodedFields = fields.map(decodeKnowledgeSafetyView)
  assertSafeKnowledgeText(decodedFields, 'Memory write blocked')

  const strippedDecodedFields = decodedFields.map((field) =>
    field.replace(INVISIBLE_CONTROL_RE, '')
  )
  const reason = unsafeKnowledgeReason(strippedDecodedFields)
  if (reason) throw new Error(`Memory write blocked: ${reason}`)

  for (const candidate of strippedDecodedFields) {
    if (EXTENDED_SECRET_PATTERNS.some((pattern) => pattern.test(candidate))) {
      throw new Error(
        'Memory write blocked: Detected credential or secret material. Remove API keys, tokens or private keys before saving.'
      )
    }
  }
}

export { assertSafeMemoryWrite, decodeKnowledgeSafetyView }
