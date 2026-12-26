import {
  buildBraceSignature,
  isIdentifierPart,
  isIdentifierStart,
  nextNonEmptyLineTrimmed,
  shouldContinueDeclarationHeader,
  type MatchedDeclaration,
  type SymbolOutlineEntry
} from './types'

export type BraceLanguage = 'js' | 'go' | 'rs'

interface BraceLexerState {
  blockCommentDepth: number
  inGoRawString: boolean
  rustRawStringHashes: number | null
  inTemplate: boolean
  templateBraceDepths: number[]
  braceDepth: number
  parenDepth: number
  bracketDepth: number
}

interface BraceLineSummary {
  sawBrace: boolean
  sawTopLevelSemicolon: boolean
  codeTail: string
}

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do'
])

const JS_REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>'
])

function createBraceLexerState(): BraceLexerState {
  return {
    blockCommentDepth: 0,
    inGoRawString: false,
    rustRawStringHashes: null,
    inTemplate: false,
    templateBraceDepths: [],
    braceDepth: 0,
    parenDepth: 0,
    bracketDepth: 0
  }
}

function isAtTopLevelLexicalState(state: BraceLexerState): boolean {
  return (
    state.blockCommentDepth === 0 &&
    !state.inGoRawString &&
    state.rustRawStringHashes === null &&
    !state.inTemplate &&
    state.braceDepth === 0 &&
    state.parenDepth === 0 &&
    state.bracketDepth === 0
  )
}

/**
 * Attempts to scan a JS/TS regex literal starting at `start` (the opening `/`).
 * Returns the index immediately after the closing `/` (and flags), or `-1` if
 * no valid same-line closing `/` is found (in which case `/` is division).
 */
function scanJsRegexEnd(line: string, start: number): number {
  let inCharClass = false
  let i = start + 1
  while (i < line.length) {
    const ch = line[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') {
      inCharClass = true
    } else if (ch === ']') {
      inCharClass = false
    } else if (ch === '/' && !inCharClass) {
      i += 1
      while (i < line.length && isIdentifierStart(line[i])) {
        i += 1
      }
      return i
    }
    i += 1
  }
  return -1
}

/** Checks for a Rust raw string opening (`r"..."`, `r#"..."#`, `br#"..."#`) at `index`. */
function matchRustRawStringOpen(
  line: string,
  index: number
): { hashCount: number; nextIndex: number } | null {
  if (line[index] !== 'r') return null
  if (index > 0) {
    const prev = line[index - 1]
    const isByteRawPrefix = prev === 'b' && (index === 1 || !isIdentifierPart(line[index - 2]))
    if (isIdentifierPart(prev) && !isByteRawPrefix) return null
  }
  let cursor = index + 1
  while (cursor < line.length && line[cursor] === '#') {
    cursor += 1
  }
  if (cursor < line.length && line[cursor] === '"') {
    return { hashCount: cursor - index - 1, nextIndex: cursor + 1 }
  }
  return null
}

function advanceBraceLexerLine(
  line: string,
  lang: BraceLanguage,
  state: BraceLexerState
): BraceLineSummary {
  let sawBrace = false
  let sawTopLevelSemicolon = false
  let allowRegex = true
  let codeChunk = ''
  let i = 0
  const len = line.length

  while (i < len) {
    const ch = line[i]
    const next = i + 1 < len ? line[i + 1] : ''

    if (state.blockCommentDepth > 0) {
      if (lang === 'rs' && ch === '/' && next === '*') {
        state.blockCommentDepth += 1
        i += 2
      } else if (ch === '*' && next === '/') {
        state.blockCommentDepth -= 1
        i += 2
      } else {
        i += 1
      }
      continue
    }

    if (state.inGoRawString) {
      if (ch === '`') {
        state.inGoRawString = false
      }
      i += 1
      continue
    }

    if (state.rustRawStringHashes !== null) {
      if (ch === '"') {
        let hashes = 0
        while (
          hashes < state.rustRawStringHashes &&
          i + 1 + hashes < len &&
          line[i + 1 + hashes] === '#'
        ) {
          hashes += 1
        }
        if (hashes === state.rustRawStringHashes) {
          state.rustRawStringHashes = null
          i += 1 + hashes
          continue
        }
      }
      i += 1
      continue
    }

    if (state.inTemplate) {
      if (ch === '\\') {
        i += 2
      } else if (ch === '`') {
        state.inTemplate = false
        allowRegex = false
        i += 1
      } else if (ch === '$' && next === '{') {
        state.templateBraceDepths.push(state.braceDepth)
        state.braceDepth += 1
        state.inTemplate = false
        allowRegex = true
        i += 2
      } else {
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '/') {
      break
    }
    if (ch === '/' && next === '*') {
      state.blockCommentDepth = 1
      i += 2
      continue
    }

    if (lang === 'js' && ch === '/' && allowRegex) {
      const regexEnd = scanJsRegexEnd(line, i)
      if (regexEnd !== -1) {
        codeChunk += line.slice(i, regexEnd)
        allowRegex = false
        i = regexEnd
        continue
      }
    }

    if (lang === 'rs') {
      const rawOpen = matchRustRawStringOpen(line, i)
      if (rawOpen !== null) {
        state.rustRawStringHashes = rawOpen.hashCount
        i = rawOpen.nextIndex
        continue
      }
    }

    if (ch === '"') {
      i += 1
      while (i < len) {
        if (line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === '"') {
          i += 1
          break
        }
        i += 1
      }
      codeChunk += '""'
      allowRegex = false
      continue
    }

    if (ch === "'") {
      if (lang === 'rs') {
        // Distinguish Rust char literals ('{', '\n', '\u{7f}') from lifetimes ('a, 'static).
        if (next === '\\') {
          i += 2
          while (i < len && line[i] !== "'") {
            i += 1
          }
          if (i < len && line[i] === "'") i += 1
          codeChunk += "''"
          continue
        }
        if (i + 2 < len && line[i + 2] === "'") {
          codeChunk += "''"
          i += 3
          continue
        }
        codeChunk += "'"
        i += 1
        continue
      }
      i += 1
      while (i < len) {
        if (line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === "'") {
          i += 1
          break
        }
        i += 1
      }
      codeChunk += "''"
      allowRegex = false
      continue
    }

    if (ch === '`') {
      if (lang === 'js') {
        state.inTemplate = true
        i += 1
        continue
      }
      if (lang === 'go') {
        state.inGoRawString = true
        i += 1
        continue
      }
    }

    if (isIdentifierStart(ch)) {
      const wordStart = i
      i += 1
      while (i < len && isIdentifierPart(line[i])) {
        i += 1
      }
      const word = line.slice(wordStart, i)
      codeChunk += word
      allowRegex = JS_REGEX_PRECEDING_KEYWORDS.has(word)
      continue
    }

    codeChunk += ch

    if (ch === '{') {
      state.braceDepth += 1
      sawBrace = true
      allowRegex = true
    } else if (ch === '}') {
      const topTemplateDepth =
        state.templateBraceDepths.length > 0
          ? state.templateBraceDepths[state.templateBraceDepths.length - 1]
          : undefined
      if (topTemplateDepth !== undefined && state.braceDepth === topTemplateDepth + 1) {
        state.templateBraceDepths.pop()
        state.braceDepth -= 1
        state.inTemplate = true
      } else if (state.braceDepth > 0) {
        state.braceDepth -= 1
      }
      allowRegex = true
    } else if (ch === '(') {
      state.parenDepth += 1
      allowRegex = true
    } else if (ch === ')') {
      if (state.parenDepth > 0) state.parenDepth -= 1
      allowRegex = false
    } else if (ch === '[') {
      state.bracketDepth += 1
      allowRegex = true
    } else if (ch === ']') {
      if (state.bracketDepth > 0) state.bracketDepth -= 1
      allowRegex = false
    } else if (ch === ';') {
      if (state.braceDepth === 0 && state.parenDepth === 0 && state.bracketDepth === 0) {
        sawTopLevelSemicolon = true
      }
      allowRegex = true
    } else if (JS_REGEX_PRECEDING_PUNCT.has(ch)) {
      allowRegex = true
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      allowRegex = false
    }

    i += 1
  }

  return {
    sawBrace,
    sawTopLevelSemicolon,
    codeTail: codeChunk.trim()
  }
}

export function extractBraceLanguageOutline(
  lines: readonly string[],
  lang: BraceLanguage,
  matchDeclaration: (line: string) => MatchedDeclaration | null,
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const state = createBraceLexerState()
  let activeDecl: { entry: SymbolOutlineEntry; sawBrace: boolean } | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]

    if (
      activeDecl === null &&
      isAtTopLevelLexicalState(state) &&
      line.length > 0 &&
      line[0] !== ' ' &&
      line[0] !== '\t'
    ) {
      if (maxSymbols !== undefined && entries.length >= maxSymbols) {
        break
      }
      const matched = matchDeclaration(line)

      if (matched !== null) {
        const entry: SymbolOutlineEntry = {
          kind: matched.kind,
          name: matched.name,
          signature: buildBraceSignature(lines, i, matched.kind),
          startLine: i + 1,
          exported: matched.exported
        }
        activeDecl = { entry, sawBrace: false }
        if (includeUnexported || entry.exported) {
          entries.push(entry)
        }
      }
    }

    const summary = advanceBraceLexerLine(line, lang, state)

    if (activeDecl !== null) {
      if (summary.sawBrace) {
        activeDecl.sawBrace = true
      }
      if (isAtTopLevelLexicalState(state)) {
        if (summary.sawTopLevelSemicolon && !activeDecl.sawBrace) {
          activeDecl.entry.endLine = i + 1
          activeDecl = null
        } else {
          const nextTrimmed = nextNonEmptyLineTrimmed(lines, i)
          if (
            !shouldContinueDeclarationHeader(
              summary.codeTail,
              nextTrimmed,
              activeDecl.entry.kind,
              activeDecl.sawBrace
            )
          ) {
            activeDecl.entry.endLine = i + 1
            activeDecl = null
          }
        }
      }
    }
  }

  return entries
}
