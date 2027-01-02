/**
 * Pure memory write-governance, safety scanning, scope binding, and optimistic-concurrency checks.
 *
 * Architectural rationale:
 * - Delegates single-layer decoding (`buildDecodedSafetyView`) and structured
 *   secret detection (`hasStructuredSecretMaterial`) to `../../governance/security/` instead
 *   of duplicating decoders or pattern tables, while layering protocol-level
 *   prompt-injection and shell-exfiltration checks (`assertSafeKnowledgeText`).
 * - Blocks both `enforcement: 'hard_guardrail'` and `pinned: true` from
 *   `untrusted_context` so untrusted content cannot escalate into Slot 0.
 */
import { createHash } from 'node:crypto'
import {
  assertSafeKnowledgeText,
  type MemoryDriftState,
  type MemoryForgetInput,
  type MemoryRememberInput,
  type MemoryScope,
  type MemorySourceKind,
  type MemoryTaintLevel,
  resolveKnowledgeDefaults
} from '@mico/protocol'
import { hasStructuredSecretMaterial } from '../../governance/security/secret-redactor'
import { buildDecodedSafetyView } from '../../governance/security/secret-safety-view'

const NO_PROJECT_WORKSPACE = '(no project workspace)'
const MAX_ACTIVE_RECORDS_PER_SCOPE = 10_000

interface BoundScope {
  scope: MemoryScope
  projectId: string
}

interface BoundScopes {
  user: BoundScope
  project: BoundScope | undefined
  scopes: BoundScope[]
  select: (scope: MemoryScope) => BoundScope
}

interface WriteAuthority {
  actor: MemorySourceKind
  sessionId?: string
  sourceEventSeq?: number
  taintLevel: MemoryTaintLevel
  cwd?: string | null
}

interface StampedProvenance {
  sourceKind: MemorySourceKind
  sessionId: string | null
  eventSeq: number | undefined
  taintLevel: MemoryTaintLevel
}

interface ExistingEntryPrecondition {
  currentRevision: number
  status: 'active' | 'deleted'
}

/**
 * Rejects hidden control characters, prompt injections, shell exfiltration pipes,
 * and structured secret material across both raw and single-layer decoded fields.
 */
function assertSafeMemoryWrite(
  input: Pick<
    MemoryRememberInput,
    'key' | 'summary' | 'content' | 'conditions' | 'exceptions' | 'sourceQuote'
  >
): void {
  const fields: string[] = [input.key, input.summary, input.content]
  if (input.conditions?.length) fields.push(...input.conditions)
  if (input.exceptions?.length) fields.push(...input.exceptions)
  if (input.sourceQuote) fields.push(input.sourceQuote)

  assertSafeKnowledgeText(fields, 'Memory write blocked')

  const views = fields.map(buildDecodedSafetyView)
  if (views.some((view) => view.hasHiddenControlChars)) {
    throw new Error(
      'Memory write blocked: Detected hidden zero-width or bidirectional control characters. Remove invisible formatting and try again.'
    )
  }

  const decodedTexts = views.map((view) => view.text.normalize('NFKC'))
  assertSafeKnowledgeText(decodedTexts, 'Memory write blocked')

  for (let index = 0; index < fields.length; index += 1) {
    if (hasStructuredSecretMaterial(fields[index], decodedTexts[index])) {
      throw new Error(
        'Memory write blocked: Detected credential or secret material. Remove API keys, tokens or private keys before saving.'
      )
    }
  }
}

function bindMemoryScopes(projectId?: string | null): BoundScopes {
  if (
    projectId !== undefined &&
    projectId !== null &&
    (!projectId.trim() || projectId.length > 512)
  ) {
    throw new Error(
      'The memory project identity is invalid. Select a registered project and retry.'
    )
  }
  const user: BoundScope = { scope: 'user', projectId: '' }
  const project: BoundScope | undefined = projectId ? { scope: 'project', projectId } : undefined
  const scopes = project ? [project, user] : [user]
  const select = (scope: MemoryScope): BoundScope => {
    if (scope === 'user') return user
    if (!project) {
      throw new Error('Project memory is unavailable here. Select a registered project and retry.')
    }
    return project
  }
  return { user, project, scopes, select }
}

function computeContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function computeRejectedFingerprint(summary: string, content: string): string {
  const normalized = `${summary}\n${content}`
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function validateSourceQuoteMatch(sourceText: string | undefined, quote: string): string | null {
  return sourceText?.includes(quote)
    ? null
    : 'The memory source quote must match the current user message exactly. Omit it if no exact excerpt applies.'
}

function assertWriteAuthorityAllowed(
  remembered: MemoryRememberInput,
  taintLevel: MemoryTaintLevel
): void {
  assertSafeMemoryWrite(remembered)
  resolveMemoryWritePolicy(remembered, taintLevel)
}

/** Check requested and inherited pins even if the current verification state suppresses recall. */
function resolveMemoryWritePolicy(
  remembered: Pick<MemoryRememberInput, 'category' | 'knowledgeClass' | 'enforcement' | 'pinned'>,
  taintLevel: MemoryTaintLevel,
  previousPinned = false
) {
  const { knowledgeClass, enforcement } = resolveKnowledgeDefaults(
    remembered.category,
    remembered.knowledgeClass,
    remembered.enforcement
  )
  const pinned = remembered.pinned ?? previousPinned
  if (taintLevel === 'untrusted_context') {
    if (enforcement === 'hard_guardrail') {
      throw new Error(
        'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
      )
    }
    if (pinned) {
      throw new Error('Memory write blocked: untrusted context cannot save pinned memories.')
    }
  }
  return { knowledgeClass, enforcement, pinned }
}

function assertMutationPreconditions(params: {
  existing: ExistingEntryPrecondition | undefined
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
    activeCount >= MAX_ACTIVE_RECORDS_PER_SCOPE
  ) {
    throw new Error(
      `This memory scope has reached its ${MAX_ACTIVE_RECORDS_PER_SCOPE}-record active limit. Update or forget an existing key instead.`
    )
  }

  const revision = existing?.currentRevision ?? 0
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

function assertTombstoneAllowsRecreate(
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
function stampWriteProvenance(
  remembered: MemoryRememberInput,
  authority: WriteAuthority
): StampedProvenance {
  const sourceKind: MemorySourceKind = authority.actor === 'user' ? 'user' : 'assistant'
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

interface TurnMemoryBinding {
  projectId?: string | null
  cwd?: string | null
  sessionId?: string | null
  /** Only the host can locate the original user event after the turn is admitted. */
  getSourceEventSeq?: () => number | undefined
  sourceText?: string
  taintLevel?: MemoryTaintLevel
  /** Dynamic per-call taint resolver so mid-turn untrusted ingestion immediately hardens writes. */
  getTaintLevel?: () => MemoryTaintLevel
  snapshotCommitSeq?: number
}

const driftPolicy = {
  unverified: { severity: 0, multiplier: 1, stale: false },
  fresh: { severity: 1, multiplier: 1, stale: false },
  moved: { severity: 2, multiplier: 1, stale: false },
  changed: { severity: 3, multiplier: 0.5, stale: true },
  unresolved: { severity: 4, multiplier: 0.5, stale: true },
  missing: { severity: 5, multiplier: 0.2, stale: true }
} satisfies Record<MemoryDriftState, { severity: number; multiplier: number; stale: boolean }>

function driftSeverity(state: MemoryDriftState): number {
  return driftPolicy[state].severity
}

function driftRankingMultiplier(state?: MemoryDriftState): number {
  return driftPolicy[state ?? 'unverified'].multiplier
}

function isStaleMemoryDrift(state?: MemoryDriftState): boolean {
  return driftPolicy[state ?? 'unverified'].stale
}

export type { BoundScope, TurnMemoryBinding, WriteAuthority }
export {
  assertMutationPreconditions,
  assertSafeMemoryWrite,
  assertTombstoneAllowsRecreate,
  assertWriteAuthorityAllowed,
  bindMemoryScopes,
  computeContentSha256,
  computeRejectedFingerprint,
  driftRankingMultiplier,
  driftSeverity,
  isStaleMemoryDrift,
  NO_PROJECT_WORKSPACE,
  resolveMemoryWritePolicy,
  stampWriteProvenance,
  validateSourceQuoteMatch
}
