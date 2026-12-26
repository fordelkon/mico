import {
  MAX_HEADER_SCAN_LINES,
  truncateSignature,
  type AddExportSymbolFn,
  type SymbolOutlineEntry
} from './types'

interface PythonLexerState {
  tripleQuote: '"""' | "'''" | null
  parenDepth: number
  bracketDepth: number
  braceDepth: number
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

export function extractPythonOutline(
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

export function extractPythonExportOutline(content: string, add: AddExportSymbolFn): void {
  for (const match of content.matchAll(
    /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
  )) {
    if (!match[1].startsWith('_')) add(match[1])
  }
}
