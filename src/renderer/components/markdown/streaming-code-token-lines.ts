import type { RecallToken } from '@shikijs/stream'
import type { HighlighterCore, ThemedToken } from 'shiki/core'

type StableCode = {
  stable: string
  tail: string
}

type HighlightSession = {
  closed: boolean
  generation: number
  highlighter: HighlighterCore
  language: string
  lineBreaksBeforeToken: number[]
  lineCache: {
    dirtyTokenIndex: number | null
    lines: ThemedToken[][]
    revision: number
    snapshotRevision: number
  }
  publicationCancel: (() => void) | null
  publicationScheduled: boolean
  published: number
  publishWaiters: Array<() => void>
  reader: ReadableStreamDefaultReader<ThemedToken | RecallToken>
  readerTask: Promise<void>
  rawTail: string
  stableCode: string
  tokens: ThemedToken[]
  writer: WritableStreamDefaultWriter<string>
  failure: unknown
}

function areHtmlStylesEqual(
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  let leftCount = 0
  for (const key in left) {
    if (!Object.hasOwn(left, key)) continue
    leftCount += 1
    if (right[key] !== left[key]) return false
  }
  let rightCount = 0
  for (const key in right) {
    if (Object.hasOwn(right, key)) rightCount += 1
  }
  return leftCount === rightCount
}

function pushCompactToken(
  line: ThemedToken[],
  content: string,
  offset: number,
  htmlStyle: Record<string, string> | undefined
): void {
  const previous = line.at(-1)
  if (previous && areHtmlStylesEqual(previous.htmlStyle, htmlStyle)) {
    previous.content += content
    return
  }
  line.push(htmlStyle ? { content, offset, htmlStyle } : { content, offset })
}

/**
 * Strips unused Shiki metadata fields and merges adjacent tokens with identical
 * `htmlStyle` (light/dark colors & font styles) to cut code DOM nodes and cache RAM.
 */
function compactAndCoalesceLine(line: readonly ThemedToken[]): ThemedToken[] {
  if (line.length === 0) return []
  const result: ThemedToken[] = []
  for (const token of line) {
    if (!token.content) continue
    pushCompactToken(result, token.content, token.offset, token.htmlStyle)
  }
  return result
}

function compactAndCoalesceLines(lines: readonly (readonly ThemedToken[])[]): ThemedToken[][] {
  return lines.map(compactAndCoalesceLine)
}

function splitStableCode(code: string, _isStreaming: boolean): StableCode {
  // Feed the current tail into Shiki's recall-capable stream so it can update
  // tokens as a line grows instead of leaving the tail as permanently raw text.
  return { stable: code, tail: '' }
}

function countLineBreaks(content: string): number {
  let count = 0
  for (const character of content) {
    if (character === '\n') count += 1
  }
  return count
}

function markTokenLinesDirty(session: HighlightSession, tokenIndex: number): void {
  session.lineCache.dirtyTokenIndex = Math.min(
    session.lineCache.dirtyTokenIndex ?? tokenIndex,
    tokenIndex
  )
  session.lineCache.revision += 1
}

function applyStreamingToken(session: HighlightSession, token: ThemedToken | RecallToken): void {
  if ('recall' in token) {
    const tokenIndex = Math.max(0, session.tokens.length - token.recall)
    if (tokenIndex === session.tokens.length) return

    session.tokens.splice(tokenIndex, token.recall)
    session.lineBreaksBeforeToken.splice(tokenIndex, token.recall)
    markTokenLinesDirty(session, tokenIndex)
    return
  }

  const previousTokenIndex = session.tokens.length - 1
  const lineBreaksBeforeToken =
    previousTokenIndex < 0
      ? 0
      : session.lineBreaksBeforeToken[previousTokenIndex] +
        countLineBreaks(session.tokens[previousTokenIndex].content)

  session.lineBreaksBeforeToken.push(lineBreaksBeforeToken)
  markTokenLinesDirty(session, session.tokens.length)
  session.tokens.push(token)
}

function isAppendOnly(previous: string, next: string): boolean {
  return next.startsWith(previous)
}

function appendTokenToLines(
  lines: ThemedToken[][],
  token: ThemedToken,
  content = token.content
): void {
  const parts = content.split('\n')
  let offset = token.offset

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part) {
      const targetLine = lines.at(-1)
      if (targetLine) pushCompactToken(targetLine, part, offset, token.htmlStyle)
    }
    offset += part.length + 1
    if (index < parts.length - 1) lines.push([])
  }
}

function getLineBreakCountBeforeToken(session: HighlightSession, tokenIndex: number): number {
  if (tokenIndex < session.lineBreaksBeforeToken.length) {
    return session.lineBreaksBeforeToken[tokenIndex]
  }

  const previousTokenIndex = tokenIndex - 1
  if (previousTokenIndex < 0) return 0

  return (
    session.lineBreaksBeforeToken[previousTokenIndex] +
    countLineBreaks(session.tokens[previousTokenIndex].content)
  )
}

function rebuildTokenLines(session: HighlightSession, dirtyTokenIndex: number): ThemedToken[][] {
  const reusableLineCount = getLineBreakCountBeforeToken(session, dirtyTokenIndex)
  let rebuildTokenIndex = 0
  let rebuildContentOffset = 0

  for (let tokenIndex = dirtyTokenIndex - 1; tokenIndex >= 0; tokenIndex -= 1) {
    const lineBreakIndex = session.tokens[tokenIndex].content.lastIndexOf('\n')
    if (lineBreakIndex === -1) continue

    rebuildTokenIndex = tokenIndex
    rebuildContentOffset = lineBreakIndex + 1
    break
  }

  const rebuiltLines: ThemedToken[][] = [[]]
  for (let tokenIndex = rebuildTokenIndex; tokenIndex < session.tokens.length; tokenIndex += 1) {
    const token = session.tokens[tokenIndex]
    appendTokenToLines(
      rebuiltLines,
      token,
      tokenIndex === rebuildTokenIndex ? token.content.slice(rebuildContentOffset) : token.content
    )
  }

  if (session.tokens.at(-1)?.content.endsWith('\n')) rebuiltLines.pop()

  return [...session.lineCache.lines.slice(0, reusableLineCount), ...rebuiltLines]
}

function getTokenLines(session: HighlightSession): ThemedToken[][] {
  if (session.lineCache.snapshotRevision === session.lineCache.revision) {
    return session.lineCache.lines
  }

  session.lineCache.lines = rebuildTokenLines(session, session.lineCache.dirtyTokenIndex ?? 0)
  session.lineCache.dirtyTokenIndex = null
  session.lineCache.snapshotRevision = session.lineCache.revision
  return session.lineCache.lines
}

export {
  applyStreamingToken,
  compactAndCoalesceLines,
  getTokenLines,
  type HighlightSession,
  isAppendOnly,
  splitStableCode
}
