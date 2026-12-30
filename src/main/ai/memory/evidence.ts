/**
 * 6-state file- and symbol-level evidence verification for project-scoped memories.
 *
 * Architectural rationale:
 * - Whole-file SHA-256 hits short-circuit immediately as `'fresh'`.
 * - When a file changes on symbol-bound evidence, we re-extract the symbol block
 *   via `extractSymbolSourceBlock` and check raw `snippetSha256` AND comment/
 *   whitespace-normalized `normalizedTokenSha` so formatting/comment edits keep
 *   the memory `'fresh'`.
 * - If the symbol is missing under its original name, we scan all top-level
 *   symbols in the same file via `extractSymbolOutline` / `extractSymbolSourceBlock`
 *   using `normalizedTokenSha` equality or >= 0.92 multiset token Jaccard:
 *   - Exactly 1 match -> `'moved'` (populates `resolvedFilePath`, `resolvedSymbol`,
 *     and inline `(code moved: ...)` note).
 *   - >= 2 ambiguous matches -> `'unresolved'`.
 *   - 0 candidates or deleted/outside-root file -> `'missing'`.
 *   - Same-name symbol with modified token hash -> `'changed'`.
 * - Enforces canonical workspace containment and the 1 MiB read cap on every
 *   evidence path so symlink escapes or oversized files can never be read.
 */
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

import {
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineSourceExtension
} from '@mico/coding-agent/primitives'
import type { MemoryRecord } from '@mico/plugin-knowledge'
import type { MemoryDriftState, MemoryEvidence } from './schema'

const MAX_EVIDENCE_VERIFY_BYTES = 1024 * 1024
const NO_PROJECT_WORKSPACE = '(no project workspace)'
const MOVED_TOKEN_JACCARD_THRESHOLD = 0.92
const CANONICAL_SYMBOL_PLACEHOLDER = '__SYM__'

const DRIFT_SEVERITY = {
  unverified: 0,
  fresh: 1,
  moved: 2,
  changed: 3,
  unresolved: 4,
  missing: 5
} satisfies Record<MemoryDriftState, number>

interface ContainedFileSnapshot {
  sha256: string
  bytes: Buffer
  mtimeMs: number
  size: number
  normalizedShas: Map<string, string>
}

interface CachedContainedFileEntry {
  readonly rawMtimeMs: number
  readonly size: number
  readonly snapshot: ContainedFileSnapshot
}

const MAX_EVIDENCE_CACHE_ENTRIES = 256
const MAX_EVIDENCE_CACHE_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_EVIDENCE_CACHE_FILE_BYTES = 256 * 1024

class EvidenceSnapshotLru {
  private readonly entries = new Map<string, CachedContainedFileEntry>()
  private totalBytes = 0

  get(
    canonicalTarget: string,
    rawMtimeMs: number,
    size: number
  ): ContainedFileSnapshot | undefined {
    const existing = this.entries.get(canonicalTarget)
    if (!existing) return undefined
    if (existing.rawMtimeMs !== rawMtimeMs || existing.size !== size) {
      this.totalBytes -= existing.snapshot.bytes.byteLength
      this.entries.delete(canonicalTarget)
      return undefined
    }
    this.entries.delete(canonicalTarget)
    this.entries.set(canonicalTarget, existing)
    return existing.snapshot
  }

  set(canonicalTarget: string, rawMtimeMs: number, snapshot: ContainedFileSnapshot): void {
    const byteLength = snapshot.bytes.byteLength
    if (byteLength > MAX_EVIDENCE_CACHE_FILE_BYTES || byteLength > MAX_EVIDENCE_CACHE_TOTAL_BYTES) {
      return
    }
    const prior = this.entries.get(canonicalTarget)
    if (prior) {
      this.totalBytes -= prior.snapshot.bytes.byteLength
      this.entries.delete(canonicalTarget)
    }
    while (
      this.entries.size >= MAX_EVIDENCE_CACHE_ENTRIES ||
      (this.totalBytes + byteLength > MAX_EVIDENCE_CACHE_TOTAL_BYTES && this.entries.size > 0)
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      if (oldest) this.totalBytes -= oldest.snapshot.bytes.byteLength
      this.entries.delete(oldestKey)
    }
    this.entries.set(canonicalTarget, { rawMtimeMs, size: snapshot.size, snapshot })
    this.totalBytes += byteLength
  }
}

const evidenceSnapshotCache = new EvidenceSnapshotLru()

type ContainedFileReadResult =
  | { kind: 'ok'; snapshot: ContainedFileSnapshot }
  | { kind: 'missing' }
  | { kind: 'outside_root' }
  | { kind: 'unreadable' }

interface NormalizedTokenOptions {
  ext?: string
  symbolName?: string
}

interface MemoryEvidenceVerification {
  driftState: MemoryDriftState
  driftDetail?: string
  banner?: string
  resolvedFilePath?: string
  resolvedSymbol?: string
}

interface EnrichedEvidenceMetadata {
  evidence: MemoryEvidence
  startLine?: number
  endLine?: number
  mtimeMs?: number
  size?: number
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

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

/**
 * Lexes source code into comment- and whitespace-normalized tokens while
 * keeping string literals verbatim so formatting/comment edits normalize
 * identically while literal or logic edits produce different token streams.
 */
function extractNormalizedTokens(source: string, options: NormalizedTokenOptions = {}): string[] {
  const { ext = '', symbolName } = options
  const lowerExt = ext.toLowerCase()
  const isPython = lowerExt === '.py'
  const isRust = lowerExt === '.rs'
  const tokens: string[] = []
  let i = 0
  const len = source.length

  while (i < len) {
    const ch = source[i]
    const next = i + 1 < len ? source[i + 1] : ''

    if (isWhitespace(ch)) {
      i += 1
      continue
    }

    // Line comments: // ... (and # ... for Python)
    if (!isPython && ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      continue
    }
    if (isPython && ch === '#') {
      i += 1
      while (i < len && source[i] !== '\n') i += 1
      continue
    }

    // Block comments: /* ... */ (supporting nested block comments in Rust)
    if (!isPython && ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (isRust && source[i] === '/' && i + 1 < len && source[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      continue
    }

    // Python triple-quoted strings (skip docstrings only if treated as strings; keep verbatim!)
    if (isPython && (ch === '"' || ch === "'") && source.slice(i, i + 3) === ch.repeat(3)) {
      const quote = ch.repeat(3)
      const start = i
      i += 3
      while (i < len) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source.slice(i, i + 3) === quote) {
          i += 3
          break
        }
        i += 1
      }
      tokens.push(source.slice(start, i))
      continue
    }

    // String & template literals preserved verbatim so literal edits always register as changed.
    if (ch === '"' || ch === "'" || ch === '`') {
      if (isRust && ch === "'" && next !== '\\' && !(i + 2 < len && source[i + 2] === "'")) {
        // Rust lifetime token (e.g. 'a)
        const start = i
        i += 1
        while (i < len && isIdentPart(source[i])) i += 1
        tokens.push(source.slice(start, i))
        continue
      }
      const quote = ch
      const start = i
      i += 1
      while (i < len) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      tokens.push(source.slice(start, i))
      continue
    }

    // Identifiers (canonicalize symbol's own name when provided so pure renames match).
    if (isIdentStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source[i])) i += 1
      const ident = source.slice(start, i)
      tokens.push(symbolName && ident === symbolName ? CANONICAL_SYMBOL_PLACEHOLDER : ident)
      continue
    }

    // Numeric literals
    if (isDigit(ch)) {
      const start = i
      i += 1
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1
      tokens.push(source.slice(start, i))
      continue
    }

    // Multi-character operators (===, !==, =>, <=, >=, ==, !=, &&, ||, ??, ::, ->)
    const three = source.slice(i, i + 3)
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push(three)
      i += 3
      continue
    }
    const two = source.slice(i, i + 2)
    if (
      two === '=>' ||
      two === '<=' ||
      two === '>=' ||
      two === '==' ||
      two === '!=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '::' ||
      two === '->' ||
      two === '?.'
    ) {
      tokens.push(two)
      i += 2
      continue
    }

    // Single punctuation/operator
    tokens.push(ch)
    i += 1
  }

  return tokens
}

/**
 * Computes the SHA-256 digest of comment- and whitespace-normalized code tokens.
 * Formatting and comment edits preserve the identical digest.
 */
function computeNormalizedTokenSha(source: string, options: NormalizedTokenOptions = {}): string {
  const normalized = extractNormalizedTokens(source, options).join('\u001F')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/**
 * Computes multiset (bag) Jaccard similarity between two source blocks'
 * normalized token streams in [0, 1].
 */
function computeTokenJaccard(
  leftSource: string,
  rightSource: string,
  options: { ext?: string; leftSymbol?: string; rightSymbol?: string } = {}
): number {
  const leftTokens = extractNormalizedTokens(leftSource, {
    ext: options.ext,
    symbolName: options.leftSymbol
  })
  const rightTokens = extractNormalizedTokens(rightSource, {
    ext: options.ext,
    symbolName: options.rightSymbol
  })
  if (leftTokens.length === 0 && rightTokens.length === 0) return 1
  if (leftTokens.length === 0 || rightTokens.length === 0) return 0

  const leftCounts = new Map<string, number>()
  for (const token of leftTokens) {
    leftCounts.set(token, (leftCounts.get(token) ?? 0) + 1)
  }
  const rightCounts = new Map<string, number>()
  for (const token of rightTokens) {
    rightCounts.set(token, (rightCounts.get(token) ?? 0) + 1)
  }

  const allKeys = new Set<string>([...leftCounts.keys(), ...rightCounts.keys()])
  let intersection = 0
  let union = 0
  for (const key of allKeys) {
    const a = leftCounts.get(key) ?? 0
    const b = rightCounts.get(key) ?? 0
    intersection += Math.min(a, b)
    union += Math.max(a, b)
  }
  return union === 0 ? 0 : intersection / union
}

async function readContainedFile(
  lexicalRoot: string,
  canonicalRoot: string,
  filePath: string
): Promise<ContainedFileReadResult> {
  const candidate = resolve(lexicalRoot, filePath)
  if (!isWithinRoot(lexicalRoot, candidate)) return { kind: 'outside_root' }
  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(candidate)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return { kind: 'unreadable' }
  }
  if (!isWithinRoot(canonicalRoot, canonicalTarget)) return { kind: 'outside_root' }
  try {
    const metadata = await stat(canonicalTarget)
    if (!metadata.isFile() || metadata.size > MAX_EVIDENCE_VERIFY_BYTES) {
      return { kind: 'unreadable' }
    }
    const cached = evidenceSnapshotCache.get(canonicalTarget, metadata.mtimeMs, metadata.size)
    if (cached) {
      return { kind: 'ok', snapshot: cached }
    }
    const bytes = await readFile(canonicalTarget)
    if (bytes.byteLength > MAX_EVIDENCE_VERIFY_BYTES) return { kind: 'unreadable' }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const snapshot: ContainedFileSnapshot = {
      sha256,
      bytes,
      mtimeMs: Math.trunc(metadata.mtimeMs),
      size: metadata.size,
      normalizedShas: new Map()
    }
    evidenceSnapshotCache.set(canonicalTarget, metadata.mtimeMs, snapshot)
    return {
      kind: 'ok',
      snapshot
    }
  } catch {
    return { kind: 'unreadable' }
  }
}

/**
 * Best-effort enrichment of evidence entries at write time when `cwd` is
 * available: computes `normalizedTokenSha`, `startLine`, `endLine`, `mtimeMs`,
 * and `size` for symbol-anchored evidence inside canonical workspace containment.
 */
async function enrichEvidenceMetadata(
  entries: readonly MemoryEvidence[],
  cwd: string | null | undefined
): Promise<EnrichedEvidenceMetadata[]> {
  if (!entries.length) return []
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) {
    return entries.map((evidence) => ({ evidence }))
  }
  const lexicalRoot = resolve(cwd)
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(lexicalRoot)
  } catch {
    return entries.map((evidence) => ({ evidence }))
  }

  const cache = new Map<string, Promise<ContainedFileReadResult>>()
  const readCached = (filePath: string): Promise<ContainedFileReadResult> => {
    const existing = cache.get(filePath)
    if (existing) return existing
    const pending = readContainedFile(lexicalRoot, canonicalRoot, filePath)
    cache.set(filePath, pending)
    return pending
  }

  const results: EnrichedEvidenceMetadata[] = []
  for (const entry of entries) {
    const read = await readCached(entry.filePath)
    if (read.kind !== 'ok') {
      results.push({ evidence: entry })
      continue
    }
    const enriched: EnrichedEvidenceMetadata = {
      evidence: { ...entry },
      mtimeMs: read.snapshot.mtimeMs,
      size: read.snapshot.size
    }
    if (entry.symbol) {
      const ext = extname(entry.filePath)
      const block = extractSymbolSourceBlock(
        read.snapshot.bytes.toString('utf8'),
        ext,
        entry.symbol
      )
      if (block !== null) {
        enriched.startLine = block.startLine
        enriched.endLine = block.endLine
        if (!enriched.evidence.normalizedTokenSha) {
          enriched.evidence.normalizedTokenSha = computeNormalizedTokenSha(block.text, {
            ext,
            symbolName: entry.symbol
          })
        }
      }
    }
    results.push(enriched)
  }
  return results
}

function findMovedSymbolCandidates(
  source: string,
  ext: string,
  entry: MemoryEvidence,
  sourceQuote: string | undefined
): string[] {
  if (!entry.symbol || !isOutlineSourceExtension(ext)) return []
  if (!entry.normalizedTokenSha && !sourceQuote) return []

  const outline = extractSymbolOutline(source, ext, { includeUnexported: true })
  const matches: string[] = []
  for (const candidate of outline) {
    if (candidate.name === entry.symbol) continue
    const block = extractSymbolSourceBlock(source, ext, candidate.name)
    if (block === null) continue
    if (entry.normalizedTokenSha) {
      const candidateSha = computeNormalizedTokenSha(block.text, {
        ext,
        symbolName: candidate.name
      })
      if (candidateSha === entry.normalizedTokenSha) {
        matches.push(candidate.name)
        continue
      }
    }
    if (sourceQuote) {
      const similarity = computeTokenJaccard(sourceQuote, block.text, {
        ext,
        leftSymbol: entry.symbol,
        rightSymbol: candidate.name
      })
      if (similarity >= MOVED_TOKEN_JACCARD_THRESHOLD) {
        matches.push(candidate.name)
      }
    }
  }
  return matches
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

function worstDriftState(current: MemoryDriftState, next: MemoryDriftState): MemoryDriftState {
  return DRIFT_SEVERITY[next] > DRIFT_SEVERITY[current] ? next : current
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

  if (!cwd || cwd === NO_PROJECT_WORKSPACE) {
    for (const record of candidates) {
      results.set(recordIdentity(record), { driftState: 'unverified' })
    }
    return results
  }

  const lexicalRoot = resolve(cwd)
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(lexicalRoot)
  } catch {
    for (const record of candidates) {
      results.set(recordIdentity(record), { driftState: 'unverified' })
    }
    return results
  }

  const snapshotCache = new Map<string, Promise<ContainedFileReadResult>>()
  const readSnapshot = (filePath: string): Promise<ContainedFileReadResult> => {
    const existing = snapshotCache.get(filePath)
    if (existing) return existing
    const pending = readContainedFile(lexicalRoot, canonicalRoot, filePath)
    snapshotCache.set(filePath, pending)
    return pending
  }

  for (const record of candidates) {
    const evidence = record.evidence
    if (!evidence?.length) continue

    let aggregateState: MemoryDriftState = 'fresh'
    const changedSymbols: string[] = []
    const changedFiles: string[] = []
    const movedNotes: string[] = []
    const details: string[] = []
    let resolvedFilePath: string | undefined
    let resolvedSymbol: string | undefined

    for (const entry of evidence) {
      const read = await readSnapshot(entry.filePath)
      if (read.kind === 'ok' && read.snapshot.sha256 === entry.sha256) {
        continue
      }

      if (entry.symbol && (entry.snippetSha256 || entry.normalizedTokenSha)) {
        if (read.kind !== 'ok') {
          aggregateState = worstDriftState(aggregateState, 'missing')
          changedSymbols.push(`${entry.filePath}#${entry.symbol}`)
          details.push(`file missing or outside workspace: ${entry.filePath}`)
          continue
        }

        const source = read.snapshot.bytes.toString('utf8')
        const ext = extname(entry.filePath)
        const block = extractSymbolSourceBlock(source, ext, entry.symbol)
        if (block !== null) {
          if (entry.snippetSha256) {
            const rawSha = createHash('sha256').update(block.text, 'utf8').digest('hex')
            if (rawSha === entry.snippetSha256) {
              continue
            }
          }
          if (entry.normalizedTokenSha) {
            const normKey = `${ext}\0${entry.symbol}\0${block.startLine}:${block.endLine}`
            let normSha = read.snapshot.normalizedShas.get(normKey)
            if (normSha === undefined) {
              normSha = computeNormalizedTokenSha(block.text, {
                ext,
                symbolName: entry.symbol
              })
              read.snapshot.normalizedShas.set(normKey, normSha)
            }
            if (normSha === entry.normalizedTokenSha) {
              continue
            }
          }
          aggregateState = worstDriftState(aggregateState, 'changed')
          changedSymbols.push(`${entry.filePath}#${entry.symbol}`)
          details.push(`symbol changed: ${entry.filePath}#${entry.symbol}`)
          continue
        }

        // Symbol missing under original name: scan same file for unambiguous move/rename.
        const movedCandidates = findMovedSymbolCandidates(source, ext, entry, record.sourceQuote)
        if (movedCandidates.length === 1) {
          const targetSymbol = movedCandidates[0]
          aggregateState = worstDriftState(aggregateState, 'moved')
          resolvedFilePath = entry.filePath
          resolvedSymbol = targetSymbol
          movedNotes.push(`${entry.filePath}#${entry.symbol} -> ${entry.filePath}#${targetSymbol}`)
          details.push(
            `code moved: ${entry.filePath}#${entry.symbol} -> ${entry.filePath}#${targetSymbol}`
          )
          continue
        }
        if (movedCandidates.length >= 2) {
          aggregateState = worstDriftState(aggregateState, 'unresolved')
          changedSymbols.push(`${entry.filePath}#${entry.symbol}`)
          details.push(
            `ambiguous moved candidates for ${entry.filePath}#${entry.symbol}: ${movedCandidates.join(', ')}`
          )
          continue
        }

        aggregateState = worstDriftState(aggregateState, 'missing')
        changedSymbols.push(`${entry.filePath}#${entry.symbol}`)
        details.push(`symbol missing: ${entry.filePath}#${entry.symbol}`)
        continue
      }

      // File-level evidence check
      if (read.kind === 'ok') {
        aggregateState = worstDriftState(aggregateState, 'changed')
        details.push(`file changed: ${entry.filePath}`)
      } else {
        aggregateState = worstDriftState(aggregateState, 'missing')
        details.push(`file missing or outside workspace: ${entry.filePath}`)
      }
      changedFiles.push(entry.filePath)
    }

    const banner = formatStaleBanner(changedSymbols, changedFiles, movedNotes)
    const verification: MemoryEvidenceVerification = { driftState: aggregateState }
    if (details.length > 0) verification.driftDetail = details.join('; ')
    if (banner) verification.banner = banner
    if (aggregateState === 'moved' && resolvedFilePath && resolvedSymbol) {
      verification.resolvedFilePath = resolvedFilePath
      verification.resolvedSymbol = resolvedSymbol
    }
    results.set(recordIdentity(record), verification)
  }

  return results
}

/**
 * Backward-compatible helper returning inline stale/moved annotations keyed by
 * `${scope}/${key}`.
 */
async function findStaleMemoryAnnotations(
  records: readonly MemoryRecord[],
  cwd: string | null | undefined
): Promise<Map<string, string>> {
  const verified = await verifyMemoryEvidence(records, cwd)
  const annotations = new Map<string, string>()
  for (const [id, outcome] of verified) {
    if (outcome.banner) annotations.set(id, outcome.banner)
  }
  return annotations
}

function applyEvidenceVerification(
  record: MemoryRecord,
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): MemoryRecord {
  const outcome = verifications.get(recordIdentity(record))
  if (!outcome) return record
  const next: MemoryRecord = {
    ...record,
    driftState: outcome.driftState
  }
  if (outcome.driftDetail) next.driftDetail = outcome.driftDetail
  if (outcome.resolvedFilePath) next.resolvedFilePath = outcome.resolvedFilePath
  if (outcome.resolvedSymbol) next.resolvedSymbol = outcome.resolvedSymbol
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

export type { EnrichedEvidenceMetadata, MemoryEvidenceVerification, NormalizedTokenOptions }
export {
  applyEvidenceVerification,
  applyStaleAnnotation,
  computeNormalizedTokenSha,
  computeTokenJaccard,
  enrichEvidenceMetadata,
  extractNormalizedTokens,
  findStaleMemoryAnnotations,
  MOVED_TOKEN_JACCARD_THRESHOLD,
  recordIdentity,
  verifyMemoryEvidence
}
