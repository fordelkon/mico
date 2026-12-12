import type { MemoryRecord } from '@mico/coding-agent'
import { MAX_MEMORY_PREFERENCES_BYTES } from './schema'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const commonWords = new Set(
  'the and are for from that this with what how can you please our should when 我们 怎么 如何 请问 这个'.split(
    ' '
  )
)

function terms(text: string, query?: ReadonlySet<string>): Set<string> {
  const words = new Set<string>()
  const normalized = text
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
  const eligible = (word: string) => !commonWords.has(word) && (!query || query.has(word))
  // Match ordinary language to technical identifiers such as cache_policy or cachePolicy.
  const prose = normalized.replace(/[._\p{Script=Han}]+/gu, ' ')
  for (const { segment, isWordLike } of segmenter.segment(prose)) {
    if (isWordLike && segment.length > 1 && eligible(segment)) words.add(segment)
  }
  // Index all query pairs, but count only independent hits in each summary.
  // Otherwise the overlap in 数据库 alone qualifies both backups and migrations.
  let end = 0
  for (const match of normalized.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
    const pair = match[1]
    if (match.index < end || words.has(pair) || !eligible(pair)) continue
    words.add(pair)
    if (query) end = match.index + pair.length
  }
  return words
}

/** A named topic gets first claim on space, followed by preferences and other relevant topics. */
function recallSummaries(records: MemoryRecord[], requestText: string): string {
  // Long pastes often precede the actual question. Keep both ends in the same budget.
  const query =
    requestText.length <= 4096
      ? requestText
      : requestText.slice(0, 2048) + '\n' + requestText.slice(-2047)
  const queryTerms = terms(query)
  const mentionedKeys = new Set(
    query
      .normalize('NFKC')
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9._-]*/gu)
      ?.map((key) => key.replace(/\.+$/u, ''))
  )
  const preferences: MemoryRecord[] = []
  const related: { record: MemoryRecord; matches: number; exactKey: boolean }[] = []
  // Resolve project overrides before scoring. A shared record cannot displace
  // the project version by matching more words or by using another category.
  const seen = new Set<string>()
  for (const record of records) {
    if (seen.has(record.key)) continue
    seen.add(record.key)
    if (record.category === 'user' || record.category === 'feedback') {
      preferences.push(record)
      continue
    }
    const exactKey = mentionedKeys.has(record.key)
    if (!queryTerms.size && !exactKey) continue
    const matches = terms(record.key + ' ' + record.summary, queryTerms).size
    if (exactKey || matches >= 2) related.push({ record, matches, exactKey })
  }
  related.sort(
    (left, right) => Number(right.exactKey) - Number(left.exactKey) || right.matches - left.matches
  )
  const lines: string[] = []
  let bytes = 0
  function append(record: MemoryRecord): boolean {
    const { content: _content, ...summary } = record
    const line = JSON.stringify(summary)
    const nextBytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes + nextBytes > MAX_MEMORY_PREFERENCES_BYTES) return false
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
  for (const { record, exactKey } of related) {
    if (topics === 3) break
    if (!exactKey && append(record)) topics++
  }
  return lines.join('\n')
}

export { recallSummaries }
