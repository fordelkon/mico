import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { MemoryRecord } from '@mico/coding-agent'

const MAX_EVIDENCE_VERIFY_BYTES = 1024 * 1024
const NO_PROJECT_WORKSPACE = '(no project workspace)'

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

async function computeContainedFileSha256(
  lexicalRoot: string,
  canonicalRoot: string,
  filePath: string
): Promise<string | null> {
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
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return null
  }
}

/**
 * Verifies file-hash evidence on project-scoped records within `cwd` (bounded to
 * <= 1 MiB and canonical workspace containment) and returns stale-memory banners
 * keyed by `${scope}/${key}`.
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

  const hashCache = new Map<string, Promise<string | null>>()
  const readHash = (filePath: string): Promise<string | null> => {
    const existing = hashCache.get(filePath)
    if (existing) return existing
    const pending = computeContainedFileSha256(lexicalRoot, canonicalRoot, filePath)
    hashCache.set(filePath, pending)
    return pending
  }

  for (const record of candidates) {
    const evidence = record.evidence
    if (!evidence?.length) continue
    const changed: string[] = []
    for (const entry of evidence) {
      const currentSha256 = await readHash(entry.filePath)
      if (currentSha256 !== entry.sha256) changed.push(entry.filePath)
    }
    if (changed.length > 0) {
      annotations.set(
        recordIdentity(record),
        `[Stale memory: underlying files changed: ${changed.join(', ')}]`
      )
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
