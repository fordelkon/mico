import { formatFileMemoryHint } from '../../knowledge/memory/projection'
import type { MemoryContext } from '@mico/protocol'
import type { AfterToolCallModification } from '../../ports/tool-contract'

const MAX_MEMORY_HINT_LINES_PER_EDIT = 2

interface ObservedFileChange {
  readonly filePath: string
  readonly relativePath: string
  readonly modified: boolean
}

interface SurfaceFileMemoryHintsInput {
  readonly toolName: string
  readonly change: ObservedFileChange | undefined
  readonly cwd: string
  readonly projectId: string | null
  readonly memory: MemoryContext | undefined
  readonly surfacedPaths: Set<string>
  readonly output: string
  readonly hintSink?: (hints: readonly string[]) => void
}

/**
 * Surfaces path-bound project memories on Read (pre-edit timing) and Edit/Write fallback,
 * deduplicated per session path. Nested `RunCode` calls route hints through `hintSink`
 * so inner return values stay clean and hints append once on the outer output.
 */
async function surfaceFileMemoryHints({
  toolName,
  change,
  cwd,
  projectId,
  memory,
  surfacedPaths,
  output,
  hintSink
}: SurfaceFileMemoryHintsInput): Promise<AfterToolCallModification | undefined> {
  if (
    (toolName !== 'Read' && toolName !== 'Edit' && toolName !== 'Write') ||
    !change ||
    !projectId ||
    !memory?.forFilePath
  ) {
    return undefined
  }

  const { filePath, relativePath } = change
  if (surfacedPaths.has(relativePath)) return undefined
  try {
    const records = await memory.forFilePath(filePath, { cwd })
    if (!records.length || surfacedPaths.has(relativePath)) return undefined
    const hints: string[] = []
    for (const record of records) {
      if (
        record.scope !== 'project' ||
        (record.projectId !== undefined && record.projectId !== projectId)
      ) {
        continue
      }
      const hint = formatFileMemoryHint(relativePath, record)
      if (hint) hints.push(hint)
      if (hints.length === MAX_MEMORY_HINT_LINES_PER_EDIT) break
    }
    if (!hints.length) return undefined
    surfacedPaths.add(relativePath)
    if (hintSink) {
      hintSink(hints)
      return undefined
    }
    return { output: `${output}\n${hints.join('\n')}` }
  } catch {
    // Best-effort memory hint lookup never breaks successful reads or edits.
    return undefined
  }
}

export { surfaceFileMemoryHints }
export type { ObservedFileChange }
