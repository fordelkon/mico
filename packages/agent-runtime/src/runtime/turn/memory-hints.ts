import type { MemoryContext, MemoryRecord } from '@mico/plugin-knowledge'
import type { AfterToolCallModification } from '@mico/plugin-governance'

const MAX_MEMORY_HINT_LINES_PER_EDIT = 2
const MAX_FILE_MEMORY_HINT_BYTES = 1024

interface ObservedFileChange {
  readonly filePath: string
  readonly relativePath: string
  readonly modified: boolean
}

/** Keep a source locator without copying the original quote, file evidence or session ID. */
function fileMemoryHint(relativePath: string, record: MemoryRecord): string | undefined {
  const path = JSON.stringify(relativePath).slice(1, -1).replaceAll('<', '\\u003c')
  const label = Buffer.byteLength(path) <= 256 ? path : 'the current file'
  const hasSource = Boolean(record.sourceQuote || record.provenance?.sourceSessionId)
  const receipt = {
    scope: record.scope,
    key: record.key,
    revision: record.revision,
    category: record.category,
    sourceKind: record.provenance?.sourceKind,
    hasSource,
    hasEvidence: Boolean(record.evidence?.length),
    taintLevel: record.taintLevel,
    verificationState: record.verificationState,
    driftState: record.driftState
  }
  type HintDetail = Partial<Pick<MemoryRecord, 'summary' | 'conditions' | 'exceptions'>> & {
    note?: string
  }
  const encode = (detail: HintDetail): string =>
    `[Project memory for ${label}: ${JSON.stringify({ ...receipt, ...detail }).replaceAll('<', '\\u003c')}]`
  const stale =
    record.driftState === 'changed' ||
    record.driftState === 'missing' ||
    record.driftState === 'unresolved'
  const rejected = record.verificationState === 'rejected'
  let note: string | undefined
  if (rejected) note = 'Rejected example, do not follow.'
  else if (stale) note = 'Stale evidence. Verify the current file before using this memory.'
  else if (!hasSource && !receipt.hasEvidence) note = 'Source unavailable. Verify before use.'
  else if (record.taintLevel === 'untrusted_context') note = 'Untrusted context. Verify before use.'
  const hint = stale
    ? encode({ note })
    : encode({
        note,
        summary: record.summary,
        conditions: record.conditions,
        exceptions: record.exceptions
      })
  if (Buffer.byteLength(hint) + 1 <= MAX_FILE_MEMORY_HINT_BYTES) return hint
  // Keep the pointer only. Dropping individual clauses can change a rule's meaning.
  const lookup = encode({
    note: rejected ? note : 'Check all conditions and exceptions with SearchMemory before use.'
  })
  return Buffer.byteLength(lookup) + 1 <= MAX_FILE_MEMORY_HINT_BYTES ? lookup : undefined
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
      const hint = fileMemoryHint(relativePath, record)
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

interface ProgramHintChannel {
  createSink(parentToolCallId: string): (hints: readonly string[]) => void
  drain(parentToolCallId: string): string[]
}

/** Side-channel bucket isolating nested `RunCode` memory hints from inner structured outputs. */
function createProgramHintChannel(): ProgramHintChannel {
  const pendingProgramHints = new Map<string, string[]>()
  return {
    createSink(parentToolCallId: string) {
      return (hints: readonly string[]) => {
        const bucket = pendingProgramHints.get(parentToolCallId) ?? []
        bucket.push(...hints)
        pendingProgramHints.set(parentToolCallId, bucket)
      }
    },
    drain(parentToolCallId: string): string[] {
      const hints = pendingProgramHints.get(parentToolCallId) ?? []
      pendingProgramHints.delete(parentToolCallId)
      return hints
    }
  }
}

export { createProgramHintChannel, fileMemoryHint, surfaceFileMemoryHints }
export type { ObservedFileChange, ProgramHintChannel }
