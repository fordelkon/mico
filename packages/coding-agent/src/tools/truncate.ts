const DEFAULT_TRUNCATE_MAX_LINES = 2_000
const DEFAULT_TRUNCATE_MAX_BYTES = 50 * 1024
const DEFAULT_HEAD_TAIL_MARKER = '\n\n[Output truncated.]\n\n'

type TruncateLimits = {
  maxLines?: number
  maxBytes?: number
}

type TruncationResult = {
  content: string
  truncated: boolean
  truncatedBy: 'lines' | 'bytes' | null
  totalLines: number
  totalBytes: number
  outputLines: number
  outputBytes: number
  firstLineExceedsLimit?: boolean
  lastLinePartial?: boolean
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines++
  }
  return lines
}

/**
 * Returns the longest UTF-8 prefix of `text` whose byte length is <= `maxBytes`
 * without splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
function sliceUtf8Start(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Returns the longest UTF-8 suffix of `text` whose byte length is <= `maxBytes`
 * without splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
function sliceUtf8End(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

function truncateHead(text: string, limits: TruncateLimits = {}): TruncationResult {
  const maxLines = Math.max(0, limits.maxLines ?? DEFAULT_TRUNCATE_MAX_LINES)
  const maxBytes = Math.max(0, limits.maxBytes ?? DEFAULT_TRUNCATE_MAX_BYTES)
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (text.length === 0) {
    return {
      content: '',
      truncated: false,
      truncatedBy: null,
      totalLines: 0,
      totalBytes: 0,
      outputLines: 0,
      outputBytes: 0
    }
  }
  const lines = text.split('\n')
  const totalLines = lines.length
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes
    }
  }
  if (maxLines === 0) {
    return {
      content: '',
      truncated: true,
      truncatedBy: 'lines',
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0
    }
  }
  const firstLineBytes = Buffer.byteLength(lines[0], 'utf8')
  if (firstLineBytes > maxBytes) {
    return {
      content: '',
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true
    }
  }

  const kept: string[] = []
  let outputBytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'
  for (let index = 0; index < lines.length; index++) {
    if (kept.length >= maxLines) {
      truncatedBy = 'lines'
      break
    }
    const line = lines[index]
    const nextBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (outputBytes + nextBytes > maxBytes) {
      truncatedBy = 'bytes'
      break
    }
    kept.push(line)
    outputBytes += nextBytes
  }

  return {
    content: kept.join('\n'),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes
  }
}

function truncateTail(text: string, limits: TruncateLimits = {}): TruncationResult {
  const maxLines = Math.max(0, limits.maxLines ?? DEFAULT_TRUNCATE_MAX_LINES)
  const maxBytes = Math.max(0, limits.maxBytes ?? DEFAULT_TRUNCATE_MAX_BYTES)
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (text.length === 0) {
    return {
      content: '',
      truncated: false,
      truncatedBy: null,
      totalLines: 0,
      totalBytes: 0,
      outputLines: 0,
      outputBytes: 0
    }
  }
  const lines = text.split('\n')
  const totalLines = lines.length
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes
    }
  }
  if (maxLines === 0) {
    return {
      content: '',
      truncated: true,
      truncatedBy: 'lines',
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0
    }
  }

  const keptReversed: string[] = []
  let outputBytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'
  let lastLinePartial = false

  for (let index = lines.length - 1; index >= 0; index--) {
    if (keptReversed.length >= maxLines) {
      truncatedBy = 'lines'
      break
    }
    const line = lines[index]
    const nextBytes = Buffer.byteLength(line, 'utf8') + (keptReversed.length > 0 ? 1 : 0)
    if (outputBytes + nextBytes > maxBytes) {
      truncatedBy = 'bytes'
      if (keptReversed.length === 0) {
        const partial = sliceUtf8End(line, maxBytes)
        if (partial.length > 0) {
          keptReversed.push(partial)
          outputBytes = Buffer.byteLength(partial, 'utf8')
          lastLinePartial = true
        }
      }
      break
    }
    keptReversed.push(line)
    outputBytes += nextBytes
  }

  keptReversed.reverse()
  const result: TruncationResult = {
    content: keptReversed.join('\n'),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: keptReversed.length,
    outputBytes
  }
  if (lastLinePartial) result.lastLinePartial = true
  return result
}

function truncateHeadTail(
  text: string,
  maxBytes: number,
  marker: string = DEFAULT_HEAD_TAIL_MARKER
): TruncationResult {
  const safeMaxBytes = Math.max(0, maxBytes)
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const totalLines = countLines(text)
  if (totalBytes <= safeMaxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes
    }
  }
  if (safeMaxBytes === 0) {
    return {
      content: '',
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0
    }
  }

  const markerBytes = Buffer.byteLength(marker, 'utf8')
  if (safeMaxBytes <= markerBytes) {
    const content = sliceUtf8Start(text, safeMaxBytes)
    return {
      content,
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: countLines(content),
      outputBytes: Buffer.byteLength(content, 'utf8')
    }
  }

  const available = safeMaxBytes - markerBytes
  const headBudget = Math.floor(available / 4)
  const head = sliceUtf8Start(text, headBudget)
  const tailBudget = available - Buffer.byteLength(head, 'utf8')
  const tail = sliceUtf8End(text, tailBudget)
  const content = head + marker + tail

  return {
    content,
    truncated: true,
    truncatedBy: 'bytes',
    totalLines,
    totalBytes,
    outputLines: countLines(content),
    outputBytes: Buffer.byteLength(content, 'utf8')
  }
}

/**
 * Truncates a single line to at most `maxChars` UTF-16 code units without
 * splitting a surrogate pair.
 */
function truncateLine(line: string, maxChars: number): string {
  const safeMax = Math.max(0, maxChars)
  if (line.length <= safeMax) return line
  if (safeMax === 0) return ''
  const suffix = safeMax >= 4 ? '...' : ''
  let end = safeMax - suffix.length
  if (end > 0) {
    const code = line.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return line.slice(0, end) + suffix
}

export {
  DEFAULT_HEAD_TAIL_MARKER,
  DEFAULT_TRUNCATE_MAX_BYTES,
  DEFAULT_TRUNCATE_MAX_LINES,
  sliceUtf8End,
  sliceUtf8Start,
  truncateHead,
  truncateHeadTail,
  truncateLine,
  truncateTail,
  type TruncateLimits,
  type TruncationResult
}
