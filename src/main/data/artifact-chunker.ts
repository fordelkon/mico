import { createHash } from 'node:crypto'

const CHUNK_TARGET_BYTES = 4 * 1024
const L0_PREVIEW_MAX_CHARS = 256

type ArtifactChunk = {
  chunkIndex: number
  startLine: number
  endLine: number
  byteOffset: number
  byteLength: number
  content: string
}

/**
 * Computes the deterministic 24-hex observation handle (`sha256(utf16le).slice(0, 24)`)
 * matching `TurnObservations` in `@mico/agent-runtime`.
 */
function computeArtifactHandle(text: string): string {
  return createHash('sha256').update(text, 'utf16le').digest('hex').slice(0, 24)
}

function buildL0Preview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= L0_PREVIEW_MAX_CHARS) return collapsed
  let end = L0_PREVIEW_MAX_CHARS - 1
  const before = collapsed.charCodeAt(end - 1)
  const after = collapsed.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--
  return `${collapsed.slice(0, end)}…`
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function sliceUtf8Bounded(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text]
  const slices: string[] = []
  let start = 0
  while (start < text.length) {
    let low = 1
    let high = Math.min(text.length - start, maxBytes)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (Buffer.byteLength(text.slice(start, start + mid), 'utf8') <= maxBytes) low = mid
      else high = mid - 1
    }
    let end = start + low
    if (end < text.length) {
      const before = text.charCodeAt(end - 1)
      const after = text.charCodeAt(end)
      if (
        before >= 0xd800 &&
        before <= 0xdbff &&
        after >= 0xdc00 &&
        after <= 0xdfff &&
        end > start + 1
      ) {
        end--
      }
    }
    slices.push(text.slice(start, end))
    start = end
  }
  return slices
}

/**
 * Splits text into ~4 KiB line-aligned chunks so FTS5 BM25 hits report accurate
 * 1-based line ranges and oversized single-line payloads remain bounded.
 */
function chunkTextByLines(text: string): ArtifactChunk[] {
  const lines = splitLines(text)
  if (lines.length === 0) return []

  const chunks: ArtifactChunk[] = []
  let bufferLines: string[] = []
  let bufferBytes = 0
  let chunkStartLine = 1
  let byteCursor = 0
  let chunkStartByteOffset = 0

  const flush = (endLine: number): void => {
    if (bufferLines.length === 0) return
    const content = bufferLines.join('\n')
    const byteLength = Buffer.byteLength(content, 'utf8')
    chunks.push({
      chunkIndex: chunks.length,
      startLine: chunkStartLine,
      endLine,
      byteOffset: chunkStartByteOffset,
      byteLength,
      content
    })
    bufferLines = []
    bufferBytes = 0
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1
    const line = lines[i]
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const separatorBytes = i === 0 ? 0 : 1

    if (lineBytes > CHUNK_TARGET_BYTES) {
      flush(lineNumber - 1)
      let subOffset = byteCursor + separatorBytes
      for (const piece of sliceUtf8Bounded(line, CHUNK_TARGET_BYTES)) {
        const pieceBytes = Buffer.byteLength(piece, 'utf8')
        chunks.push({
          chunkIndex: chunks.length,
          startLine: lineNumber,
          endLine: lineNumber,
          byteOffset: subOffset,
          byteLength: pieceBytes,
          content: piece
        })
        subOffset += pieceBytes
      }
      byteCursor += separatorBytes + lineBytes
      chunkStartLine = lineNumber + 1
      chunkStartByteOffset = byteCursor + 1
      continue
    }

    const addedBytes = bufferLines.length === 0 ? lineBytes : 1 + lineBytes
    if (bufferLines.length > 0 && bufferBytes + addedBytes > CHUNK_TARGET_BYTES) {
      flush(lineNumber - 1)
      chunkStartLine = lineNumber
      chunkStartByteOffset = byteCursor + separatorBytes
    } else if (bufferLines.length === 0) {
      chunkStartLine = lineNumber
      chunkStartByteOffset = byteCursor + separatorBytes
    }

    bufferLines.push(line)
    bufferBytes += bufferLines.length === 1 ? lineBytes : 1 + lineBytes
    byteCursor += separatorBytes + lineBytes
  }

  flush(lines.length)
  return chunks
}

/**
 * Escapes an arbitrary query string into a safe FTS5 MATCH expression by quoting
 * every whitespace-delimited token. Prevents FTS5 syntax errors on punctuation or operators.
 */
function buildFts5Query(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token))
  if (tokens.length === 0) return null
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ')
}

export { buildFts5Query, buildL0Preview, chunkTextByLines, computeArtifactHandle, splitLines }
export type { ArtifactChunk }
