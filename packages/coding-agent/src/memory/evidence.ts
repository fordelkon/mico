/**
 * Unified write-time and read-time file/symbol evidence engine for project memories.
 *
 * Architectural rationale:
 * - Resolves and validates workspace-relative evidence paths with single lexical ->
 *   `realpath` -> canonical containment -> `stat` checks and shares a bounded LRU
 *   (`EvidenceSnapshotLru`) across `resolveEvidenceFiles`, `enrichEvidenceMetadata`,
 *   and `verifyMemoryEvidence` so symbol-anchored writes read and parse each file once.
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
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import {
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_PATH_CHARS,
  MAX_MEMORY_EVIDENCE_SYMBOL_CHARS,
  type MemoryDriftState,
  type MemoryEvidence,
  type MemoryRecord
} from '@mico/protocol'
import {
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineSourceExtension,
  type SymbolSourceBlock
} from '../workspace/outline'
import { NO_PROJECT_WORKSPACE } from './governance'

const MOVED_TOKEN_JACCARD_THRESHOLD = 0.92
const CANONICAL_SYMBOL_PLACEHOLDER = '__SYM__'
const MAX_GIT_HEAD_BYTES = 4096
const MAX_REPORTED_SYMBOLS = 12

const MAX_EVIDENCE_CACHE_ENTRIES = 256
const MAX_EVIDENCE_CACHE_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_EVIDENCE_CACHE_FILE_BYTES = 256 * 1024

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
  symbolBlocks: Map<string, SymbolSourceBlock | null>
  normalizedShas: Map<string, string>
}

interface CachedContainedFileEntry {
  readonly rawMtimeMs: number
  readonly size: number
  readonly snapshot: ContainedFileSnapshot
}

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

type ContainedFileErrorKind = 'outside_root' | 'missing' | 'not_file' | 'too_large' | 'unreadable'

type ContainedFileStatOk = {
  kind: 'ok'
  canonicalTarget: string
  relativePath: string
  rawMtimeMs: number
  mtimeMs: number
  size: number
}

type ContainedFileStatResult = ContainedFileStatOk | { kind: ContainedFileErrorKind }

type ContainedFileReadResult =
  | {
      kind: 'ok'
      canonicalTarget: string
      relativePath: string
      snapshot: ContainedFileSnapshot
    }
  | { kind: ContainedFileErrorKind }

interface ParsedEvidenceSpec {
  rawPath: string
  symbol?: string
}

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

function recordIdentity(record: Pick<MemoryRecord, 'scope' | 'key'>): string {
  return `${record.scope}/${record.key}`
}

function isWithinCanonicalRoot(canonicalRoot: string, target: string): boolean {
  const rel = relative(canonicalRoot, target)
  return (
    rel === '' ||
    (!rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

function normalizePosixEvidencePath(rawPath: string): string | null {
  const normalizedSlashes = rawPath.trim().replaceAll('\\', '/')
  if (!normalizedSlashes) return null
  const normalized = posix.normalize(normalizedSlashes).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

async function normalizeLookupFilePath(
  rawPath: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const normalizedSlashes = trimmed.replaceAll('\\', '/')
  if (!isAbsolute(trimmed) && !normalizedSlashes.startsWith('/')) {
    return normalizePosixEvidencePath(trimmed)
  }
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return null
  const lexicalRoot = resolve(cwd)
  const lexicalCandidate = resolve(trimmed)
  const lexicalRel = relative(lexicalRoot, lexicalCandidate)
  if (lexicalRel && isWithinCanonicalRoot(lexicalRoot, lexicalCandidate)) {
    return normalizePosixEvidencePath(lexicalRel.split(sep).join('/'))
  }
  // Handle macOS /var -> /private/var symlink prefixes via canonical realpath comparison.
  try {
    const canonicalRoot = await realpath(lexicalRoot)
    const canonicalCandidate = await realpath(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (canonicalRel && isWithinCanonicalRoot(canonicalRoot, canonicalCandidate)) {
      return normalizePosixEvidencePath(canonicalRel.split(sep).join('/'))
    }
  } catch {
    return null
  }
  return null
}

/**
 * Best-effort zero-subprocess read of the current branch name from `.git/HEAD`
 * when `.git/HEAD` is a regular contained file pointing to `refs/heads/<branch>`.
 */
async function readWorkspaceGitBranch(canonicalCwd: string): Promise<string | undefined> {
  const headPath = resolve(canonicalCwd, '.git', 'HEAD')
  try {
    const linkInfo = await lstat(headPath)
    if (!linkInfo.isFile() || linkInfo.size > MAX_GIT_HEAD_BYTES) return undefined
    const canonicalHead = await realpath(headPath)
    if (!isWithinCanonicalRoot(canonicalCwd, canonicalHead)) return undefined
    const raw = (await readFile(canonicalHead, 'utf8')).trim()
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(raw)
    if (!match) return undefined
    const branch = match[1].trim()
    if (!branch || branch.length > 128) return undefined
    return branch
  } catch {
    return undefined
  }
}

function parseEvidencePathSpec(rawSpec: string): ParsedEvidenceSpec {
  const hashIndex = rawSpec.lastIndexOf('#')
  if (hashIndex === -1) return { rawPath: rawSpec }
  const afterHash = rawSpec.slice(hashIndex + 1)
  if (afterHash.includes('/') || afterHash.includes('\\')) {
    return { rawPath: rawSpec }
  }
  const rawPath = rawSpec.slice(0, hashIndex).trim()
  const symbol = afterHash.trim()
  if (!rawPath) {
    throw new Error(
      `Evidence path "${rawSpec}" must include a workspace-relative file path before "#".`
    )
  }
  if (!symbol) {
    throw new Error(
      `Evidence path "${rawSpec}" has an empty symbol after "#". Specify a top-level symbol name or omit "#".`
    )
  }
  if (symbol.length > MAX_MEMORY_EVIDENCE_SYMBOL_CHARS) {
    throw new Error(
      `Evidence symbol in "${rawSpec}" exceeds the ${MAX_MEMORY_EVIDENCE_SYMBOL_CHARS}-character limit.`
    )
  }
  return { rawPath, symbol }
}

function assertSymbolBlockExists(
  text: string,
  ext: string,
  filePath: string,
  symbol: string
): string {
  const block = extractSymbolSourceBlock(text, ext, symbol)
  if (block !== null) return block.text
  if (!isOutlineSourceExtension(ext)) {
    throw new Error(
      `Symbol evidence "${filePath}#${symbol}" is not supported for ${ext || 'files without a source extension'}. Omit "#${symbol}" to bind the whole file instead.`
    )
  }
  const available = extractSymbolOutline(text, ext, {
    includeUnexported: true,
    maxSymbols: MAX_REPORTED_SYMBOLS
  })
  if (available.length > 0) {
    const listed = available.map((entry) => entry.name).join(', ')
    throw new Error(
      `Symbol "${symbol}" was not found in "${filePath}". Available top-level symbols: ${listed}. Choose one of these or omit "#${symbol}" to bind the whole file.`
    )
  }
  throw new Error(
    `Symbol "${symbol}" was not found in "${filePath}" (no top-level symbols detected). Omit "#${symbol}" to bind the whole file.`
  )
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

    // Python triple-quoted strings preserved verbatim.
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

    // Multi-character operators (===, !==, ..., =>, <=, >=, ==, !=, &&, ||, ??, ::, ->, ?.)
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

function getCachedSymbolBlock(
  snapshot: ContainedFileSnapshot,
  ext: string,
  symbol: string
): SymbolSourceBlock | null {
  const cacheKey = `${ext}\0${symbol}`
  const cached = snapshot.symbolBlocks.get(cacheKey)
  if (cached !== undefined) return cached
  const block = extractSymbolSourceBlock(snapshot.bytes.toString('utf8'), ext, symbol)
  snapshot.symbolBlocks.set(cacheKey, block)
  return block
}

function getCachedNormalizedTokenSha(
  snapshot: ContainedFileSnapshot,
  ext: string,
  symbol: string,
  block: SymbolSourceBlock
): string {
  const normKey = `${ext}\0${symbol}\0${block.startLine}:${block.endLine}`
  let normSha = snapshot.normalizedShas.get(normKey)
  if (normSha === undefined) {
    normSha = computeNormalizedTokenSha(block.text, {
      ext,
      symbolName: symbol
    })
    snapshot.normalizedShas.set(normKey, normSha)
  }
  return normSha
}

async function resolveContainedFile(
  lexicalRoot: string,
  canonicalRoot: string,
  rawPath: string
): Promise<ContainedFileStatResult> {
  const candidate = resolve(lexicalRoot, rawPath)
  if (!isWithinCanonicalRoot(lexicalRoot, candidate)) return { kind: 'outside_root' }
  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(candidate)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return { kind: 'unreadable' }
  }
  if (!isWithinCanonicalRoot(canonicalRoot, canonicalTarget)) return { kind: 'outside_root' }
  try {
    const metadata = await stat(canonicalTarget)
    if (!metadata.isFile()) return { kind: 'not_file' }
    if (metadata.size > MAX_MEMORY_EVIDENCE_FILE_BYTES) return { kind: 'too_large' }
    const relativePath = relative(canonicalRoot, canonicalTarget).split(sep).join('/')
    return {
      kind: 'ok',
      canonicalTarget,
      relativePath,
      rawMtimeMs: metadata.mtimeMs,
      mtimeMs: Math.trunc(metadata.mtimeMs),
      size: metadata.size
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return { kind: 'unreadable' }
  }
}

async function loadContainedSnapshot(
  resolved: ContainedFileStatOk
): Promise<ContainedFileReadResult> {
  const cached = evidenceSnapshotCache.get(
    resolved.canonicalTarget,
    resolved.rawMtimeMs,
    resolved.size
  )
  if (cached) {
    return {
      kind: 'ok',
      canonicalTarget: resolved.canonicalTarget,
      relativePath: resolved.relativePath,
      snapshot: cached
    }
  }
  try {
    const bytes = await readFile(resolved.canonicalTarget)
    if (bytes.byteLength > MAX_MEMORY_EVIDENCE_FILE_BYTES) {
      return { kind: 'too_large' }
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const snapshot: ContainedFileSnapshot = {
      sha256,
      bytes,
      mtimeMs: resolved.mtimeMs,
      size: resolved.size,
      symbolBlocks: new Map(),
      normalizedShas: new Map()
    }
    evidenceSnapshotCache.set(resolved.canonicalTarget, resolved.rawMtimeMs, snapshot)
    return {
      kind: 'ok',
      canonicalTarget: resolved.canonicalTarget,
      relativePath: resolved.relativePath,
      snapshot
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return { kind: 'unreadable' }
  }
}

async function readContainedFile(
  lexicalRoot: string,
  canonicalRoot: string,
  rawPath: string
): Promise<ContainedFileReadResult> {
  const resolved = await resolveContainedFile(lexicalRoot, canonicalRoot, rawPath)
  if (resolved.kind !== 'ok') return resolved
  return loadContainedSnapshot(resolved)
}

function throwContainedFileError(rawSpec: string, kind: ContainedFileErrorKind): never {
  switch (kind) {
    case 'outside_root':
      throw new Error('Path must be inside the session workspace.')
    case 'not_file':
      throw new Error(
        `Evidence path "${rawSpec}" must point to a regular file inside the workspace.`
      )
    case 'too_large':
      throw new Error(`Evidence file "${rawSpec}" exceeds the 1 MiB limit.`)
    case 'missing':
      throw new Error(`Evidence path "${rawSpec}" does not exist inside the workspace.`)
    case 'unreadable':
      throw new Error(`Evidence path "${rawSpec}" could not be read inside the workspace.`)
  }
}

/**
 * Validates and optionally hashes workspace-relative evidence specs (`path/to/file.ts`
 * or `path/to/file.ts#symbolName`). Warms the shared `EvidenceSnapshotLru` when
 * reading so subsequent `enrichEvidenceMetadata` calls avoid re-reading or re-parsing.
 */
async function resolveEvidenceFiles(
  cwd: string,
  evidencePaths: readonly string[],
  signal: AbortSignal,
  computeHashes: boolean
): Promise<MemoryEvidence[]> {
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) {
    throw new Error('Cannot bind evidencePaths without an active project workspace.')
  }
  const lexicalCwd = resolve(cwd)
  const canonicalCwd = await realpath(lexicalCwd)
  const gitBranch = computeHashes ? await readWorkspaceGitBranch(canonicalCwd) : undefined
  const seen = new Set<string>()
  const snapshotCache = new Map<string, Promise<ContainedFileReadResult>>()
  const entries: MemoryEvidence[] = []

  const loadCached = (resolved: ContainedFileStatOk): Promise<ContainedFileReadResult> => {
    const existing = snapshotCache.get(resolved.canonicalTarget)
    if (existing) return existing
    const pending = loadContainedSnapshot(resolved)
    snapshotCache.set(resolved.canonicalTarget, pending)
    return pending
  }

  for (const rawSpec of evidencePaths) {
    signal.throwIfAborted()
    const { rawPath, symbol } = parseEvidencePathSpec(rawSpec)
    const resolved = await resolveContainedFile(lexicalCwd, canonicalCwd, rawPath)
    if (resolved.kind !== 'ok') {
      throwContainedFileError(rawSpec, resolved.kind)
    }
    const filePath = resolved.relativePath
    if (!filePath || filePath.length > MAX_MEMORY_EVIDENCE_PATH_CHARS) {
      throw new Error(`Evidence path "${rawSpec}" must point to a file inside the workspace.`)
    }
    const dedupKey = symbol ? `${filePath}#${symbol}` : filePath
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    if (!computeHashes && !symbol) continue

    const read = await loadCached(resolved)
    if (read.kind !== 'ok') {
      throwContainedFileError(rawSpec, read.kind)
    }

    let snippetSha256: string | undefined
    let normalizedTokenSha: string | undefined
    if (symbol) {
      const ext = extname(resolved.canonicalTarget)
      const block = getCachedSymbolBlock(read.snapshot, ext, symbol)
      if (block === null) {
        assertSymbolBlockExists(read.snapshot.bytes.toString('utf8'), ext, filePath, symbol)
      } else if (computeHashes) {
        snippetSha256 = createHash('sha256').update(block.text, 'utf8').digest('hex')
        normalizedTokenSha = getCachedNormalizedTokenSha(read.snapshot, ext, symbol, block)
      }
    }
    if (!computeHashes) continue

    const entry: MemoryEvidence = { filePath, sha256: read.snapshot.sha256 }
    if (symbol && snippetSha256) {
      entry.symbol = symbol
      entry.snippetSha256 = snippetSha256
      if (normalizedTokenSha) {
        entry.normalizedTokenSha = normalizedTokenSha
      }
    }
    if (gitBranch) {
      entry.gitBranch = gitBranch
    }
    entries.push(entry)
  }
  return entries
}

/**
 * Best-effort enrichment of evidence entries at write time when `cwd` is available:
 * - File-only evidence uses stat-only resolution (zero `readFile`).
 * - Symbol evidence that already carries `normalizedTokenSha` reuses cached symbol
 *   line bounds on LRU hit without reading or re-tokenizing, and falls back to
 *   `stat`-only `mtimeMs`/`size` on LRU miss (e.g., files > 256 KiB).
 * - Raw symbol callers without `normalizedTokenSha` read and enrich identically.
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

  const statCache = new Map<string, Promise<ContainedFileStatResult>>()
  const readCache = new Map<string, Promise<ContainedFileReadResult>>()

  const resolveCached = (filePath: string): Promise<ContainedFileStatResult> => {
    const existing = statCache.get(filePath)
    if (existing) return existing
    const pending = resolveContainedFile(lexicalRoot, canonicalRoot, filePath)
    statCache.set(filePath, pending)
    return pending
  }

  const readCached = (filePath: string): Promise<ContainedFileReadResult> => {
    const existing = readCache.get(filePath)
    if (existing) return existing
    const pending = resolveCached(filePath).then((resolved) =>
      resolved.kind === 'ok' ? loadContainedSnapshot(resolved) : resolved
    )
    readCache.set(filePath, pending)
    return pending
  }

  const results: EnrichedEvidenceMetadata[] = []
  for (const entry of entries) {
    if (!entry.symbol) {
      const resolved = await resolveCached(entry.filePath)
      if (resolved.kind !== 'ok') {
        results.push({ evidence: entry })
        continue
      }
      results.push({
        evidence: { ...entry },
        mtimeMs: resolved.mtimeMs,
        size: resolved.size
      })
      continue
    }

    if (entry.normalizedTokenSha) {
      const resolved = await resolveCached(entry.filePath)
      if (resolved.kind !== 'ok') {
        results.push({ evidence: entry })
        continue
      }
      const enriched: EnrichedEvidenceMetadata = {
        evidence: { ...entry },
        mtimeMs: resolved.mtimeMs,
        size: resolved.size
      }
      const cached = evidenceSnapshotCache.get(
        resolved.canonicalTarget,
        resolved.rawMtimeMs,
        resolved.size
      )
      if (cached) {
        const block = getCachedSymbolBlock(cached, extname(entry.filePath), entry.symbol)
        if (block !== null) {
          enriched.startLine = block.startLine
          enriched.endLine = block.endLine
        }
      }
      results.push(enriched)
      continue
    }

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
    const ext = extname(entry.filePath)
    const block = getCachedSymbolBlock(read.snapshot, ext, entry.symbol)
    if (block !== null) {
      enriched.startLine = block.startLine
      enriched.endLine = block.endLine
      enriched.evidence.normalizedTokenSha = getCachedNormalizedTokenSha(
        read.snapshot,
        ext,
        entry.symbol,
        block
      )
    }
    results.push(enriched)
  }
  return results
}

function findMovedSymbolCandidates(
  snapshot: ContainedFileSnapshot,
  ext: string,
  entry: MemoryEvidence,
  sourceQuote: string | undefined
): string[] {
  if (!entry.symbol || !isOutlineSourceExtension(ext)) return []
  if (!entry.normalizedTokenSha && !sourceQuote) return []

  const source = snapshot.bytes.toString('utf8')
  const outline = extractSymbolOutline(source, ext, { includeUnexported: true })
  const matches: string[] = []
  for (const candidate of outline) {
    if (candidate.name === entry.symbol) continue
    const block = getCachedSymbolBlock(snapshot, ext, candidate.name)
    if (block === null) continue
    if (entry.normalizedTokenSha) {
      const candidateSha = getCachedNormalizedTokenSha(snapshot, ext, candidate.name, block)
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

        const ext = extname(entry.filePath)
        const block = getCachedSymbolBlock(read.snapshot, ext, entry.symbol)
        if (block !== null) {
          if (entry.snippetSha256) {
            const rawSha = createHash('sha256').update(block.text, 'utf8').digest('hex')
            if (rawSha === entry.snippetSha256) {
              continue
            }
          }
          if (entry.normalizedTokenSha) {
            const normSha = getCachedNormalizedTokenSha(read.snapshot, ext, entry.symbol, block)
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
        const movedCandidates = findMovedSymbolCandidates(
          read.snapshot,
          ext,
          entry,
          record.sourceQuote
        )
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

function applyDriftMetadataOnly(
  record: MemoryRecord,
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): MemoryRecord {
  const outcome = verifications.get(recordIdentity(record))
  if (!outcome) return record
  const next: MemoryRecord = { ...record, driftState: outcome.driftState }
  if (outcome.driftDetail) next.driftDetail = outcome.driftDetail
  if (outcome.resolvedFilePath) next.resolvedFilePath = outcome.resolvedFilePath
  if (outcome.resolvedSymbol) next.resolvedSymbol = outcome.resolvedSymbol
  return next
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

export type {
  EnrichedEvidenceMetadata,
  MemoryEvidenceVerification,
  NormalizedTokenOptions,
  ParsedEvidenceSpec
}
export {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  applyStaleAnnotation,
  assertSymbolBlockExists,
  buildBannerMap,
  computeNormalizedTokenSha,
  computeTokenJaccard,
  enrichEvidenceMetadata,
  extractNormalizedTokens,
  isWithinCanonicalRoot,
  MOVED_TOKEN_JACCARD_THRESHOLD,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  parseEvidencePathSpec,
  readWorkspaceGitBranch,
  recordIdentity,
  resolveEvidenceFiles,
  verifyMemoryEvidence
}
