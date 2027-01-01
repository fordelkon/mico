import type { MemoryDriftState, MemoryRecord } from '@mico/protocol'

interface MemoryEvidenceVerification {
  driftState: MemoryDriftState
  driftDetail?: string
  banner?: string
  resolvedFilePath?: string
  resolvedSymbol?: string
}

type EvidenceChange =
  | { state: 'changed'; filePath: string; symbol?: string }
  | { state: 'missing'; filePath: string; symbol?: string; missingFile: boolean }
  | { state: 'unresolved'; filePath: string; symbol: string; matches: string[] }
  | { state: 'moved'; filePath: string; symbol: string; target: string }

function recordIdentity(record: Pick<MemoryRecord, 'scope' | 'key'>): string {
  return `${record.scope}/${record.key}`
}

function formatStaleBanner(
  changedSymbols: readonly string[],
  changedFiles: readonly string[],
  movedNotes: readonly string[]
): string | undefined {
  const staleParts: string[] = []
  if (changedSymbols.length > 0) {
    staleParts.push(`symbol changed: ${changedSymbols.join(', ')}`)
  }
  if (changedFiles.length > 0) {
    staleParts.push(`underlying files changed: ${changedFiles.join(', ')}`)
  }
  if (staleParts.length > 0) {
    return `[Stale memory: ${staleParts.join('; ')}]`
  }
  if (movedNotes.length > 0) {
    return `(code moved: ${movedNotes.join(', ')})`
  }
  return undefined
}

/** Keep display text out of matching, ranking and the persisted summary. */
function describeEvidenceChanges(
  driftState: MemoryDriftState,
  changes: readonly EvidenceChange[]
): MemoryEvidenceVerification {
  const verification: MemoryEvidenceVerification = { driftState }
  if (!changes.length) return verification
  const changedSymbols: string[] = []
  const changedFiles: string[] = []
  const movedNotes: string[] = []
  const details: string[] = []
  for (const change of changes) {
    const { filePath, symbol } = change
    const label = symbol ? `${filePath}#${symbol}` : filePath
    if (change.state === 'moved') {
      const move = `${label} -> ${filePath}#${change.target}`
      movedNotes.push(move)
      details.push(`code moved: ${move}`)
      if (driftState === 'moved') {
        verification.resolvedFilePath = filePath
        verification.resolvedSymbol = change.target
      }
      continue
    }
    if (symbol) changedSymbols.push(label)
    else changedFiles.push(filePath)
    if (change.state === 'unresolved') {
      details.push(`ambiguous moved candidates for ${label}: ${change.matches.join(', ')}`)
    } else if (change.state === 'missing') {
      details.push(
        change.missingFile
          ? `file missing or outside workspace: ${filePath}`
          : `symbol missing: ${label}`
      )
    } else {
      details.push(`${symbol ? 'symbol' : 'file'} changed: ${label}`)
    }
  }
  verification.driftDetail = details.join('; ')
  const banner = formatStaleBanner(changedSymbols, changedFiles, movedNotes)
  if (banner) verification.banner = banner
  return verification
}

function withDriftMetadata(
  record: MemoryRecord,
  outcome: MemoryEvidenceVerification
): MemoryRecord {
  const { driftState, driftDetail, resolvedFilePath, resolvedSymbol } = outcome
  const next = { ...record, driftState }
  if (driftDetail) next.driftDetail = driftDetail
  else delete next.driftDetail
  if (resolvedFilePath) next.resolvedFilePath = resolvedFilePath
  else delete next.resolvedFilePath
  if (resolvedSymbol) next.resolvedSymbol = resolvedSymbol
  else delete next.resolvedSymbol
  return next
}

function applyDriftMetadataOnly(
  record: MemoryRecord,
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): MemoryRecord {
  const outcome = verifications.get(recordIdentity(record))
  return outcome ? withDriftMetadata(record, outcome) : record
}

function applyEvidenceVerification(
  record: MemoryRecord,
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): MemoryRecord {
  const outcome = verifications.get(recordIdentity(record))
  if (!outcome) return record
  const next = withDriftMetadata(record, outcome)
  if (outcome.banner) next.summary = `${record.summary} ${outcome.banner}`
  return next
}

function applyStaleAnnotation(
  record: MemoryRecord,
  annotations: ReadonlyMap<string, string>
): MemoryRecord {
  const notice = annotations.get(recordIdentity(record))
  if (!notice) return record
  return { ...record, summary: `${record.summary} ${notice}` }
}

function buildBannerMap(
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): Map<string, string> {
  const banners = new Map<string, string>()
  for (const [id, outcome] of verifications) {
    if (outcome.banner) banners.set(id, outcome.banner)
  }
  return banners
}

export type { EvidenceChange, MemoryEvidenceVerification }
export {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  applyStaleAnnotation,
  buildBannerMap,
  describeEvidenceChanges,
  recordIdentity
}
