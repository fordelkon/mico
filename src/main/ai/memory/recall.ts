import type { MemoryRecord } from '@mico/coding-agent'
import { MAX_MEMORY_PREFERENCES_BYTES } from './schema'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const commonWords = new Set(
  'the and are for from that this with what how can you please our should when 我们 怎么 如何 请问 这个'.split(
    ' '
  )
)

function terms(text: string): Set<string> {
  const words = new Set<string>()
  const normalized = text.normalize('NFKC').toLowerCase()
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (isWordLike && segment.length > 1 && !commonWords.has(segment)) words.add(segment)
  }
  // ICU can split technical terms such as 缓存 into single characters.
  for (const [, pair] of normalized.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
    if (!commonWords.has(pair)) words.add(pair)
  }
  return words
}

/** A named topic gets first claim on space, followed by preferences and other relevant topics. */
function recallSummaries(records: MemoryRecord[], requestText: string): string {
  const query = requestText.slice(0, 4096).normalize('NFKC').toLowerCase()
  const queryTerms = terms(query)
  const mentionedKeys = new Set(
    query.match(/[a-z0-9][a-z0-9._-]*/gu)?.map((key) => key.replace(/\.+$/u, ''))
  )
  const preferences: MemoryRecord[] = []
  const related: { record: MemoryRecord; matches: number; exactKey: boolean }[] = []
  for (const record of records) {
    if (record.category === 'user' || record.category === 'feedback') {
      preferences.push(record)
      continue
    }
    const exactKey = mentionedKeys.has(record.key)
    if (!queryTerms.size && !exactKey) continue
    const matches = [...terms(record.key + ' ' + record.summary)].filter((word) =>
      queryTerms.has(word)
    )
    if (exactKey || matches.length >= 2) related.push({ record, matches: matches.length, exactKey })
  }
  related.sort(
    (left, right) => Number(right.exactKey) - Number(left.exactKey) || right.matches - left.matches
  )
  const seen = new Set<string>()
  const lines: string[] = []
  let bytes = 0
  function append(record: MemoryRecord): boolean {
    if (seen.has(record.key)) return false
    const { content: _content, ...summary } = record
    const line = JSON.stringify(summary)
    const nextBytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes + nextBytes > MAX_MEMORY_PREFERENCES_BYTES) return false
    seen.add(record.key)
    lines.push(line)
    bytes += nextBytes
    return true
  }
  let topics = 0
  for (const { record, exactKey } of related) {
    if (!exactKey || topics === 3) break
    if (append(record)) topics++
  }
  for (const record of preferences) append(record)
  for (const { record } of related) {
    if (topics === 3) break
    if (append(record)) topics++
  }
  return lines.join('\n')
}

export { recallSummaries }
