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

const EXTENDED_CODE_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.java',
  '.swift',
  '.sh'
])

const DOCUMENT_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.mdx',
  '.json',
  '.yaml',
  '.yml',
  '.sql',
  '.css',
  '.scss',
  '.html',
  '.vue',
  '.svelte'
])

const CODE_SYMBOL_EXTENSIONS: ReadonlySet<string> = new Set([
  ...OUTLINE_EXTENSIONS,
  ...EXTENDED_CODE_OUTLINE_EXTENSIONS
])

export const ALL_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...CODE_SYMBOL_EXTENSIONS,
  ...DOCUMENT_OUTLINE_EXTENSIONS
])

export function isOutlineSourceExtension(ext: string): boolean {
  return OUTLINE_EXTENSIONS.has(ext.toLowerCase())
}

/** Returns true for all 15 supported code, config, markup, and document outline formats. */
export function isOutlineExtension(ext: string): boolean {
  return ALL_OUTLINE_EXTENSIONS.has(ext.toLowerCase())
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

function extractMarkdownOutline(
  lines: readonly string[],
  maxSymbols: number | undefined
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const openHeadings: Array<{ level: number; entry: SymbolOutlineEntry }> = []
  let fenceChar: '`' | '~' | null = null
  let fenceLength = 0
  let inFrontmatter = false
  let lastNonEmptyLine = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (i === 0 && trimmed === '---') {
      inFrontmatter = true
      continue
    }
    if (inFrontmatter) {
      if (trimmed === '---' || trimmed === '...') {
        inFrontmatter = false
      }
      continue
    }

    if (fenceChar !== null) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLength) {
        fenceChar = null
        fenceLength = 0
      }
      if (trimmed.length > 0) lastNonEmptyLine = i + 1
      continue
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (openMatch) {
      fenceChar = openMatch[1][0] === '~' ? '~' : '`'
      fenceLength = openMatch[1].length
      lastNonEmptyLine = i + 1
      continue
    }

    const headingMatch = /^(#{1,4})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line)
    if (headingMatch) {
      const level = headingMatch[1].length
      const name = headingMatch[2].trim()
      while (openHeadings.length > 0 && openHeadings[openHeadings.length - 1].level >= level) {
        const closed = openHeadings.pop()
        if (closed) {
          closed.entry.endLine = Math.max(closed.entry.startLine, lastNonEmptyLine)
        }
      }
      if (maxSymbols === undefined || entries.length < maxSymbols) {
        const entry: SymbolOutlineEntry = {
          kind: `h${level}`,
          name,
          signature: truncateSignature(`${headingMatch[1]} ${name}`),
          startLine: i + 1,
          exported: true
        }
        entries.push(entry)
        openHeadings.push({ level, entry })
      }
      lastNonEmptyLine = i + 1
      continue
    }

    if (trimmed.length > 0) {
      lastNonEmptyLine = i + 1
    }
  }

  for (const open of openHeadings) {
    open.entry.endLine = Math.max(open.entry.startLine, lastNonEmptyLine)
  }
  return entries
}

function advanceJsonLineDepth(
  line: string,
  state: { inString: boolean; escaped: boolean; braceDepth: number; bracketDepth: number }
): void {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false
      } else if (ch === '\\') {
        state.escaped = true
      } else if (ch === '"') {
        state.inString = false
      }
      continue
    }
    if (ch === '"') {
      state.inString = true
    } else if (ch === '{') {
      state.braceDepth += 1
    } else if (ch === '}' && state.braceDepth > 0) {
      state.braceDepth -= 1
    } else if (ch === '[') {
      state.bracketDepth += 1
    } else if (ch === ']' && state.bracketDepth > 0) {
      state.bracketDepth -= 1
    }
  }
}

function extractJsonOutline(
  lines: readonly string[],
  maxSymbols: number | undefined
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const state = { inString: false, escaped: false, braceDepth: 0, bracketDepth: 0 }
  let activeEntry: SymbolOutlineEntry | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (
      activeEntry === null &&
      !state.inString &&
      state.braceDepth === 1 &&
      state.bracketDepth === 0
    ) {
      const keyMatch = /^"((?:\\.|[^"\\])+)"\s*:\s*(.*)$/.exec(trimmed)
      if (keyMatch) {
        if (maxSymbols !== undefined && entries.length >= maxSymbols) break
        const rawKey = keyMatch[1].replace(/\\(["\\])/g, '$1')
        const valuePart = keyMatch[2].replace(/,\s*$/, '').trim()
        const preview = valuePart.startsWith('{')
          ? '{...}'
          : valuePart.startsWith('[')
            ? '[...]'
            : valuePart
        const entry: SymbolOutlineEntry = {
          kind: 'key',
          name: rawKey,
          signature: truncateSignature(`"${rawKey}": ${preview}`),
          startLine: i + 1,
          exported: true
        }
        entries.push(entry)
        activeEntry = entry
      }
    }

    advanceJsonLineDepth(line, state)

    if (
      activeEntry !== null &&
      !state.inString &&
      state.braceDepth <= 1 &&
      state.bracketDepth === 0
    ) {
      activeEntry.endLine = i + 1
      activeEntry = null
    }
  }

  return entries
}

function nextYamlNonEmptyIndent(lines: readonly string[], afterIndex: number): number {
  for (let i = afterIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    return lines[i].length - lines[i].trimStart().length
  }
  return -1
}

function unquoteYamlKey(raw: string): string {
  if (raw.length >= 2) {
    if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\"/g, '"')
    if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'")
  }
  return raw.trim()
}

function extractYamlOutline(
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const openStack: Array<{ indent: number; entry: SymbolOutlineEntry }> = []
  let blockScalarIndent: number | null = null
  let lastContentLine = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue

    const indent = line.length - line.trimStart().length
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) {
        lastContentLine = i + 1
        continue
      }
      blockScalarIndent = null
    }

    while (openStack.length > 0 && openStack[openStack.length - 1].indent >= indent) {
      const closed = openStack.pop()
      if (closed) {
        closed.entry.endLine = Math.max(closed.entry.startLine, lastContentLine)
      }
    }

    if ((indent === 0 || indent === 2) && !trimmed.startsWith('- ') && trimmed !== '-') {
      const keyMatch = /^("(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[^:\s#][^:#]*?)\s*:(?:\s+(.*))?$/.exec(
        trimmed
      )
      if (keyMatch) {
        const rawKey = keyMatch[1]
        const name = unquoteYamlKey(rawKey)
        const valueRaw = (keyMatch[2] ?? '').replace(/\s+#.*$/, '').trim()
        if (/^[|>][+-]?\d*$/.test(valueRaw)) {
          blockScalarIndent = indent
        }
        const isSection =
          valueRaw === '' ||
          valueRaw === '{' ||
          valueRaw === '[' ||
          /^[|>][+-]?\d*$/.test(valueRaw) ||
          nextYamlNonEmptyIndent(lines, i) > indent
        const isTopLevel = indent === 0
        if ((isTopLevel || isSection) && (includeUnexported || isTopLevel)) {
          if (maxSymbols === undefined || entries.length < maxSymbols) {
            const prefix = isTopLevel ? '' : '  '
            const sigValue = valueRaw && !/^[|>][+-]?\d*$/.test(valueRaw) ? ` ${valueRaw}` : ''
            const entry: SymbolOutlineEntry = {
              kind: isTopLevel ? 'key' : 'section',
              name,
              signature: truncateSignature(`${prefix}${name}:${sigValue}`),
              startLine: i + 1,
              exported: isTopLevel
            }
            entries.push(entry)
            openStack.push({ indent, entry })
          }
        }
      }
    }

    lastContentLine = i + 1
  }

  for (const open of openStack) {
    open.entry.endLine = Math.max(open.entry.startLine, lastContentLine)
  }
  return entries
}

function extractSqlOutline(
  lines: readonly string[],
  maxSymbols: number | undefined
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  let inBlockComment = false
  let inSingleQuote = false
  let dollarTag: string | null = null
  let activeDecl: { entry: SymbolOutlineEntry; beginDepth: number } | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!inBlockComment && !inSingleQuote && dollarTag === null) {
      const migrationMatch = /^--\s*(?:\+\s*)?(migrat(?:ion|e)\b.*)$/i.exec(trimmed)
      if (migrationMatch) {
        if (maxSymbols !== undefined && entries.length >= maxSymbols) break
        const label = migrationMatch[1].trim()
        entries.push({
          kind: 'migration',
          name: label,
          signature: truncateSignature(trimmed),
          startLine: i + 1,
          endLine: i + 1,
          exported: true
        })
        continue
      }

      if (activeDecl === null) {
        const createMatch =
          /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|UNIQUE|MATERIALIZED|CONCURRENTLY)\s+)*(TABLE|VIEW|INDEX|TRIGGER|FUNCTION|PROCEDURE|TYPE|SCHEMA)\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"[\]A-Za-z0-9_.$]+)/i.exec(
            trimmed
          )
        if (createMatch) {
          if (maxSymbols !== undefined && entries.length >= maxSymbols) break
          const kind = createMatch[1].toLowerCase()
          const name = createMatch[2].replace(/[`"[\]]/g, '')
          const sig = trimmed
            .replace(/--.*$/, '')
            .replace(/\s*\(\s*$/, '')
            .replace(/\s*;\s*$/, '')
            .trim()
          const entry: SymbolOutlineEntry = {
            kind,
            name,
            signature: truncateSignature(sig),
            startLine: i + 1,
            exported: true
          }
          entries.push(entry)
          activeDecl = { entry, beginDepth: 0 }
        }
      }
    }

    let j = 0
    while (j < line.length) {
      const ch = line[j]
      const next = j + 1 < line.length ? line[j + 1] : ''

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          j += 2
        } else {
          j += 1
        }
        continue
      }

      if (dollarTag !== null) {
        if (line.startsWith(dollarTag, j)) {
          j += dollarTag.length
          dollarTag = null
        } else {
          j += 1
        }
        continue
      }

      if (inSingleQuote) {
        if (ch === "'" && next === "'") {
          j += 2
        } else if (ch === "'") {
          inSingleQuote = false
          j += 1
        } else {
          j += 1
        }
        continue
      }

      if (ch === '-' && next === '-') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        j += 2
        continue
      }
      if (ch === "'") {
        inSingleQuote = true
        j += 1
        continue
      }
      if (ch === '$') {
        const tagMatch = /^\$[A-Za-z0-9_]*\$/.exec(line.slice(j))
        if (tagMatch) {
          dollarTag = tagMatch[0]
          j += dollarTag.length
          continue
        }
      }

      if (activeDecl !== null) {
        if (isIdentifierStart(ch)) {
          const wordStart = j
          j += 1
          while (j < line.length && isIdentifierPart(line[j])) j += 1
          const word = line.slice(wordStart, j).toUpperCase()
          if (word === 'BEGIN') activeDecl.beginDepth += 1
          else if (word === 'END' && activeDecl.beginDepth > 0) activeDecl.beginDepth -= 1
          continue
        }
        if (ch === ';' && activeDecl.beginDepth === 0) {
          activeDecl.entry.endLine = i + 1
          activeDecl = null
        }
      }

      j += 1
    }
  }

  if (activeDecl !== null) {
    activeDecl.entry.endLine = lines.length
  }
  return entries
}

interface CssPreludeClassification {
  kind: string
  name: string
}

function classifyCssPrelude(prelude: string): CssPreludeClassification {
  const collapsed = prelude.replace(/\s+/g, ' ').trim()
  if (/^:root(?:\b|[\s,:{])/i.test(collapsed) || collapsed === ':root') {
    return { kind: 'root', name: ':root' }
  }
  const atMatch = /^@([A-Za-z-]+)\s*(.*)$/.exec(collapsed)
  if (atMatch) {
    const keyword = atMatch[1].toLowerCase()
    const rest = atMatch[2].trim()
    const name = rest ? `@${keyword} ${rest}` : `@${keyword}`
    return { kind: keyword, name: truncateSignature(name) }
  }
  const firstSelector = collapsed.split(',')[0]?.trim() || collapsed
  return { kind: 'selector', name: truncateSignature(firstSelector) }
}

function extractCssOutline(
  lines: readonly string[],
  isScss: boolean,
  maxSymbols: number | undefined
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  let inBlockComment = false
  let braceDepth = 0
  let preludeStartLine = 0
  let preludeParts: string[] = []
  let activeRule: SymbolOutlineEntry | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    let j = 0
    let segment = ''

    const flushSegment = (): void => {
      const cleaned = segment.trim()
      if (cleaned) {
        if (preludeParts.length === 0) preludeStartLine = i + 1
        preludeParts.push(cleaned)
      }
      segment = ''
    }

    while (j < line.length) {
      const ch = line[j]
      const next = j + 1 < line.length ? line[j + 1] : ''

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          j += 2
        } else {
          j += 1
        }
        continue
      }

      if (isScss && ch === '/' && next === '/') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        j += 2
        continue
      }
      if (ch === '"' || ch === "'") {
        const quote = ch
        const start = j
        j += 1
        while (j < line.length) {
          if (line[j] === '\\') {
            j += 2
            continue
          }
          if (line[j] === quote) {
            j += 1
            break
          }
          j += 1
        }
        if (braceDepth === 0) segment += line.slice(start, j)
        continue
      }

      if (ch === '{') {
        if (braceDepth === 0) {
          flushSegment()
          const prelude = preludeParts.join(' ').trim()
          preludeParts = []
          if (prelude && (maxSymbols === undefined || entries.length < maxSymbols)) {
            const { kind, name } = classifyCssPrelude(prelude)
            const entry: SymbolOutlineEntry = {
              kind,
              name,
              signature: truncateSignature(prelude),
              startLine: preludeStartLine || i + 1,
              exported: true
            }
            entries.push(entry)
            activeRule = entry
          }
        }
        braceDepth += 1
        j += 1
        continue
      }

      if (ch === '}') {
        if (braceDepth > 0) braceDepth -= 1
        if (braceDepth === 0 && activeRule !== null) {
          activeRule.endLine = i + 1
          activeRule = null
        }
        j += 1
        continue
      }

      if (ch === ';' && braceDepth === 0) {
        segment = ''
        preludeParts = []
        preludeStartLine = 0
        j += 1
        continue
      }

      if (braceDepth === 0) {
        segment += ch
      }
      j += 1
    }

    if (braceDepth === 0) {
      flushSegment()
    }
  }

  return entries
}

const HTML_LANDMARK_TAGS = new Set([
  'header',
  'nav',
  'main',
  'section',
  'article',
  'aside',
  'footer',
  'form',
  'dialog'
])

const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

function extractMarkupOutline(
  lines: readonly string[],
  maxSymbols: number | undefined
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const openStack: Array<{ tag: string; entry: SymbolOutlineEntry }> = []
  let inComment = false
  let rawBlock: { tag: 'script' | 'style'; entry: SymbolOutlineEntry } | null = null

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]

    if (rawBlock !== null) {
      const closeRe = rawBlock.tag === 'script' ? /<\/script\s*>/i : /<\/style\s*>/i
      if (closeRe.test(line)) {
        rawBlock.entry.endLine = i + 1
        rawBlock = null
      }
      continue
    }

    if (inComment) {
      const endIdx = line.indexOf('-->')
      if (endIdx === -1) continue
      inComment = false
      line = line.slice(endIdx + 3)
    }

    // Strip same-line HTML comments; open multiline comment if unclosed.
    let cleaned = ''
    let cursor = 0
    while (cursor < line.length) {
      const startComment = line.indexOf('<!--', cursor)
      if (startComment === -1) {
        cleaned += line.slice(cursor)
        break
      }
      cleaned += line.slice(cursor, startComment)
      const endComment = line.indexOf('-->', startComment + 4)
      if (endComment === -1) {
        inComment = true
        break
      }
      cursor = endComment + 3
    }

    for (const token of cleaned.matchAll(/<(\/)?([A-Za-z][A-Za-z0-9:_-]*)([^>]*)>/g)) {
      const isClosing = Boolean(token[1])
      const rawTag = token[2]
      const lowerTag = rawTag.toLowerCase()
      const attrs = token[3] ?? ''
      const selfClosing = attrs.trimEnd().endsWith('/') || HTML_VOID_TAGS.has(lowerTag)

      if (isClosing) {
        for (let s = openStack.length - 1; s >= 0; s -= 1) {
          if (openStack[s].tag === lowerTag) {
            openStack[s].entry.endLine = i + 1
            openStack.splice(s, 1)
            break
          }
        }
        continue
      }

      const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs)
      const idAttr = idMatch?.[1] ?? idMatch?.[2]
      const isSfcBlock = lowerTag === 'script' || lowerTag === 'style' || lowerTag === 'template'
      const isLandmark = HTML_LANDMARK_TAGS.has(lowerTag)
      const isComponent =
        /^[A-Z][A-Za-z0-9]*$/.test(rawTag) || /^[a-z][a-z0-9]*-[a-z0-9-]+$/.test(rawTag)

      let kind: string | null = null
      let name = rawTag
      if (isSfcBlock) {
        kind = lowerTag
        name = idAttr ? `${lowerTag}#${idAttr}` : lowerTag
      } else if (isLandmark) {
        kind = 'landmark'
        name = idAttr ? `${lowerTag}#${idAttr}` : lowerTag
      } else if (isComponent) {
        kind = 'component'
        name = idAttr ? `${rawTag}#${idAttr}` : rawTag
      } else if (idAttr) {
        kind = 'element'
        name = `${lowerTag}#${idAttr}`
      }

      if (kind !== null && (maxSymbols === undefined || entries.length < maxSymbols)) {
        const sigAttrs = attrs.replace(/\s+/g, ' ').trim()
        const sig = sigAttrs ? `<${rawTag} ${sigAttrs}>` : `<${rawTag}>`
        const entry: SymbolOutlineEntry = {
          kind,
          name,
          signature: truncateSignature(sig),
          startLine: i + 1,
          exported: true
        }
        entries.push(entry)
        if (selfClosing) {
          entry.endLine = i + 1
        } else if (lowerTag === 'script' || lowerTag === 'style') {
          const sameLineClose = lowerTag === 'script' ? /<\/script\s*>/i : /<\/style\s*>/i
          if (sameLineClose.test(cleaned.slice((token.index ?? 0) + token[0].length))) {
            entry.endLine = i + 1
          } else {
            rawBlock = { tag: lowerTag, entry }
            break
          }
        } else {
          openStack.push({ tag: lowerTag, entry })
        }
      } else if ((lowerTag === 'script' || lowerTag === 'style') && !selfClosing) {
        const dummy: SymbolOutlineEntry = {
          kind: lowerTag,
          name: lowerTag,
          signature: `<${lowerTag}>`,
          startLine: i + 1,
          exported: true
        }
        rawBlock = { tag: lowerTag, entry: dummy }
        break
      }
    }
  }

  return entries
}

const CONTROL_FLOW_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'catch',
  'return',
  'throw',
  'new',
  'delete',
  'sizeof',
  'alignof',
  'decltype',
  'typeof',
  'synchronized',
  'assert',
  'super',
  'this',
  'try',
  'finally',
  'using',
  'typedef',
  'namespace',
  'struct',
  'class',
  'enum',
  'union',
  'interface',
  'record',
  'protocol',
  'extension',
  'actor',
  'guard',
  'defer',
  'repeat',
  'where',
  'in'
])

type ExtendedBraceLang = 'c' | 'java' | 'swift'

interface ExtendedBraceLineSummary {
  sawBrace: boolean
  sawSemicolon: boolean
}

function advanceExtendedBraceLine(
  line: string,
  lang: ExtendedBraceLang,
  state: { blockCommentDepth: number; inTextBlock: boolean; braceDepth: number; parenDepth: number }
): ExtendedBraceLineSummary {
  let sawBrace = false
  let sawSemicolon = false
  let i = 0
  const len = line.length

  while (i < len) {
    const ch = line[i]
    const next = i + 1 < len ? line[i + 1] : ''

    if (state.blockCommentDepth > 0) {
      if (lang === 'swift' && ch === '/' && next === '*') {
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

    if (state.inTextBlock) {
      if (ch === '\\') {
        i += 2
      } else if (line.startsWith('"""', i)) {
        state.inTextBlock = false
        i += 3
      } else {
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '/') break
    if (ch === '/' && next === '*') {
      state.blockCommentDepth = 1
      i += 2
      continue
    }
    if ((lang === 'java' || lang === 'swift') && line.startsWith('"""', i)) {
      state.inTextBlock = true
      i += 3
      continue
    }
    if (ch === '"' || (lang !== 'swift' && ch === "'")) {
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

    if (ch === '{') {
      state.braceDepth += 1
      sawBrace = true
    } else if (ch === '}' && state.braceDepth > 0) {
      state.braceDepth -= 1
    } else if (ch === '(') {
      state.parenDepth += 1
    } else if (ch === ')' && state.parenDepth > 0) {
      state.parenDepth -= 1
    } else if (ch === ';' && state.parenDepth === 0) {
      sawSemicolon = true
    }

    i += 1
  }

  return { sawBrace, sawSemicolon }
}

function matchCLikeDeclaration(trimmed: string): MatchedDeclaration | null {
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/*')) {
    return null
  }
  const typeMatch =
    /^(?:template\s*<[^>]*>\s*)?(?:typedef\s+)?(struct|class|enum(?:\s+class)?|union|namespace)\s+(?:[A-Z0-9_]+\s+)*([A-Za-z_][A-Za-z0-9_:]*)\b/.exec(
      trimmed
    )
  if (typeMatch) {
    const rawKind = typeMatch[1].startsWith('enum') ? 'enum' : typeMatch[1]
    return { kind: rawKind, name: typeMatch[2], exported: true }
  }
  const fnMatch =
    /^(?:(?:static|inline|extern|virtual|constexpr|consteval|explicit|friend|unsigned|signed|const|volatile|struct|enum|typename)\s+)*[A-Za-z_][A-Za-z0-9_:<>,\s*&]*?\s+\**&*([A-Za-z_~][A-Za-z0-9_:~]*)\s*\(/.exec(
      trimmed
    )
  if (fnMatch) {
    const name = fnMatch[1]
    const baseName = name.includes('::') ? name.slice(name.lastIndexOf('::') + 2) : name
    if (!CONTROL_FLOW_KEYWORDS.has(baseName)) {
      return {
        kind: 'function',
        name,
        exported: !/^static\b/.test(trimmed)
      }
    }
  }
  return null
}

function matchJavaDeclaration(trimmed: string, braceDepth: number): MatchedDeclaration | null {
  if (
    !trimmed ||
    trimmed.startsWith('@') ||
    trimmed.startsWith('package ') ||
    trimmed.startsWith('import ') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*')
  ) {
    return null
  }
  const typeMatch =
    /^((?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*)(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
      trimmed
    )
  if (typeMatch) {
    const mods = typeMatch[1] ?? ''
    return {
      kind: typeMatch[2],
      name: typeMatch[3],
      exported: !/\bprivate\b/.test(mods)
    }
  }
  if (braceDepth === 1) {
    const methodMatch =
      /^((?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*)(?:<[^>]+>\s+)?(?:[A-Za-z_][A-Za-z0-9_.<>,?[\]\s]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(
        trimmed
      )
    if (methodMatch) {
      const mods = methodMatch[1] ?? ''
      const name = methodMatch[2]
      if (!CONTROL_FLOW_KEYWORDS.has(name)) {
        return {
          kind: 'method',
          name,
          exported: !/\bprivate\b/.test(mods)
        }
      }
    }
  }
  return null
}

function matchSwiftDeclaration(trimmed: string): MatchedDeclaration | null {
  if (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('import ')
  ) {
    return null
  }
  const declMatch =
    /^(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*((?:(?:open|public|package|internal|fileprivate|private|final|indirect|nonisolated|static|class|override|mutating|nonmutating|async|convenience|required|lazy|weak|unowned)\s+)*)(class|struct|enum|protocol|actor|extension|func|init|typealias)\b(?:\s+([A-Za-z_][A-Za-z0-9_.]*))?/.exec(
      trimmed
    )
  if (!declMatch) return null
  const mods = declMatch[1] ?? ''
  const kind = declMatch[2]
  const name = kind === 'init' ? 'init' : declMatch[3]
  if (!name) return null
  return {
    kind,
    name,
    exported: !/\b(?:private|fileprivate)\b/.test(mods)
  }
}

function extractExtendedBraceOutline(
  lines: readonly string[],
  lang: ExtendedBraceLang,
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const state = { blockCommentDepth: 0, inTextBlock: false, braceDepth: 0, parenDepth: 0 }
  const openDecls: Array<{ entry: SymbolOutlineEntry; baseDepth: number; sawBrace: boolean }> = []
  const maxCaptureDepth = lang === 'java' || lang === 'swift' ? 1 : 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    const depthBefore = state.braceDepth

    if (
      state.blockCommentDepth === 0 &&
      !state.inTextBlock &&
      state.parenDepth === 0 &&
      depthBefore <= maxCaptureDepth &&
      trimmed.length > 0
    ) {
      const matched =
        lang === 'c'
          ? matchCLikeDeclaration(trimmed)
          : lang === 'java'
            ? matchJavaDeclaration(trimmed, depthBefore)
            : matchSwiftDeclaration(trimmed)

      if (matched !== null) {
        // Close any earlier bodyless declaration (e.g. Swift protocol method requirement)
        // at the same or deeper level before starting a sibling declaration.
        for (let d = openDecls.length - 1; d >= 0; d -= 1) {
          const decl = openDecls[d]
          if (!decl.sawBrace && decl.baseDepth >= depthBefore) {
            decl.entry.endLine = decl.entry.startLine
            openDecls.splice(d, 1)
          }
        }
        if (includeUnexported || matched.exported) {
          if (maxSymbols === undefined || entries.length < maxSymbols) {
            const entry: SymbolOutlineEntry = {
              kind: matched.kind,
              name: matched.name,
              signature: buildBraceSignature(lines, i, matched.kind),
              startLine: i + 1,
              exported: matched.exported
            }
            entries.push(entry)
            openDecls.push({ entry, baseDepth: depthBefore, sawBrace: false })
          }
        }
      }
    }

    const { sawBrace, sawSemicolon } = advanceExtendedBraceLine(line, lang, state)

    for (let d = openDecls.length - 1; d >= 0; d -= 1) {
      const decl = openDecls[d]
      if (sawBrace && state.braceDepth > decl.baseDepth) {
        decl.sawBrace = true
      }
      if (decl.sawBrace && state.braceDepth <= decl.baseDepth && state.parenDepth === 0) {
        decl.entry.endLine = i + 1
        openDecls.splice(d, 1)
      } else if (!decl.sawBrace && state.braceDepth < decl.baseDepth) {
        // Enclosing type/protocol closed before this bodyless signature ever opened a block.
        decl.entry.endLine = decl.entry.startLine
        openDecls.splice(d, 1)
      } else if (!decl.sawBrace && sawSemicolon && state.braceDepth === decl.baseDepth) {
        decl.entry.endLine = i + 1
        openDecls.splice(d, 1)
      }
    }
  }

  return entries
}

function advanceShellBraceLine(line: string, state: { braceDepth: number }): boolean {
  let sawBrace = false
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (ch === '#') break
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '{') {
      state.braceDepth += 1
      sawBrace = true
    } else if (ch === '}' && state.braceDepth > 0) {
      state.braceDepth -= 1
    }
  }
  return sawBrace
}

function extractShellOutline(
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const entries: SymbolOutlineEntry[] = []
  const state = { braceDepth: 0 }
  let heredocEnd: string | null = null
  let activeDecl: { entry: SymbolOutlineEntry; sawBrace: boolean } | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (heredocEnd !== null) {
      if (trimmed === heredocEnd) heredocEnd = null
      continue
    }

    if (
      activeDecl === null &&
      state.braceDepth === 0 &&
      trimmed.length > 0 &&
      !trimmed.startsWith('#')
    ) {
      const fnMatch =
        /^(?:function\s+([A-Za-z_][A-Za-z0-9_-]*)(?:\s*\(\s*\))?|([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\))\s*(?:\{|$)/.exec(
          trimmed
        )
      if (fnMatch) {
        const name = fnMatch[1] ?? fnMatch[2]
        const exported = !name.startsWith('_')
        if (includeUnexported || exported) {
          if (maxSymbols !== undefined && entries.length >= maxSymbols) break
          const sig = trimmed.replace(/\s*\{\s*$/, '').trim()
          const entry: SymbolOutlineEntry = {
            kind: 'function',
            name,
            signature: truncateSignature(sig),
            startLine: i + 1,
            exported
          }
          entries.push(entry)
          activeDecl = { entry, sawBrace: false }
        }
      }
    }

    const sawBrace = advanceShellBraceLine(line, state)
    const heredocMatch = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line)
    if (heredocMatch && !trimmed.startsWith('#')) {
      heredocEnd = heredocMatch[1]
    }

    if (activeDecl !== null) {
      if (sawBrace) activeDecl.sawBrace = true
      if (activeDecl.sawBrace && state.braceDepth === 0) {
        activeDecl.entry.endLine = i + 1
        activeDecl = null
      }
    }
  }

  return entries
}

/**
 * Extracts top-level symbols or structural sections with exact 1-based `startLine`
 * and brace/indent/tag-estimated `endLine` across all 15 supported file formats.
 */
export function extractSymbolOutline(
  content: string,
  ext: string,
  options: ExtractSymbolOutlineOptions = {}
): SymbolOutlineEntry[] {
  if (!content) return []
  const normalizedExt = ext.toLowerCase()
  if (!ALL_OUTLINE_EXTENSIONS.has(normalizedExt)) return []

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
  if (normalizedExt === '.md' || normalizedExt === '.mdx') {
    return extractMarkdownOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.json') {
    return extractJsonOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.yaml' || normalizedExt === '.yml') {
    return extractYamlOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.sql') {
    return extractSqlOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.css' || normalizedExt === '.scss') {
    return extractCssOutline(lines, normalizedExt === '.scss', maxSymbols)
  }
  if (normalizedExt === '.html' || normalizedExt === '.vue' || normalizedExt === '.svelte') {
    return extractMarkupOutline(lines, maxSymbols)
  }
  if (
    normalizedExt === '.c' ||
    normalizedExt === '.h' ||
    normalizedExt === '.cpp' ||
    normalizedExt === '.hpp'
  ) {
    return extractExtendedBraceOutline(lines, 'c', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.java') {
    return extractExtendedBraceOutline(lines, 'java', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.swift') {
    return extractExtendedBraceOutline(lines, 'swift', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.sh') {
    return extractShellOutline(lines, maxSymbols, includeUnexported)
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
  if (!CODE_SYMBOL_EXTENSIONS.has(ext.toLowerCase())) return null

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
