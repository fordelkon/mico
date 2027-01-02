import { sliceUtf8HeadTail } from '@mico/protocol'

const DEFAULT_HEAD_TAIL_MARKER = '\n\n[Output truncated.]\n\n'

type TruncationResult = {
  content: string
  truncated: boolean
  truncatedBy: 'bytes' | null
  totalLines: number
  totalBytes: number
  outputLines: number
  outputBytes: number
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines++
  }
  return lines
}

function truncateHeadTail(
  text: string,
  maxBytes: number,
  marker: string = DEFAULT_HEAD_TAIL_MARKER
): TruncationResult {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const totalLines = countLines(text)
  const result = sliceUtf8HeadTail(text, maxBytes, {
    marker,
    headRatio: 0.25,
    tightBudgetFallback: 'slice-text'
  })
  if (!result.truncated) {
    return {
      content: result.text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes
    }
  }
  return {
    content: result.text,
    truncated: true,
    truncatedBy: 'bytes',
    totalLines,
    totalBytes,
    outputLines: countLines(result.text),
    outputBytes: Buffer.byteLength(result.text, 'utf8')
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

export { DEFAULT_HEAD_TAIL_MARKER, truncateHeadTail, truncateLine, type TruncationResult }
