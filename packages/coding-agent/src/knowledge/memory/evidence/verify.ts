import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import type { MemoryDriftState, MemoryEvidence, MemoryRecord } from '@mico/protocol'
import { extractSymbolOutline, isOutlineSourceExtension } from '../../../workspace/outline'
import { driftSeverity } from '../governance'
import {
  describeEvidenceChanges,
  type EvidenceChange,
  type MemoryEvidenceVerification,
  recordIdentity
} from './annotations'
import {
  type ContainedFileReadResult,
  type ContainedFileSnapshot,
  getCachedNormalizedTokenSha,
  getCachedSymbolBlock,
  openEvidenceWorkspace
} from './filesystem'

/** A saved code hash can identify a renamed symbol. User quotes only establish provenance. */
function findMovedSymbolCandidates(
  snapshot: ContainedFileSnapshot,
  ext: string,
  entry: MemoryEvidence
): string[] {
  if (!entry.symbol || !entry.normalizedTokenSha || !isOutlineSourceExtension(ext)) return []

  const source = snapshot.bytes.toString('utf8')
  const outline = extractSymbolOutline(source, ext, { includeUnexported: true })
  const matches: string[] = []
  for (const candidate of outline) {
    if (candidate.name === entry.symbol) continue
    const block = getCachedSymbolBlock(snapshot, ext, candidate.name)
    if (block === null) continue
    if (
      getCachedNormalizedTokenSha(snapshot, ext, candidate.name, block) === entry.normalizedTokenSha
    ) {
      matches.push(candidate.name)
    }
  }
  return matches
}

function checkEvidence(
  entry: MemoryEvidence,
  read: ContainedFileReadResult
): EvidenceChange | undefined {
  if (read.kind === 'ok' && read.snapshot.sha256 === entry.sha256) return undefined
  const { filePath, symbol, snippetSha256, normalizedTokenSha } = entry
  const boundSymbol = symbol && (snippetSha256 || normalizedTokenSha) ? symbol : undefined
  if (read.kind !== 'ok') {
    return { state: 'missing', filePath, symbol: boundSymbol, missingFile: true }
  }
  if (!boundSymbol) return { state: 'changed', filePath }

  const ext = extname(filePath)
  const block = getCachedSymbolBlock(read.snapshot, ext, boundSymbol)
  if (block) {
    if (
      snippetSha256 &&
      createHash('sha256').update(block.text, 'utf8').digest('hex') === snippetSha256
    ) {
      return undefined
    }
    if (
      normalizedTokenSha &&
      getCachedNormalizedTokenSha(read.snapshot, ext, boundSymbol, block) === normalizedTokenSha
    ) {
      return undefined
    }
    return { state: 'changed', filePath, symbol: boundSymbol }
  }

  const matches = findMovedSymbolCandidates(read.snapshot, ext, entry)
  if (matches.length === 1) {
    return { state: 'moved', filePath, symbol: boundSymbol, target: matches[0] }
  }
  if (matches.length > 1) {
    return { state: 'unresolved', filePath, symbol: boundSymbol, matches }
  }
  return { state: 'missing', filePath, symbol: boundSymbol, missingFile: false }
}

/**
 * Verifies file- and symbol-hash evidence on project-scoped records within `cwd`
 * (bounded to <= 1 MiB and canonical workspace containment) and returns structured
 * 6-state verification outcomes keyed by `${scope}/${key}`.
 */
async function verifyMemoryEvidence(
  records: readonly MemoryRecord[],
  cwd: string | null | undefined
): Promise<Map<string, MemoryEvidenceVerification>> {
  const results = new Map<string, MemoryEvidenceVerification>()
  const candidates = records.filter(
    (record) => record.scope === 'project' && Boolean(record.evidence?.length)
  )
  if (!candidates.length) return results

  const workspace = await openEvidenceWorkspace(cwd).catch(() => undefined)
  if (!workspace) {
    for (const record of candidates) {
      results.set(recordIdentity(record), { driftState: 'unverified' })
    }
    return results
  }

  for (const record of candidates) {
    const evidence = record.evidence
    if (!evidence?.length) continue

    let aggregateState: MemoryDriftState = 'fresh'
    const changes: EvidenceChange[] = []
    for (const entry of evidence) {
      const file = await workspace.resolveFile(entry.filePath)
      const change = checkEvidence(entry, await workspace.readSnapshot(file))
      if (!change) continue
      if (driftSeverity(change.state) > driftSeverity(aggregateState)) aggregateState = change.state
      changes.push(change)
    }
    results.set(recordIdentity(record), describeEvidenceChanges(aggregateState, changes))
  }

  return results
}

export { verifyMemoryEvidence }
