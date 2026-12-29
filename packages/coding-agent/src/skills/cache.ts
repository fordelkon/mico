import { lstat, realpath, stat } from 'node:fs/promises'
import type {
  SkillCollision,
  SkillLintWarning,
  SkillSource,
  SkillTrustFinding,
  SkillTrustGrade
} from '@mico/protocol'
import { toStatIdentity, type SkillFileStatIdentity } from './files'
import type { SkillMetadata } from './types'

const MAX_STAT_CACHE_ENTRIES = 2_048
const MAX_STAT_CACHE_DOCUMENT_BYTES = 16 * 1024 * 1024

interface SkillSnapshotCacheStats {
  readonly entries: number
  readonly hits: number
  readonly misses: number
  readonly cachedDocumentBytes: number
}

interface CachedSkillParse {
  readonly folderName: string
  readonly identity: SkillFileStatIdentity
  readonly contentHash: string
  readonly name: string
  readonly description: string
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly trustGrade: SkillTrustGrade
  readonly trustFindings: readonly SkillTrustFinding[]
  readonly trustRejectMessages: readonly string[]
  readonly lintWarnings: readonly SkillLintWarning[]
  readonly parserWarnings: readonly string[]
  readonly bodyOffset: number
  readonly bodyLines: number
  readonly formattedFullDocumentBytes: number
  pinnedDocument?: string
  pinnedDocumentBytes: number
}

type MutableSkillMetadata = {
  id: string
  name: string
  description: string
  source: SkillSource
  baseDirectory: string
  disableModelInvocation: boolean
  userInvocable: boolean
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  trustGrade: SkillTrustGrade
  trustFindings?: readonly SkillTrustFinding[]
  lintWarnings?: readonly SkillLintWarning[]
  collisions?: readonly SkillCollision[]
  bodyLines: number
  canonicalPath: string
  contentHash: string
  statIdentity: SkillFileStatIdentity
}

const statGateCache = new Map<string, CachedSkillParse>()
const clearHooks = new Set<() => void>()
let statCacheHits = 0
let statCacheMisses = 0
let statCacheDocumentBytes = 0

function registerSkillCacheClearHook(hook: () => void): void {
  clearHooks.add(hook)
}

function clearSkillSnapshotCache(): void {
  statGateCache.clear()
  statCacheHits = 0
  statCacheMisses = 0
  statCacheDocumentBytes = 0
  for (const hook of clearHooks) {
    hook()
  }
}

function getSkillSnapshotCacheStats(): SkillSnapshotCacheStats {
  return {
    entries: statGateCache.size,
    hits: statCacheHits,
    misses: statCacheMisses,
    cachedDocumentBytes: statCacheDocumentBytes
  }
}

function sameStatIdentity(a: SkillFileStatIdentity, b: SkillFileStatIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size
  )
}

function recordStatGateMiss(): void {
  statCacheMisses += 1
}

/**
 * Validates a cached parse against live stat metadata and canonical path identity.
 * Throws if the lexical target re-pointed while reading (TOCTOU guard).
 */
async function lookupStatGateCache(
  canonicalDocument: string,
  folderName: string,
  lexicalPath: string,
  lazyBody: boolean
): Promise<CachedSkillParse | undefined> {
  const candidate = statGateCache.get(canonicalDocument)
  if (!candidate || candidate.folderName !== folderName) return undefined
  if (!lazyBody && candidate.pinnedDocument === undefined) return undefined

  const lexicalStat = await lstat(lexicalPath, { bigint: true })
  if (lexicalStat.isFile()) {
    if (!sameStatIdentity(candidate.identity, toStatIdentity(lexicalStat))) {
      return undefined
    }
    statCacheHits += 1
    return candidate
  }

  const currentStat = await stat(canonicalDocument, { bigint: true })
  if (!currentStat.isFile()) return undefined
  const currentIdentity = toStatIdentity(currentStat)
  if (!sameStatIdentity(candidate.identity, currentIdentity)) {
    return undefined
  }
  // Re-check symlink lexical target resolves to the same canonical path to preserve TOCTOU guard.
  if ((await realpath(lexicalPath)) !== canonicalDocument) {
    throw new Error('Skill resource path changed while reading. Retry in a new turn.')
  }
  statCacheHits += 1
  return candidate
}

function setStatGateEntry(canonicalDocument: string, entry: CachedSkillParse): void {
  const existing = statGateCache.get(canonicalDocument)
  if (existing) {
    statCacheDocumentBytes -= existing.pinnedDocumentBytes
    statGateCache.delete(canonicalDocument)
  }
  statGateCache.set(canonicalDocument, entry)
  statCacheDocumentBytes += entry.pinnedDocumentBytes

  while (statGateCache.size > MAX_STAT_CACHE_ENTRIES) {
    const oldestKey = statGateCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = statGateCache.get(oldestKey)
    if (oldest) statCacheDocumentBytes -= oldest.pinnedDocumentBytes
    statGateCache.delete(oldestKey)
  }

  if (statCacheDocumentBytes > MAX_STAT_CACHE_DOCUMENT_BYTES) {
    for (const cached of statGateCache.values()) {
      if (statCacheDocumentBytes <= MAX_STAT_CACHE_DOCUMENT_BYTES) break
      if (cached.pinnedDocumentBytes > 0) {
        statCacheDocumentBytes -= cached.pinnedDocumentBytes
        cached.pinnedDocument = undefined
        cached.pinnedDocumentBytes = 0
      }
    }
  }
}

function buildSkillMetadata(
  source: SkillSource,
  baseDirectory: string,
  canonicalDocument: string,
  parsed: CachedSkillParse,
  collisions?: readonly SkillCollision[]
): SkillMetadata {
  const metadata: MutableSkillMetadata = {
    id: `${source}:${parsed.name}`,
    name: parsed.name,
    description: parsed.description,
    source,
    baseDirectory,
    disableModelInvocation: parsed.disableModelInvocation || parsed.trustGrade === 'REJECT',
    userInvocable: parsed.userInvocable,
    trustGrade: parsed.trustGrade,
    bodyLines: parsed.bodyLines,
    canonicalPath: canonicalDocument,
    contentHash: parsed.contentHash,
    statIdentity: parsed.identity
  }
  if (parsed.whenToUse !== undefined) metadata.whenToUse = parsed.whenToUse
  if (parsed.whenNotToUse !== undefined) metadata.whenNotToUse = parsed.whenNotToUse
  if (parsed.excludes !== undefined) metadata.excludes = parsed.excludes
  if (parsed.domain !== undefined) metadata.domain = parsed.domain
  if (parsed.tags !== undefined) metadata.tags = parsed.tags
  if (parsed.trustFindings.length > 0)
    metadata.trustFindings = Object.freeze([...parsed.trustFindings])
  if (parsed.lintWarnings.length > 0)
    metadata.lintWarnings = Object.freeze([...parsed.lintWarnings])
  if (collisions && collisions.length > 0) metadata.collisions = Object.freeze([...collisions])
  return Object.freeze(metadata)
}

export {
  buildSkillMetadata,
  clearSkillSnapshotCache,
  getSkillSnapshotCacheStats,
  lookupStatGateCache,
  recordStatGateMiss,
  registerSkillCacheClearHook,
  sameStatIdentity,
  setStatGateEntry
}
export type { CachedSkillParse, SkillSnapshotCacheStats }
