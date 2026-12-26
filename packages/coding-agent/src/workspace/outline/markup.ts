import { truncateSignature, type SymbolOutlineEntry } from './types'

export function extractMarkdownOutline(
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

export function extractJsonOutline(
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

export function extractYamlOutline(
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

export function extractMarkupOutline(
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
