import { readFile, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { MAX_ANTI_CHEAT_FILE_BYTES } from './anti-cheat'
import { analyzeDiffFromBaseline, countActualFileLines } from './line-diff'

const MAX_REPORTED_CHANGED_RANGES = 6

const FILE_LINE_CITATION_RE =
  /(?:^|[\s`'"([])([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|json|md|sql))(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-(L?)(\d+))?)(?=$|[\s`'")\]}.,;:-])/g

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
}

function formatCitationDisplayPath(cwd: string, fullPath: string): string {
  const rel = relative(cwd, resolve(cwd, fullPath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : fullPath.replaceAll('\\', '/')
}

export function formatChangedRanges(
  beforeText: string | null,
  afterText: string,
  lineCount: number
): string | null {
  if (lineCount <= 0) return null
  const { hunks } = analyzeDiffFromBaseline(beforeText, afterText)
  if (hunks.length === 0) return null

  const ranges: string[] = []
  for (const hunk of hunks) {
    const start =
      hunk.newCount === 0
        ? Math.max(1, Math.min(lineCount, hunk.newStart > 0 ? hunk.newStart : 1))
        : Math.max(1, Math.min(lineCount, hunk.newStart))
    const end =
      hunk.newCount === 0
        ? start
        : Math.max(start, Math.min(lineCount, hunk.newStart + hunk.newCount - 1))
    const label = `L${start}-L${end}`
    if (ranges.at(-1) !== label) ranges.push(label)
  }
  if (ranges.length === 0) return null

  if (ranges.length <= MAX_REPORTED_CHANGED_RANGES) {
    return ranges.join(', ')
  }
  return `${ranges.slice(0, MAX_REPORTED_CHANGED_RANGES).join(', ')} (+${ranges.length - MAX_REPORTED_CHANGED_RANGES} more)`
}

/**
 * `BriefCheck`-enhanced file:line citation validator. Preserves the 2-argument contract while
 * optionally consuming turn `modifiedFileBaselines` so out-of-range citations on edited files
 * include both exact current line counts and changed hunk line ranges (`changed ranges: Lx-Ly`).
 */
export async function findBrokenFileLineCitations(
  assistantText: string,
  cwd: string,
  modifiedFileBaselines?: ReadonlyMap<string, string | null>
): Promise<string[]> {
  if (!assistantText.trim()) return []
  const unscopedText = stripFencedCodeBlocks(assistantText)
  const broken: string[] = []
  const checked = new Set<string>()
  const absCwd = resolve(cwd)

  for (const match of unscopedText.matchAll(FILE_LINE_CITATION_RE)) {
    if (broken.length >= 4) break
    const rawPath = match[1]
    const isHashAnchor = match[4] !== undefined
    const rawStart = isHashAnchor ? match[4] : match[2]
    const rawEnd = isHashAnchor ? match[6] : match[3]
    const startLine = Number.parseInt(rawStart, 10)
    const endLine = rawEnd !== undefined ? Number.parseInt(rawEnd, 10) : undefined
    if (!rawPath || !Number.isFinite(startLine) || startLine < 1) continue
    if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < 1)) continue
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue
    const hashEndPrefix = match[5] ?? ''
    const citation = isHashAnchor
      ? endLine !== undefined
        ? `${rawPath}#L${startLine}-${hashEndPrefix}${endLine}`
        : `${rawPath}#L${startLine}`
      : endLine !== undefined
        ? `${rawPath}:${startLine}-${endLine}`
        : `${rawPath}:${startLine}`
    if (checked.has(citation)) continue
    checked.add(citation)

    const fullPath = resolve(absCwd, rawPath)
    const rel = relative(absCwd, fullPath)
    if (!rel || rel.startsWith('..')) continue
    if (endLine !== undefined && endLine < startLine) {
      broken.push(`${citation} (invalid line range)`)
      continue
    }
    try {
      const info = await stat(fullPath)
      if (!info.isFile()) {
        broken.push(`${citation} (not a regular file)`)
        continue
      }
      if (info.size <= MAX_ANTI_CHEAT_FILE_BYTES) {
        const content = await readFile(fullPath, 'utf8')
        const lineCount = countActualFileLines(content)
        const maxLine = endLine !== undefined ? Math.max(startLine, endLine) : startLine
        if (maxLine > lineCount) {
          const displayPath = formatCitationDisplayPath(absCwd, fullPath)
          const hasBaseline =
            modifiedFileBaselines !== undefined &&
            (modifiedFileBaselines.has(displayPath) || modifiedFileBaselines.has(rawPath))
          const baseline = hasBaseline
            ? (modifiedFileBaselines.get(displayPath) ?? modifiedFileBaselines.get(rawPath) ?? null)
            : undefined
          const changedRanges =
            baseline !== undefined ? formatChangedRanges(baseline, content, lineCount) : null
          broken.push(
            changedRanges
              ? `${citation} (file has ${lineCount} lines; changed ranges: ${changedRanges})`
              : `${citation} (file has ${lineCount} lines)`
          )
        }
      }
    } catch {
      broken.push(`${citation} (file does not exist)`)
    }
  }
  return broken
}
