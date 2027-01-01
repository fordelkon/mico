import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import {
  MAX_MEMORY_EVIDENCE_PATH_CHARS,
  MAX_MEMORY_EVIDENCE_SYMBOL_CHARS,
  type MemoryEvidence
} from '@mico/protocol'
import { extractSymbolOutline, isOutlineSourceExtension } from '../../../workspace/outline'
import {
  type ContainedFileErrorKind,
  cachedSnapshot,
  getCachedNormalizedTokenSha,
  getCachedSymbolBlock,
  openEvidenceWorkspace,
  readWorkspaceGitBranch
} from './filesystem'

const MAX_REPORTED_SYMBOLS = 12

interface ParsedEvidenceSpec {
  rawPath: string
  symbol?: string
}

interface EnrichedEvidenceMetadata {
  evidence: MemoryEvidence
  startLine?: number
  endLine?: number
  mtimeMs?: number
  size?: number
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

function throwMissingSymbol(text: string, ext: string, filePath: string, symbol: string): never {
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
  const workspace = await openEvidenceWorkspace(cwd)
  if (!workspace) {
    throw new Error('Cannot bind evidencePaths without an active project workspace.')
  }
  const gitBranch = computeHashes
    ? await readWorkspaceGitBranch(workspace.canonicalRoot)
    : undefined
  const seen = new Set<string>()
  const entries: MemoryEvidence[] = []

  for (const rawSpec of evidencePaths) {
    signal.throwIfAborted()
    const { rawPath, symbol } = parseEvidencePathSpec(rawSpec)
    const resolved = await workspace.resolveFile(rawPath)
    if (resolved.kind !== 'ok') throwContainedFileError(rawSpec, resolved.kind)
    const filePath = resolved.relativePath
    if (!filePath || filePath.length > MAX_MEMORY_EVIDENCE_PATH_CHARS) {
      throw new Error(`Evidence path "${rawSpec}" must point to a file inside the workspace.`)
    }
    const dedupKey = symbol ? `${filePath}#${symbol}` : filePath
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    if (!computeHashes && !symbol) continue

    const read = await workspace.readSnapshot(resolved)
    if (read.kind !== 'ok') throwContainedFileError(rawSpec, read.kind)

    const entry: MemoryEvidence = { filePath, sha256: read.snapshot.sha256 }
    if (symbol) {
      const ext = extname(resolved.canonicalTarget)
      const block = getCachedSymbolBlock(read.snapshot, ext, symbol)
      if (block === null) {
        throwMissingSymbol(read.snapshot.bytes.toString('utf8'), ext, filePath, symbol)
      }
      if (!computeHashes) continue
      entry.symbol = symbol
      entry.snippetSha256 = createHash('sha256').update(block.text, 'utf8').digest('hex')
      entry.normalizedTokenSha = getCachedNormalizedTokenSha(read.snapshot, ext, symbol, block)
    }
    if (gitBranch) entry.gitBranch = gitBranch
    entries.push(entry)
  }
  return entries
}

/** Attach file stats and cached line bounds without modifying the original evidence. */
async function enrichEvidenceMetadata(
  entries: readonly MemoryEvidence[],
  cwd: string | null | undefined
): Promise<EnrichedEvidenceMetadata[]> {
  if (!entries.length) return []
  const workspace = await openEvidenceWorkspace(cwd).catch(() => undefined)
  if (!workspace) return entries.map((evidence) => ({ evidence }))

  const results: EnrichedEvidenceMetadata[] = []
  for (const entry of entries) {
    const file = await workspace.resolveFile(entry.filePath)
    if (file.kind !== 'ok') {
      results.push({ evidence: entry })
      continue
    }
    const enriched: EnrichedEvidenceMetadata = {
      evidence: entry,
      mtimeMs: file.mtimeMs,
      size: file.size
    }
    results.push(enriched)
    if (!entry.symbol) continue

    const snapshot = cachedSnapshot(file)
    if (!snapshot || snapshot.sha256 !== entry.sha256) continue
    const ext = extname(entry.filePath)
    const block = getCachedSymbolBlock(snapshot, ext, entry.symbol)
    if (!block) continue
    enriched.startLine = block.startLine
    enriched.endLine = block.endLine
  }
  return results
}

export type { EnrichedEvidenceMetadata }
export { enrichEvidenceMetadata, resolveEvidenceFiles }
