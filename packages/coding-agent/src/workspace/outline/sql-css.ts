import {
  isIdentifierPart,
  isIdentifierStart,
  truncateSignature,
  type SymbolOutlineEntry
} from './types'

export function extractSqlOutline(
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

export function extractCssOutline(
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
