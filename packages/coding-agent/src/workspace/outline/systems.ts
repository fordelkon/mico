import { extractBraceLanguageOutline } from './brace-lexer'
import {
  buildBraceSignature,
  truncateSignature,
  type AddExportSymbolFn,
  type MatchedDeclaration,
  type SymbolOutlineEntry
} from './types'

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

export function extractGoOutline(
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  return extractBraceLanguageOutline(lines, 'go', matchGoDeclaration, maxSymbols, includeUnexported)
}

export function extractRustOutline(
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  return extractBraceLanguageOutline(
    lines,
    'rs',
    matchRustDeclaration,
    maxSymbols,
    includeUnexported
  )
}

export function extractGoExportOutline(content: string, add: AddExportSymbolFn): void {
  for (const match of content.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm)) {
    add(match[1])
  }
}

export function extractRustExportOutline(content: string, add: AddExportSymbolFn): void {
  for (const match of content.matchAll(
    /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
  )) {
    add(match[1])
  }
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

export type ExtendedBraceLang = 'c' | 'java' | 'swift'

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

export function extractExtendedBraceOutline(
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

export function extractShellOutline(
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
