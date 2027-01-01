import { diffLineSlice } from '@mico/protocol'

type EditRange = { oldText: string; newText: string }

type EditDiffCodeLine = {
  kind: 'context' | 'added' | 'removed'
  text: string
}

type EditDiffOmittedLine = {
  kind: 'omitted'
  omittedCount: number
  text: ''
}

type EditDiffLine = EditDiffCodeLine | EditDiffOmittedLine

type EditPreview = {
  added: string[]
  addedCount: number
  contextAfter: string[]
  contextBefore: string[]
  lines: EditDiffLine[]
  removed: string[]
  removedCount: number
}

const CONTEXT_LINES = 2
const INTERIOR_COLLAPSE_MIN_LINES = CONTEXT_LINES * 2 + 2
const MAX_MYERS_EDIT_DISTANCE = 200
const MAX_EDIT_PREVIEW_CACHE_ENTRIES = 256
const MAX_CACHED_RANGE_CHARS = 128 * 1024

type WeakCachedEditPreview = {
  readonly oldText: string
  readonly newText: string
  readonly preview: EditPreview
}

const editRangeObjectCache = new WeakMap<EditRange, WeakCachedEditPreview>()
const editPreviewLruCache = new Map<string, EditPreview>()

function readCachedPreview(key: string): EditPreview | undefined {
  const cached = editPreviewLruCache.get(key)
  if (!cached) return undefined
  editPreviewLruCache.delete(key)
  editPreviewLruCache.set(key, cached)
  return cached
}

function writeCachedPreview(key: string, preview: EditPreview): void {
  editPreviewLruCache.delete(key)
  editPreviewLruCache.set(key, preview)
  if (editPreviewLruCache.size > MAX_EDIT_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = editPreviewLruCache.keys().next().value
    if (oldestKey !== undefined) {
      editPreviewLruCache.delete(oldestKey)
    }
  }
}

function textLines(text: string): string[] {
  if (!text) return []
  return text.replaceAll('\r\n', '\n').split('\n')
}

/** Order removals before additions within each contiguous changed block for unified readability. */
function normalizeChangeRuns(lines: readonly EditDiffCodeLine[]): EditDiffCodeLine[] {
  const normalized: EditDiffCodeLine[] = []
  let removedRun: EditDiffCodeLine[] = []
  let addedRun: EditDiffCodeLine[] = []

  const flushRun = (): void => {
    if (removedRun.length) {
      normalized.push(...removedRun)
      removedRun = []
    }
    if (addedRun.length) {
      normalized.push(...addedRun)
      addedRun = []
    }
  }

  for (const line of lines) {
    if (line.kind === 'removed') {
      removedRun.push(line)
    } else if (line.kind === 'added') {
      addedRun.push(line)
    } else {
      flushRun()
      normalized.push(line)
    }
  }
  flushRun()
  return normalized
}

/** Collapse long unchanged spans between hunks while keeping nearby context intact. */
function collapseInteriorContext(lines: readonly EditDiffCodeLine[]): EditDiffLine[] {
  const collapsed: EditDiffLine[] = []
  let index = 0

  while (index < lines.length) {
    if (lines[index].kind !== 'context') {
      collapsed.push(lines[index])
      index += 1
      continue
    }

    let runEnd = index
    while (runEnd < lines.length && lines[runEnd].kind === 'context') {
      runEnd += 1
    }
    const runLength = runEnd - index

    if (runLength >= INTERIOR_COLLAPSE_MIN_LINES) {
      for (let i = index; i < index + CONTEXT_LINES; i += 1) {
        collapsed.push(lines[i])
      }
      collapsed.push({
        kind: 'omitted',
        omittedCount: runLength - CONTEXT_LINES * 2,
        text: ''
      })
      for (let i = runEnd - CONTEXT_LINES; i < runEnd; i += 1) {
        collapsed.push(lines[i])
      }
    } else {
      for (let i = index; i < runEnd; i += 1) {
        collapsed.push(lines[i])
      }
    }
    index = runEnd
  }

  return collapsed
}

/** Shared edge lines are context, not additions or deletions. Offsets are relative to the replacement. */
function editPreview(range: EditRange): EditPreview {
  const { oldText, newText } = range
  const weakCached = editRangeObjectCache.get(range)
  if (weakCached && weakCached.oldText === oldText && weakCached.newText === newText) {
    return weakCached.preview
  }

  const cacheableKey =
    oldText.length + newText.length <= MAX_CACHED_RANGE_CHARS
      ? `${oldText.length}\0${oldText}\0${newText}`
      : null
  if (cacheableKey !== null) {
    const lruHit = readCachedPreview(cacheableKey)
    if (lruHit) {
      editRangeObjectCache.set(range, { oldText, newText, preview: lruHit })
      return lruHit
    }
  }

  const before = textLines(oldText)
  const after = textLines(newText)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let end = 0
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - end - 1] === after[after.length - end - 1]
  ) {
    end += 1
  }

  const contextBefore = before.slice(Math.max(0, start - CONTEXT_LINES), start)
  const contextAfter = before.slice(before.length - end, before.length - end + CONTEXT_LINES)
  const midBefore = before.slice(start, before.length - end)
  const midAfter = after.slice(start, after.length - end)

  let middleRaw: EditDiffCodeLine[]
  if (midBefore.length === 0) {
    middleRaw = midAfter.map((text) => ({ kind: 'added', text }))
  } else if (midAfter.length === 0) {
    middleRaw = midBefore.map((text) => ({ kind: 'removed', text }))
  } else {
    const myers = diffLineSlice(midBefore, midAfter, 0, 0, {
      maxDistance: MAX_MYERS_EDIT_DISTANCE,
      onDistanceExceeded: 'null'
    })
    middleRaw = myers
      ? normalizeChangeRuns(
          myers.map(
            (op): EditDiffCodeLine => ({
              kind: op.kind === 'equal' ? 'context' : op.kind === 'add' ? 'added' : 'removed',
              text: op.line
            })
          )
        )
      : [
          ...midBefore.map((text): EditDiffCodeLine => ({ kind: 'removed', text })),
          ...midAfter.map((text): EditDiffCodeLine => ({ kind: 'added', text }))
        ]
  }

  const removed: string[] = []
  const added: string[] = []
  for (const line of middleRaw) {
    if (line.kind === 'removed') removed.push(line.text)
    else if (line.kind === 'added') added.push(line.text)
  }

  const lines: EditDiffLine[] = [
    ...contextBefore.map((text): EditDiffCodeLine => ({ kind: 'context', text })),
    ...collapseInteriorContext(middleRaw),
    ...contextAfter.map((text): EditDiffCodeLine => ({ kind: 'context', text }))
  ]

  const result: EditPreview = {
    added,
    addedCount: added.length,
    contextAfter,
    contextBefore,
    lines,
    removed,
    removedCount: removed.length
  }
  editRangeObjectCache.set(range, { oldText, newText, preview: result })
  if (cacheableKey !== null) {
    writeCachedPreview(cacheableKey, result)
  }
  return result
}

export {
  type EditDiffCodeLine,
  type EditDiffLine,
  type EditDiffOmittedLine,
  type EditPreview,
  type EditRange,
  editPreview
}
