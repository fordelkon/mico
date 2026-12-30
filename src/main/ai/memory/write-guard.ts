import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import type {
  MemoryForgetInput,
  MemoryRecord,
  MemoryRememberInput
} from '@mico/coding-agent/knowledge'
import type { MemoryScope } from '@mico/protocol'
import {
  MAX_RECALLED_TOPICS,
  type MemoryItem,
  type MemorySettings
} from '@shared/ipc/schemas/memory'
import { type MemoryEvidenceVerification, recordIdentity } from './evidence'
import type { EntryHeadRow } from './rows'
import { assertSafeMemoryWrite } from './safety'
import {
  MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE,
  type MemoryEvidence,
  type MemoryTaintLevel
} from './schema'

export const NO_PROJECT_WORKSPACE = '(no project workspace)'
export const RECALL_SETTINGS_META_KEY = 'recall_settings'

export type RecallSettings = MemorySettings

export const DEFAULT_RECALL_SETTINGS: RecallSettings = {
  automatic: true,
  project: true,
  fileReminders: true,
  topics: MAX_RECALLED_TOPICS
}

export interface BoundScope {
  scope: MemoryScope
  projectId: string
}

export interface BoundScopes {
  user: BoundScope
  project: BoundScope | undefined
  scopes: BoundScope[]
  select: (scope: MemoryScope) => BoundScope
}

export interface SnapshotVisibility {
  pinnedCommitSeq: number
  latestOwnCommit?: ReadonlyMap<string, number>
}

export interface WriteAuthority {
  actor: 'user' | 'assistant'
  sessionId?: string
  sourceEventSeq?: number
  taintLevel: MemoryTaintLevel
  cwd?: string | null
}

export interface StampedProvenance {
  sourceKind: 'user' | 'assistant'
  sessionId: string | null
  eventSeq: number | undefined
  taintLevel: MemoryTaintLevel
}

export function bindMemoryScopes(projectId?: string | null): BoundScopes {
  if (
    projectId !== undefined &&
    projectId !== null &&
    (!projectId.trim() || projectId.length > 512)
  )
    throw new Error(
      'The memory project identity is invalid. Select a registered project and retry.'
    )
  const user: BoundScope = { scope: 'user', projectId: '' }
  const project: BoundScope | undefined = projectId ? { scope: 'project', projectId } : undefined
  const scopes = project ? [project, user] : [user]
  const select = (scope: MemoryScope): BoundScope => {
    if (scope === 'user') return user
    if (!project)
      throw new Error('Project memory is unavailable here. Select a registered project and retry.')
    return project
  }
  return { user, project, scopes, select }
}

export function computeRejectedFingerprint(summary: string, content: string): string {
  const normalized = `${summary}\n${content}`
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function computeContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function validateSourceQuoteMatch(
  sourceText: string | undefined,
  quote: string
): string | null {
  return sourceText?.includes(quote)
    ? null
    : 'The memory source quote must match the current user message exactly. Omit it if no exact excerpt applies.'
}

export function assertWriteAuthorityAllowed(
  remembered: MemoryRememberInput,
  taintLevel: MemoryTaintLevel
): void {
  assertSafeMemoryWrite(remembered)
  if (taintLevel === 'untrusted_context' && remembered.enforcement === 'hard_guardrail') {
    throw new Error(
      'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
    )
  }
}

export function assertMutationPreconditions(params: {
  existing: EntryHeadRow | undefined
  deleted: boolean
  scope: BoundScope
  input: MemoryRememberInput | MemoryForgetInput
  activeCount?: number
}): void {
  const { existing, deleted, scope, input, activeCount } = params
  if (
    !existing &&
    !deleted &&
    activeCount !== undefined &&
    activeCount >= MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE
  ) {
    throw new Error(
      `This memory scope has reached its ${MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE}-record active limit. Update or forget an existing key instead.`
    )
  }

  const revision = existing?.current_revision ?? 0
  const isExistingDeleted = existing?.status === 'deleted'
  if ((input.expectedRevision ?? 0) !== revision || (deleted && isExistingDeleted)) {
    if (isExistingDeleted) {
      throw new Error(
        `Memory "${input.key}" was deleted (current revision ${revision}). Only recreate it when explicitly requested by the user, using expectedRevision ${revision}.`
      )
    }
    throw new Error(
      `Memory "${input.key}" changed (current revision ${revision}). Search again and retry with its revision.`
    )
  }
  if (deleted && !existing) {
    throw new Error(
      `Memory "${input.key}" was not found in ${scope.scope} memory. Check the key and scope with SearchMemory.`
    )
  }
  if (revision === Number.MAX_SAFE_INTEGER) {
    throw new Error('This memory reached its revision limit. Use a new memory key.')
  }
}

export function assertTombstoneAllowsRecreate(
  rejectedFingerprint: string | null,
  remembered: MemoryRememberInput
): void {
  if (!rejectedFingerprint) return
  const incomingFingerprint = computeRejectedFingerprint(remembered.summary, remembered.content)
  if (rejectedFingerprint === incomingFingerprint && remembered.verificationState !== 'verified') {
    throw new Error(
      `Memory "${remembered.key}" matches a previously forgotten conclusion. Update the summary or content, or pass verificationState: "verified" after verifying it is still valid.`
    )
  }
}

/**
 * Authoritative provenance & taint stamping: agent contexts always stamp
 * `sourceKind: 'assistant'` and cannot spoof `sourceKind: 'user'`.
 */
export function stampWriteProvenance(
  remembered: MemoryRememberInput,
  authority: WriteAuthority
): StampedProvenance {
  const sourceKind: 'user' | 'assistant' = authority.actor === 'user' ? 'user' : 'assistant'
  const sessionId =
    authority.actor === 'user'
      ? (remembered.provenance?.sourceSessionId ?? null)
      : (authority.sessionId ?? null)
  const eventSeq =
    authority.actor === 'user' ? remembered.provenance?.sourceEventSeq : authority.sourceEventSeq
  const taintLevel: MemoryTaintLevel =
    authority.actor === 'user' ? (remembered.taintLevel ?? 'clean') : authority.taintLevel
  return { sourceKind, sessionId, eventSeq, taintLevel }
}

export function normalizePosixEvidencePath(rawPath: string): string | null {
  const normalizedSlashes = rawPath.trim().replaceAll('\\', '/')
  if (!normalizedSlashes) return null
  const normalized = posix.normalize(normalizedSlashes).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

export async function normalizeLookupFilePath(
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
  if (
    lexicalRel &&
    !lexicalRel.startsWith(`..${sep}`) &&
    !lexicalRel.startsWith('../') &&
    !lexicalRel.startsWith('..\\') &&
    lexicalRel !== '..' &&
    !isAbsolute(lexicalRel)
  ) {
    return normalizePosixEvidencePath(lexicalRel.split(sep).join('/'))
  }
  // Handle macOS /var -> /private/var symlink prefixes via canonical realpath comparison.
  try {
    const canonicalRoot = await realpath(lexicalRoot)
    const canonicalCandidate = await realpath(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (
      canonicalRel &&
      !canonicalRel.startsWith(`..${sep}`) &&
      !canonicalRel.startsWith('../') &&
      !canonicalRel.startsWith('..\\') &&
      canonicalRel !== '..' &&
      !isAbsolute(canonicalRel)
    ) {
      return normalizePosixEvidencePath(canonicalRel.split(sep).join('/'))
    }
  } catch {
    return null
  }
  return null
}

export function evidenceView(ev: MemoryEvidence): NonNullable<MemoryItem['evidence']>[number] {
  const view: NonNullable<MemoryItem['evidence']>[number] = {
    filePath: ev.filePath,
    sha256: ev.sha256
  }
  if (ev.symbol !== undefined) view.symbol = ev.symbol
  if (ev.gitBranch !== undefined) view.gitBranch = ev.gitBranch
  return view
}

export function toMemoryItem(record: MemoryRecord): MemoryItem {
  const item: MemoryItem = {
    key: record.key,
    scope: record.scope,
    summary: record.summary,
    content: record.content,
    category: record.category,
    revision: record.revision,
    updatedAt: record.updatedAt
  }
  if (record.createdAt !== undefined) item.createdAt = record.createdAt
  if (record.lastVerifiedAt !== undefined) item.lastVerifiedAt = record.lastVerifiedAt
  if (record.knowledgeClass !== undefined) item.knowledgeClass = record.knowledgeClass
  if (record.enforcement !== undefined) item.enforcement = record.enforcement
  if (record.pinned !== undefined) item.pinned = record.pinned
  if (record.conditions !== undefined) item.conditions = record.conditions
  if (record.exceptions !== undefined) item.exceptions = record.exceptions
  if (record.sourceQuote !== undefined) item.sourceQuote = record.sourceQuote
  if (record.taintLevel !== undefined) item.taintLevel = record.taintLevel
  if (record.evidence !== undefined) item.evidence = record.evidence.map(evidenceView)
  if (record.provenance !== undefined) item.provenance = record.provenance
  if (record.verificationState !== undefined) item.verificationState = record.verificationState
  if (record.driftState !== undefined) item.driftState = record.driftState
  if (record.driftDetail !== undefined) item.driftDetail = record.driftDetail
  if (record.resolvedFilePath !== undefined) item.resolvedFilePath = record.resolvedFilePath
  if (record.resolvedSymbol !== undefined) item.resolvedSymbol = record.resolvedSymbol
  return item
}

export function applyDriftMetadataOnly(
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

export function buildBannerMap(
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): Map<string, string> {
  const banners = new Map<string, string>()
  for (const [id, outcome] of verifications) {
    if (outcome.banner) banners.set(id, outcome.banner)
  }
  return banners
}
