/**
 * File- and symbol-level evidence verification for project-scoped memories.
 *
 * Architectural rationale:
 * - Inspired by `ClickHouse/loom` and `mex-memory/mex`: whole-file SHA-256 hits
 *   short-circuit immediately as fresh. When the whole file changes on an entry
 *   carrying `symbol` + `snippetSha256`, we re-extract that symbol's source block
 *   via `extractSymbolSourceBlock` and treat the memory as fresh whenever the
 *   target symbol block itself is unchanged — avoiding false-positive stale
 *   banners from unrelated edits or comments elsewhere in the file.
 * - Enforces canonical workspace containment and the 1 MiB read cap on every
 *   evidence path so symlink escapes or oversized files can never be read.
 */
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

import { extractSymbolSourceBlock, type MemoryRecord } from '@mico/coding-agent'

const MAX_EVIDENCE_VERIFY_BYTES = 1024 * 1024
const NO_PROJECT_WORKSPACE = '(no project workspace)'

interface ContainedFileSnapshot {
  sha256: string
  bytes: Buffer
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return (
    rel === '' ||
    (!rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

function recordIdentity(record: Pick<MemoryRecord, 'scope' | 'key'>): string {
  return `${record.scope}/${record.key}`
}

async function readContainedFileSnapshot(
  lexicalRoot: string,
  canonicalRoot: string,
  filePath: string
): Promise<ContainedFileSnapshot | null> {
  const candidate = resolve(lexicalRoot, filePath)
  if (!isWithinRoot(lexicalRoot, candidate)) return null
  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(candidate)
  } catch {
    return null
  }
  if (!isWithinRoot(canonicalRoot, canonicalTarget)) return null
  try {
    const metadata = await stat(canonicalTarget)
    if (!metadata.isFile() || metadata.size > MAX_EVIDENCE_VERIFY_BYTES) return null
    const bytes = await readFile(canonicalTarget)
    if (bytes.byteLength > MAX_EVIDENCE_VERIFY_BYTES) return null
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return { sha256, bytes }
  } catch {
    return null
  }
}

function formatStaleBanner(
  changedSymbols: readonly string[],
  changedFiles: readonly string[]
): string | null {
  const parts: string[] = []
  if (changedSymbols.length > 0) {
    parts.push(`symbol changed: ${changedSymbols.join(', ')}`)
  }
  if (changedFiles.length > 0) {
    parts.push(`underlying files changed: ${changedFiles.join(', ')}`)
  }
  if (!parts.length) return null
  return `[Stale memory: ${parts.join('; ')}]`
}

/**
 * Verifies file- and symbol-hash evidence on project-scoped records within `cwd`
 * (bounded to <= 1 MiB and canonical workspace containment) and returns
 * stale-memory banners keyed by `${scope}/${key}`.
 */
async function findStaleMemoryAnnotations(
  records: readonly MemoryRecord[],
  cwd: string | null | undefined
): Promise<Map<string, string>> {
  const annotations = new Map<string, string>()
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return annotations
  const candidates = records.filter(
    (record) => record.scope === 'project' && Boolean(record.evidence?.length)
  )
  if (!candidates.length) return annotations

  const lexicalRoot = resolve(cwd)
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(lexicalRoot)
  } catch {
    return annotations
  }

  const snapshotCache = new Map<string, Promise<ContainedFileSnapshot | null>>()
  const readSnapshot = (filePath: string): Promise<ContainedFileSnapshot | null> => {
    const existing = snapshotCache.get(filePath)
    if (existing) return existing
    const pending = readContainedFileSnapshot(lexicalRoot, canonicalRoot, filePath)
    snapshotCache.set(filePath, pending)
    return pending
  }

  for (const record of candidates) {
    const evidence = record.evidence
    if (!evidence?.length) continue
    const changedSymbols: string[] = []
    const changedFiles: string[] = []
    for (const entry of evidence) {
      const snapshot = await readSnapshot(entry.filePath)
      if (snapshot !== null && snapshot.sha256 === entry.sha256) {
        continue
      }
      if (entry.symbol && entry.snippetSha256) {
        if (snapshot !== null) {
          const block = extractSymbolSourceBlock(
            snapshot.bytes.toString('utf8'),
            extname(entry.filePath),
            entry.symbol
          )
          if (block !== null) {
            const currentSnippetSha256 = createHash('sha256')
              .update(block.text, 'utf8')
              .digest('hex')
            if (currentSnippetSha256 === entry.snippetSha256) {
              continue
            }
          }
        }
        changedSymbols.push(`${entry.filePath}#${entry.symbol}`)
        continue
      }
      changedFiles.push(entry.filePath)
    }
    const banner = formatStaleBanner(changedSymbols, changedFiles)
    if (banner) {
      annotations.set(recordIdentity(record), banner)
    }
  }
  return annotations
}

function applyStaleAnnotation(
  record: MemoryRecord,
  annotations: ReadonlyMap<string, string>
): MemoryRecord {
  const notice = annotations.get(recordIdentity(record))
  if (!notice) return record
  return { ...record, summary: `${record.summary} ${notice}` }
}

export { applyStaleAnnotation, findStaleMemoryAnnotations, recordIdentity }
