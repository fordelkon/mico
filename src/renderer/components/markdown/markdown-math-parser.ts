type KatexModule = typeof import('katex').default

const TOKEN_PREFIX = '\uE000MICO_MATH:'
const TOKEN_SUFFIX = '\uE001'
const MATH_LINK_HREF = '#mico-math'
const MATH_RENDER_CACHE_MAX_ENTRIES = 128

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const MATH_ENVIRONMENT_STICKY = /\\begin\{([A-Za-z*]+)\}/y
const FENCE_LINE_STICKY = / {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/y
const MATH_TOKEN_RE = new RegExp(
  `^${TOKEN_PREFIX}(inline|block|draft):([0-9a-f]+)${TOKEN_SUFFIX}$`,
  'i'
)
const HEX_ENCODED_RE = /^(?:[0-9a-f]{2})+$/i
const NEWLINE_RE = /[\r\n]/
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z\d_]*$/
const NUMBER_RE = /^\d+(?:\.\d+)?$/
const NUMERIC_RANGE_RE = /^\d+(?:\.\d+)?\s*[-–—]\s*$/
const DIGIT_RE = /\d/
const MATH_SIGNAL_RE = /\\[A-Za-z]+|\^|_|[=+*/<>]|[()[\]{}]/

const DISPLAY_ENVIRONMENTS = new Set([
  'align',
  'align*',
  'equation',
  'equation*',
  'gather',
  'gather*',
  'multline',
  'multline*'
])
const mathRenderCache = new Map<string, string>()

let loadedKatex: KatexModule | null = null
let katexLoadPromise: Promise<KatexModule> | null = null

function loadMarkdownMathRenderer(): Promise<KatexModule> {
  if (loadedKatex) return Promise.resolve(loadedKatex)
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([import('katex'), import('katex/dist/katex.min.css')])
      .then(([katexModule]) => {
        loadedKatex = katexModule.default
        return loadedKatex
      })
      .catch((error) => {
        katexLoadPromise = null
        throw error
      })
  }
  return katexLoadPromise
}

function isMarkdownMathRendererLoaded(): boolean {
  return loadedKatex !== null
}

type MarkdownMathParserCache = {
  isStreaming: boolean
  source: string
  result: string
  checkpointSourceOffset: number
  checkpointResult: string
  checkpointHasMath: boolean
}

type PrepareMarkdownMathOptions = {
  isStreaming?: boolean
}

type MarkdownMath = {
  display: boolean
  draft?: boolean
  formula: string
}

function createMarkdownMathParserCache(): MarkdownMathParserCache {
  return {
    isStreaming: false,
    source: '',
    result: '',
    checkpointSourceOffset: 0,
    checkpointResult: '',
    checkpointHasMath: false
  }
}

function encodeFormula(formula: string): string {
  const bytes = textEncoder.encode(formula)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function decodeFormula(encoded: string): string | null {
  if (!HEX_ENCODED_RE.test(encoded)) return null

  const byteLength = encoded.length / 2
  const bytes = new Uint8Array(byteLength)
  for (let index = 0; index < byteLength; index += 1) {
    bytes[index] = Number.parseInt(encoded.slice(index * 2, index * 2 + 2), 16)
  }
  try {
    return textDecoder.decode(bytes)
  } catch {
    return null
  }
}

function toMathLink(formula: string, display: boolean): string {
  const token = `${TOKEN_PREFIX}${display ? 'block' : 'inline'}:${encodeFormula(formula)}${TOKEN_SUFFIX}`
  return `[${token}](${MATH_LINK_HREF})`
}

function toMathDraftLink(rawFormula: string): string {
  const token = `${TOKEN_PREFIX}draft:${encodeFormula(rawFormula)}${TOKEN_SUFFIX}`
  return `[${token}](${MATH_LINK_HREF})`
}

function isAtLineStart(source: string, index: number): boolean {
  let cursor = index - 1
  while (cursor >= 0 && (source[cursor] === ' ' || source[cursor] === '\t')) {
    cursor -= 1
  }
  return cursor < 0 || source[cursor] === '\n'
}

function hasLaterFence(source: string, from: number): boolean {
  let lineStart = source.indexOf('\n', from)
  while (lineStart !== -1) {
    const nextLine = lineStart + 1
    if (findFence(source, nextLine)) return true
    lineStart = source.indexOf('\n', nextLine)
  }
  return false
}

function isEscaped(source: string, index: number): boolean {
  let slashCount = 0
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {
    slashCount += 1
  }
  return slashCount % 2 === 1
}

function findUnescaped(source: string, needle: string, from: number): number {
  let cursor = source.indexOf(needle, from)
  while (cursor !== -1 && isEscaped(source, cursor)) {
    cursor = source.indexOf(needle, cursor + needle.length)
  }
  return cursor
}

function findClosingDollar(source: string, from: number): number {
  for (let cursor = from; cursor < source.length; cursor += 1) {
    if (source[cursor] !== '$' || isEscaped(source, cursor)) continue
    if (source[cursor - 1] === '$' || source[cursor + 1] === '$') continue
    return cursor
  }
  return -1
}

function isQualifiedSingleDollar(formula: string, source: string, closeIndex: number): boolean {
  if (!formula || formula.trim() !== formula || NEWLINE_RE.test(formula)) return false
  if (IDENTIFIER_RE.test(formula)) return false
  if (NUMBER_RE.test(formula)) return false
  if (NUMERIC_RANGE_RE.test(formula) && DIGIT_RE.test(source[closeIndex + 1] ?? '')) {
    return false
  }

  return MATH_SIGNAL_RE.test(formula)
}

function findFence(source: string, index: number): { marker: string; end: number } | null {
  if (index > 0 && source[index - 1] !== '\n') return null

  FENCE_LINE_STICKY.lastIndex = index
  const match = FENCE_LINE_STICKY.exec(source)
  if (!match) return null

  return { marker: match[1], end: FENCE_LINE_STICKY.lastIndex }
}

function isFenceClose(source: string, index: number, marker: string): number | null {
  if (index > 0 && source[index - 1] !== '\n') return null

  FENCE_LINE_STICKY.lastIndex = index
  const match = FENCE_LINE_STICKY.exec(source)
  if (!match || match[1][0] !== marker[0] || match[1].length < marker.length) return null

  return FENCE_LINE_STICKY.lastIndex
}

function skipInlineCode(source: string, index: number): number {
  let length = 1
  while (source[index + length] === '`') length += 1

  const delimiter = '`'.repeat(length)
  const close = source.indexOf(delimiter, index + length)
  return close === -1 ? source.length : close + length
}

function parseMathToken(token: string): MarkdownMath | null {
  const match = MATH_TOKEN_RE.exec(token)
  if (!match) return null

  const formula = decodeFormula(match[2])
  if (formula === null) return null
  if (match[1] === 'draft') return { display: true, draft: true, formula }
  return { display: match[1] === 'block', formula }
}

function decodeMarkdownMath(token: string): MarkdownMath | null {
  return parseMathToken(token)
}

function renderMarkdownMath(formula: string, display: boolean): string | null {
  const cacheKey = `${display ? 'block' : 'inline'}:${formula}`
  const cached = mathRenderCache.get(cacheKey)
  if (cached !== undefined) {
    mathRenderCache.delete(cacheKey)
    mathRenderCache.set(cacheKey, cached)
    return cached
  }

  if (!loadedKatex) return null

  const rendered = loadedKatex.renderToString(formula, {
    displayMode: display,
    output: 'htmlAndMathml',
    strict: 'warn',
    throwOnError: false,
    trust: false
  })
  mathRenderCache.set(cacheKey, rendered)
  if (mathRenderCache.size > MATH_RENDER_CACHE_MAX_ENTRIES) {
    const oldestCacheKey = mathRenderCache.keys().next().value
    if (oldestCacheKey !== undefined) mathRenderCache.delete(oldestCacheKey)
  }

  return rendered
}

function prepareMarkdownMath(
  source: string,
  cache: MarkdownMathParserCache,
  options?: PrepareMarkdownMathOptions
): string {
  const isStreaming = options?.isStreaming ?? false
  if (source === cache.source && isStreaming === cache.isStreaming) return cache.result

  if (!source.includes('$') && !source.includes('\\')) {
    cache.isStreaming = isStreaming
    cache.source = source
    cache.result = source
    cache.checkpointSourceOffset = 0
    cache.checkpointResult = ''
    cache.checkpointHasMath = false
    return source
  }

  const canResume =
    cache.checkpointSourceOffset > 0 &&
    cache.source.length >= cache.checkpointSourceOffset &&
    source.length >= cache.source.length &&
    source.startsWith(cache.source)

  const resumeOffset = canResume ? cache.checkpointSourceOffset : 0
  const resumeHasMath = canResume ? cache.checkpointHasMath : false
  const resumeResult = canResume ? cache.checkpointResult : ''

  const chunks: string[] = []
  let plainStart = resumeOffset
  let cursor = resumeOffset
  let fenceMarker: string | null = null
  let hasUnclosedMathOpener = false
  let lastSafeOffset = resumeOffset
  let lastSafeChunkCount = 0
  let lastSafePlainStart = resumeOffset

  const emitMath = (formula: string, display: boolean, nextCursor: number): void => {
    if (cursor > plainStart) chunks.push(source.slice(plainStart, cursor))
    chunks.push(toMathLink(formula, display))
    cursor = nextCursor
    plainStart = nextCursor
  }

  const emitDraftMath = (rawFormula: string, nextCursor: number): void => {
    if (cursor > plainStart) chunks.push(source.slice(plainStart, cursor))
    chunks.push(toMathDraftLink(rawFormula))
    cursor = nextCursor
    plainStart = nextCursor
  }

  while (cursor < source.length) {
    if (fenceMarker) {
      const closeEnd = isFenceClose(source, cursor, fenceMarker)
      if (closeEnd !== null) {
        cursor = closeEnd
        fenceMarker = null
      } else {
        const nextNewline = source.indexOf('\n', cursor)
        cursor = nextNewline === -1 ? source.length : nextNewline + 1
      }
      continue
    }

    const fence = findFence(source, cursor)
    if (fence) {
      cursor = fence.end
      fenceMarker = fence.marker
      continue
    }

    if (source[cursor] === '`') {
      cursor = skipInlineCode(source, cursor)
      continue
    }

    if (!isEscaped(source, cursor) && source.startsWith('\\(', cursor)) {
      const close = findUnescaped(source, '\\)', cursor + 2)
      if (close !== -1) {
        const formula = source.slice(cursor + 2, close)
        if (formula) {
          emitMath(formula, false, close + 2)
          continue
        }
      } else {
        hasUnclosedMathOpener = true
      }
    }

    if (!isEscaped(source, cursor) && source.startsWith('\\[', cursor)) {
      const close = findUnescaped(source, '\\]', cursor + 2)
      if (close !== -1) {
        const formula = source.slice(cursor + 2, close)
        if (formula) {
          emitMath(formula, true, close + 2)
          continue
        }
      } else if (isStreaming && !hasLaterFence(source, cursor + 2)) {
        const tail = source.slice(cursor + 2)
        if (isAtLineStart(source, cursor) || NEWLINE_RE.test(tail) || MATH_SIGNAL_RE.test(tail)) {
          emitDraftMath(source.slice(cursor), source.length)
          break
        }
        hasUnclosedMathOpener = true
      } else {
        hasUnclosedMathOpener = true
      }
    }

    if (!isEscaped(source, cursor) && source.startsWith('$$', cursor)) {
      const close = findUnescaped(source, '$$', cursor + 2)
      if (close !== -1) {
        const formula = source.slice(cursor + 2, close)
        if (formula) {
          emitMath(formula, true, close + 2)
          continue
        }
      } else if (isStreaming && !hasLaterFence(source, cursor + 2)) {
        emitDraftMath(source.slice(cursor), source.length)
        break
      } else {
        hasUnclosedMathOpener = true
      }
    }

    if (!isEscaped(source, cursor) && source[cursor] === '\\') {
      MATH_ENVIRONMENT_STICKY.lastIndex = cursor
      const environment = MATH_ENVIRONMENT_STICKY.exec(source)
      if (environment && DISPLAY_ENVIRONMENTS.has(environment[1])) {
        const endMarker = `\\end{${environment[1]}}`
        const close = source.indexOf(endMarker, cursor + environment[0].length)
        if (close !== -1) {
          const end = close + endMarker.length
          emitMath(source.slice(cursor, end), true, end)
          continue
        }
        if (isStreaming && !hasLaterFence(source, cursor + environment[0].length)) {
          emitDraftMath(source.slice(cursor), source.length)
          break
        }
        hasUnclosedMathOpener = true
      }
    }

    if (!isEscaped(source, cursor) && source[cursor] === '$' && source[cursor + 1] !== '$') {
      const close = findClosingDollar(source, cursor + 1)
      if (close !== -1) {
        const formula = source.slice(cursor + 1, close)
        if (isQualifiedSingleDollar(formula, source, close)) {
          emitMath(formula, false, close + 1)
          continue
        }
      }
    }

    if (!hasUnclosedMathOpener && source[cursor] === '\n' && source[cursor + 1] === '\n') {
      lastSafeOffset = cursor + 2
      lastSafeChunkCount = chunks.length
      lastSafePlainStart = plainStart
      cursor += 2
      continue
    }

    cursor += 1
  }

  let nextCheckpointResult = resumeResult
  let nextCheckpointHasMath = resumeHasMath
  if (lastSafeOffset > resumeOffset) {
    if (lastSafeChunkCount === 0 && !resumeHasMath) {
      nextCheckpointHasMath = false
      nextCheckpointResult = ''
    } else {
      const prefixBase = resumeHasMath ? resumeResult : source.slice(0, resumeOffset)
      const safeSuffixChunks =
        lastSafeChunkCount > 0 ? chunks.slice(0, lastSafeChunkCount).join('') : ''
      const safePlainTail =
        lastSafeOffset > lastSafePlainStart ? source.slice(lastSafePlainStart, lastSafeOffset) : ''
      nextCheckpointResult = `${prefixBase}${safeSuffixChunks}${safePlainTail}`
      nextCheckpointHasMath = true
    }
  }

  let result: string
  if (chunks.length === 0) {
    result = resumeHasMath ? `${resumeResult}${source.slice(resumeOffset)}` : source
  } else {
    if (plainStart < source.length) chunks.push(source.slice(plainStart))
    const prefixBase = resumeHasMath ? resumeResult : source.slice(0, resumeOffset)
    result = prefixBase ? `${prefixBase}${chunks.join('')}` : chunks.join('')
  }

  cache.isStreaming = isStreaming
  cache.source = source
  cache.result = result
  cache.checkpointSourceOffset = lastSafeOffset
  cache.checkpointResult = nextCheckpointResult
  cache.checkpointHasMath = nextCheckpointHasMath
  return result
}

export {
  createMarkdownMathParserCache,
  decodeMarkdownMath,
  isMarkdownMathRendererLoaded,
  loadMarkdownMathRenderer,
  MATH_LINK_HREF,
  type MarkdownMath,
  type MarkdownMathParserCache,
  type PrepareMarkdownMathOptions,
  prepareMarkdownMath,
  renderMarkdownMath
}
