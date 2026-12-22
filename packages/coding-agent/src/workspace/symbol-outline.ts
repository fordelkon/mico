/**
 * Shared zero-dependency source symbol outline and source-block extractor.
 *
 * Architectural rationale:
 * - Single source of truth shared by workspace snapshot summaries
 *   (`local-context-snapshot.ts`), Read tool auto-outline JumpTables
 *   (`read-tool.ts`), and Wave 2 symbol-level memory staleness verification.
 * - Inspired by `graft` and `agy-fast` large-file JumpTable navigation: large
 *   source files should expose exact 1-based line ranges (`startLine`–`endLine`)
 *   so agents jump directly to target symbols with bounded `Read(offset, limit)`
 *   windows instead of flooding context with whole files.
 * - Paired with `LaMR` dependency-header preservation in `read-tool.ts`, where
 *   leading imports/declarations stay verbatim while this extractor indexes
 *   top-level definitions below them.
 *
 * Invariants:
 * - Zero external dependencies and deterministic O(N) single-pass scanning.
 * - `extractExportOutline` preserves the exact compact 8-symbol format expected
 *   by workspace snapshots so existing snapshot budgets and tests stay intact.
 * - Layering: lives in `workspace/` with no imports from `harness`, `runtime`,
 *   `models`, `presentation`, or the package root barrel.
 */

const MAX_EXPORT_OUTLINE_SYMBOLS = 8
const MAX_SIGNATURE_CHARS = 120
const MAX_HEADER_SCAN_LINES = 6

export const OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.rs'
])

export function isOutlineSourceExtension(ext: string): boolean {
  return OUTLINE_EXTENSIONS.has(ext.toLowerCase())
}

export interface SymbolOutlineEntry {
  kind: string
  name: string
  signature: string
  startLine: number
  endLine?: number
  exported: boolean
}

export interface ExtractSymbolOutlineOptions {
  maxSymbols?: number
  includeUnexported?: boolean
}

export interface SymbolSourceBlock {
  startLine: number
  endLine: number
  text: string
}

type BraceLanguage = 'js' | 'go' | 'rs'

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

function isIdentifierStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || (ch >= '0' && ch <= '9')
}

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

function truncateSignature(raw: string): string {
  const collapsed = raw
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/,\s*\)/g, ')')
    .replace(/,\s*$/, '')
    .trim()
  if (collapsed.length <= MAX_SIGNATURE_CHARS) return collapsed
  return `${collapsed.slice(0, MAX_SIGNATURE_CHARS - 1).trimEnd()}…`
}

function stripTrailingBlockOpen(text: string): string {
  return text
    .replace(/\s*\{\s*$/, '')
    .replace(/\s*;\s*$/, '')
    .trim()
}

/**
 * Builds a concise single-line declaration signature for brace-delimited
 * languages by collapsing multi-line parameter lists up to the opening `{`.
 */
function buildBraceSignature(lines: readonly string[], startIndex: number, kind: string): string {
  if (kind === 'const' || kind === 'let' || kind === 'var' || kind === 'type') {
    const first = lines[startIndex].replace(/\/\/.*$/, '').trim()
    return truncateSignature(stripTrailingBlockOpen(first))
  }

  const parts: string[] = []
  let parenDepth = 0
  let angleDepth = 0
  const maxIndex = Math.min(lines.length, startIndex + MAX_HEADER_SCAN_LINES)

  for (let i = startIndex; i < maxIndex; i += 1) {
    const rawLine = lines[i].replace(/\/\/.*$/, '').trim()
    if (!rawLine) {
      if (parts.length > 0 && parenDepth === 0) break
      continue
    }
    let stopAt = -1
    for (let j = 0; j < rawLine.length; j += 1) {
      const ch = rawLine[j]
      if (ch === '(') parenDepth += 1
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1
      else if (ch === '<') angleDepth += 1
      else if (ch === '>' && angleDepth > 0) angleDepth -= 1
      else if ((ch === '{' || ch === ';') && parenDepth === 0) {
        // Keep inline object return types like `): { ok: boolean } {` when another `{` follows.
        if (ch === '{' && rawLine.indexOf('{', j + 1) !== -1) {
          continue
        }
        stopAt = j
        break
      }
    }
    if (stopAt >= 0) {
      const prefix = rawLine.slice(0, stopAt).trim()
      if (prefix) parts.push(prefix)
      break
    }
    parts.push(rawLine)
    if (
      parenDepth === 0 &&
      angleDepth === 0 &&
      !rawLine.endsWith(',') &&
      !rawLine.endsWith('where') &&
      i + 1 < maxIndex &&
      !lines[i + 1].trimStart().startsWith('{') &&
      !lines[i + 1].trimStart().startsWith('where')
    ) {
      break
    }
  }

  return truncateSignature(parts.join(' '))
}

function buildPythonSignature(lines: readonly string[], startIndex: number): string {
  const parts: string[] = []
  let parenDepth = 0
  let bracketDepth = 0
  const maxIndex = Math.min(lines.length, startIndex + MAX_HEADER_SCAN_LINES)

  for (let i = startIndex; i < maxIndex; i += 1) {
    const rawLine = lines[i].replace(/#.*$/, '').trim()
    if (!rawLine) break
    let stopAt = -1
    for (let j = 0; j < rawLine.length; j += 1) {
      const ch = rawLine[j]
      if (ch === '(') parenDepth += 1
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1
      else if (ch === '[') bracketDepth += 1
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1
      else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
        stopAt = j
        break
      }
    }
    if (stopAt >= 0) {
      parts.push(rawLine.slice(0, stopAt).trim())
      break
    }
    parts.push(rawLine)
  }

  return truncateSignature(parts.join(' '))
}

/** Collects local identifiers exported via bottom-of-file `export { a, b as c }` clauses. */
function collectLocalGroupedExports(content: string): Set<string> {
  const exported = new Set<string>()
  for (const match of content.matchAll(
    /^[ \t]*export\s+(?:type\s+)?\{([\s\S]*?)\}(\s*from\s*['"])?/gm
  )) {
    if (match[2]) continue
    const cleaned = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      const spec = rawEntry
        .trim()
        .replace(/^type\s+/, '')
        .trim()
      if (!spec) continue
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*$/.exec(spec)
      if (asMatch) {
        exported.add(asMatch[1])
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
        exported.add(spec)
      }
    }
  }
  return exported
}

interface MatchedDeclaration {
  kind: string
  name: string
  exported: boolean
}

function matchJsTsDeclaration(
  line: string,
  localExportedNames: ReadonlySet<string>
): MatchedDeclaration | null {
  const fnMatch =
    /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (fnMatch) {
    return {
      kind: 'function',
      name: fnMatch[2],
      exported: Boolean(fnMatch[1]) || localExportedNames.has(fnMatch[2])
    }
  }

  const classMatch =
    /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (classMatch) {
    return {
      kind: 'class',
      name: classMatch[2],
      exported: Boolean(classMatch[1]) || localExportedNames.has(classMatch[2])
    }
  }

  const interfaceMatch =
    /^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (interfaceMatch) {
    return {
      kind: 'interface',
      name: interfaceMatch[2],
      exported: Boolean(interfaceMatch[1]) || localExportedNames.has(interfaceMatch[2])
    }
  }

  const enumMatch =
    /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (enumMatch) {
    return {
      kind: 'enum',
      name: enumMatch[2],
      exported: Boolean(enumMatch[1]) || localExportedNames.has(enumMatch[2])
    }
  }

  const typeMatch = /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[=<])/.exec(
    line
  )
  if (typeMatch) {
    return {
      kind: 'type',
      name: typeMatch[2],
      exported: Boolean(typeMatch[1]) || localExportedNames.has(typeMatch[2])
    }
  }

  const namespaceMatch =
    /^(export\s+)?(?:declare\s+)?namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (namespaceMatch) {
    return {
      kind: 'namespace',
      name: namespaceMatch[2],
      exported: Boolean(namespaceMatch[1]) || localExportedNames.has(namespaceMatch[2])
    }
  }

  // Only include exported const/let/var declarations (directly or via bottom `export { ... }`)
  // so internal module constants do not crowd out structural JumpTable symbols.
  const varMatch =
    /^(export\s+)?(?:declare\s+)?(const|let|var)\s+(?!enum\b)([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (varMatch && (Boolean(varMatch[1]) || localExportedNames.has(varMatch[3]))) {
    return {
      kind: varMatch[2],
      name: varMatch[3],
      exported: true
    }
  }

  return null
}

function matchGoDeclaration(line: string): MatchedDeclaration | null {
  const funcMatch = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line)
  if (funcMatch) {
    const name = funcMatch[1]
    return { kind: 'func', name, exported: /^[A-Z]/.test(name) }
  }

  const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line)
  if (typeMatch) {
    const name = typeMatch[1]
    return { kind: 'type', name, exported: /^[A-Z]/.test(name) }
  }

  return null
}

function matchRustDeclaration(line: string): MatchedDeclaration | null {
  const itemMatch =
    /^(pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
      line
    )
  if (itemMatch) {
    return {
      kind: itemMatch[2],
      name: itemMatch[3],
      exported: Boolean(itemMatch[1])
    }
  }

  const implMatch =
    /^(?:unsafe\s+)?impl(?:\s*<[^>\n]*>)?\s+(?:([A-Za-z_][A-Za-z0-9_:]*)(?:<[^>\n]*>)?\s+for\s+)?([A-Za-z_][A-Za-z0-9_:]*)/.exec(
      line
    )
  if (implMatch) {
    const name = implMatch[1] ? `${implMatch[1]} for ${implMatch[2]}` : implMatch[2]
    return { kind: 'impl', name, exported: true }
  }

  return null
}

function nextNonEmptyLineTrimmed(lines: readonly string[], afterIndex: number): string {
  for (let i = afterIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

function shouldContinueDeclarationHeader(
  tail: string,
  nextTrimmed: string,
  kind: string,
  sawBrace: boolean
): boolean {
  if (kind === 'type' && (nextTrimmed.startsWith('|') || nextTrimmed.startsWith('&'))) {
    return true
  }
  if (sawBrace) return false
  if (
    tail.endsWith('=') ||
    tail.endsWith('=>') ||
    tail.endsWith(',') ||
    tail.endsWith('|') ||
    tail.endsWith('&') ||
    tail.endsWith(':') ||
    /\bwhere$/.test(tail)
  ) {
    return true
  }
  if (
    nextTrimmed.startsWith('{') ||
    nextTrimmed.startsWith('where') ||
    nextTrimmed.startsWith('|') ||
    nextTrimmed.startsWith('&')
  ) {
    return true
  }
  return false
}

function extractBraceLanguageOutline(
  content: string,
  lines: readonly string[],
  lang: BraceLanguage,
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const localExportedNames = lang === 'js' ? collectLocalGroupedExports(content) : new Set<string>()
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
      const matched =
        lang === 'js'
          ? matchJsTsDeclaration(line, localExportedNames)
          : lang === 'go'
            ? matchGoDeclaration(line)
            : matchRustDeclaration(line)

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

interface PythonLexerState {
  tripleQuote: '"""' | "'''" | null
  parenDepth: number
  bracketDepth: number
  braceDepth: number
}

function advancePythonLexerLine(line: string, state: PythonLexerState): void {
  let i = 0
  const len = line.length

  while (i < len) {
    if (state.tripleQuote !== null) {
      if (line[i] === '\\') {
        i += 2
        continue
      }
      if (line.startsWith(state.tripleQuote, i)) {
        state.tripleQuote = null
        i += 3
        continue
      }
      i += 1
      continue
    }

    const ch = line[i]
    if (ch === '#') break

    if (line.startsWith('"""', i)) {
      state.tripleQuote = '"""'
      i += 3
      continue
    }
    if (line.startsWith("'''", i)) {
      state.tripleQuote = "'''"
      i += 3
      continue
    }

    if (ch === '"' || ch === "'") {
      const quote = ch
      i += 1
      while (i < len) {
        if (line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    if (ch === '(') state.parenDepth += 1
    else if (ch === ')' && state.parenDepth > 0) state.parenDepth -= 1
    else if (ch === '[') state.bracketDepth += 1
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth -= 1
    else if (ch === '{') state.braceDepth += 1
    else if (ch === '}' && state.braceDepth > 0) state.braceDepth -= 1

    i += 1
  }
}

function extractPythonOutline(
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const state: PythonLexerState = {
    tripleQuote: null,
    parenDepth: 0,
    bracketDepth: 0,
    braceDepth: 0
  }

  let activeEntry: SymbolOutlineEntry | null = null
  let lastContentLine = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    const isAtTopLevel =
      state.tripleQuote === null &&
      state.parenDepth === 0 &&
      state.bracketDepth === 0 &&
      state.braceDepth === 0
    const indent = line.length - line.trimStart().length

    if (isAtTopLevel && trimmed.length > 0 && !trimmed.startsWith('#') && indent === 0) {
      if (activeEntry !== null) {
        activeEntry.endLine = lastContentLine
        activeEntry = null
      }
      if (maxSymbols !== undefined && entries.length >= maxSymbols) {
        break
      }
      const match = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line)
      if (match) {
        const name = match[2]
        const exported = !name.startsWith('_')
        const entry: SymbolOutlineEntry = {
          kind: match[1],
          name,
          signature: buildPythonSignature(lines, i),
          startLine: i + 1,
          exported
        }
        activeEntry = entry
        lastContentLine = i + 1
        if (includeUnexported || exported) {
          entries.push(entry)
        }
      }
    } else if (activeEntry !== null && trimmed.length > 0) {
      lastContentLine = i + 1
    }

    advancePythonLexerLine(line, state)
  }

  if (activeEntry !== null) {
    activeEntry.endLine = lastContentLine
  }

  return entries
}

/**
 * Extracts top-level symbols with exact 1-based `startLine` and brace/indent-estimated
 * `endLine` for supported source files (JS/TS, Python, Go, Rust).
 */
export function extractSymbolOutline(
  content: string,
  ext: string,
  options: ExtractSymbolOutlineOptions = {}
): SymbolOutlineEntry[] {
  if (!content) return []
  const normalizedExt = ext.toLowerCase()
  if (!OUTLINE_EXTENSIONS.has(normalizedExt)) return []

  const includeUnexported = options.includeUnexported ?? true
  const maxSymbols = options.maxSymbols
  if (maxSymbols !== undefined && maxSymbols <= 0) return []

  const lines = content.split(/\r?\n/)

  if (normalizedExt === '.py') {
    return extractPythonOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.go') {
    return extractBraceLanguageOutline(content, lines, 'go', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.rs') {
    return extractBraceLanguageOutline(content, lines, 'rs', maxSymbols, includeUnexported)
  }
  return extractBraceLanguageOutline(content, lines, 'js', maxSymbols, includeUnexported)
}

/**
 * Extracts compact export labels (up to 8 symbols) for workspace snapshot tree
 * entries. Preserves exact signature formatting (`fn name(params)`, `class Name`,
 * grouped `export { ... }`, `export *`, and CommonJS `module.exports`).
 */
export function extractExportOutline(content: string, ext: string): string[] {
  const normalizedExt = ext.toLowerCase()
  if (!OUTLINE_EXTENSIONS.has(normalizedExt)) return []

  const symbols: string[] = []
  const seenLabels = new Set<string>()
  const seenNames = new Set<string>()
  const add = (label: string, symbolName = label): void => {
    if (
      symbols.length >= MAX_EXPORT_OUTLINE_SYMBOLS ||
      seenLabels.has(label) ||
      seenNames.has(symbolName)
    ) {
      return
    }
    seenLabels.add(label)
    seenNames.add(symbolName)
    symbols.push(label)
  }

  if (normalizedExt === '.py') {
    for (const match of content.matchAll(
      /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    )) {
      if (!match[1].startsWith('_')) add(match[1])
    }
    return symbols
  }

  if (normalizedExt === '.go') {
    for (const match of content.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm)) {
      add(match[1])
    }
    return symbols
  }

  if (normalizedExt === '.rs') {
    for (const match of content.matchAll(
      /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    )) {
      add(match[1])
    }
    return symbols
  }

  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>\n]{0,40}>)?\s*\((?:([^)\n]{0,40})\))?/gm
  )) {
    const params = match[2] !== undefined ? match[2].trim() : '…'
    add(`fn ${match[1]}(${params})`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(const|let|var)\s+(?!enum\b)([A-Za-z_$][A-Za-z0-9_$]*)\b/gm
  )) {
    add(`${match[1]} ${match[2]}`, match[2])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`enum ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`interface ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[=<])/gm
  )) {
    add(`type ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+declare\s+namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`namespace ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(/^[ \t]*export\s+(type\s+)?\{([\s\S]*?)\}/gm)) {
    const isBlockType = Boolean(match[1])
    const cleaned = match[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      let spec = rawEntry.trim()
      if (!spec) continue
      const isTypeSpec = isBlockType || /^type\s+/.test(spec)
      spec = spec.replace(/^type\s+/, '').trim()
      if (!spec) continue
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(spec)
      let name: string | null = null
      if (asMatch) {
        const orig = asMatch[1]
        const alias = asMatch[2]
        name = alias === 'default' ? orig : alias
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
        name = spec
      }
      if (!name) continue
      add(isTypeSpec ? `type ${name}` : name, name)
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*export\s+\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s+['"]([^'"\n]+)['"]/gm
  )) {
    if (match[1]) {
      add(`* as ${match[1]}`, match[1])
    } else {
      add(`* from '${match[2]}'`)
    }
  }
  for (const match of content.matchAll(/^[ \t]*module\.exports\s*=\s*\{([\s\S]*?)\}/gm)) {
    const cleaned = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      const trimmed = rawEntry.trim()
      if (!trimmed) continue
      const keyMatch = /^(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*[:(]|$)/.exec(trimmed)
      if (keyMatch) add(keyMatch[1])
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`fn ${match[1]}()`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:;|$)/gm
  )) {
    add(match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm
  )) {
    add(match[1])
  }
  return symbols
}

/**
 * Extracts the exact 1-based inclusive source block for a named top-level symbol.
 * Used for targeted symbol inspection and symbol-level memory staleness verification.
 */
export function extractSymbolSourceBlock(
  content: string,
  ext: string,
  symbolName: string
): SymbolSourceBlock | null {
  if (!content || !symbolName) return null
  if (!isOutlineSourceExtension(ext)) return null

  const entries = extractSymbolOutline(content, ext, { includeUnexported: true })
  if (entries.length === 0) return null

  let targetIndex = entries.findIndex((entry) => entry.name === symbolName && entry.kind !== 'impl')
  if (targetIndex === -1) {
    targetIndex = entries.findIndex((entry) => entry.name === symbolName)
  }
  if (targetIndex === -1) return null

  const lines = content.split(/\r?\n/)
  const target = entries[targetIndex]
  const nextEntry = entries[targetIndex + 1]
  const endLine =
    target.endLine ??
    (nextEntry !== undefined ? Math.max(target.startLine, nextEntry.startLine - 1) : lines.length)

  return {
    startLine: target.startLine,
    endLine,
    text: lines.slice(target.startLine - 1, endLine).join('\n')
  }
}
