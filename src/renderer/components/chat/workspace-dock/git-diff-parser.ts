type UnifiedDiffLineKind = 'hunk' | 'added' | 'removed' | 'context' | 'note'

type UnifiedDiffLine = {
  readonly kind: UnifiedDiffLineKind
  readonly marker: string
  readonly content: string
  readonly oldLineNumber: number | null
  readonly newLineNumber: number | null
}

type DiffLineCounts = {
  readonly added: number
  readonly removed: number
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/

const PLUMBING_DIFF_PREFIXES: readonly string[] = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'old file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'rename from ',
  'rename to ',
  'similarity index ',
  'dissimilarity index ',
  'copy from ',
  'copy to ',
  'Binary files '
]

function parseUnifiedDiffLines(diffText: string): readonly UnifiedDiffLine[] {
  if (!diffText) return []
  const normalized = diffText.replaceAll('\r\n', '\n')
  const rawLines = normalized.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }

  const parsed: UnifiedDiffLine[] = []
  let inHunk = false
  let oldLine: number | null = null
  let newLine: number | null = null

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      oldLine = null
      newLine = null
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      const match = HUNK_HEADER_RE.exec(line)
      oldLine = match ? Number.parseInt(match[1], 10) : null
      newLine = match ? Number.parseInt(match[2], 10) : null
      parsed.push({
        kind: 'hunk',
        marker: '',
        content: line,
        oldLineNumber: null,
        newLineNumber: null
      })
      continue
    }
    if (!inHunk && PLUMBING_DIFF_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      continue
    }
    if (line.startsWith('\\ No newline at end of file')) {
      parsed.push({
        kind: 'note',
        marker: '',
        content: line,
        oldLineNumber: null,
        newLineNumber: null
      })
      continue
    }
    if (line.startsWith('+')) {
      const assignedNew = newLine
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'added',
        marker: '+',
        content: line.slice(1),
        oldLineNumber: null,
        newLineNumber: assignedNew
      })
      continue
    }
    if (line.startsWith('-')) {
      const assignedOld = oldLine
      if (oldLine !== null) oldLine += 1
      parsed.push({
        kind: 'removed',
        marker: '-',
        content: line.slice(1),
        oldLineNumber: assignedOld,
        newLineNumber: null
      })
      continue
    }
    if (line.startsWith(' ')) {
      const assignedOld = oldLine
      const assignedNew = newLine
      if (oldLine !== null) oldLine += 1
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'context',
        marker: ' ',
        content: line.slice(1),
        oldLineNumber: assignedOld,
        newLineNumber: assignedNew
      })
      continue
    }
    if (inHunk) {
      const assignedOld = oldLine
      const assignedNew = newLine
      if (oldLine !== null) oldLine += 1
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'context',
        marker: ' ',
        content: line,
        oldLineNumber: assignedOld,
        newLineNumber: assignedNew
      })
    }
  }

  return parsed
}

function countUnifiedDiffLines(lines: readonly UnifiedDiffLine[]): DiffLineCounts {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === 'added') added += 1
    else if (line.kind === 'removed') removed += 1
  }
  return { added, removed }
}

function countDiffTextStats(diffText: string): DiffLineCounts {
  return countUnifiedDiffLines(parseUnifiedDiffLines(diffText))
}

export {
  countDiffTextStats,
  countUnifiedDiffLines,
  type DiffLineCounts,
  parseUnifiedDiffLines,
  type UnifiedDiffLine,
  type UnifiedDiffLineKind
}
