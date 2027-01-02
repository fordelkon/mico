import {
  applyEvidenceVerification,
  type BoundScope,
  bindMemoryScopes,
  verifyMemoryEvidence,
  type WriteAuthority
} from '@mico/coding-agent/knowledge'
import {
  MAX_MEMORY_CONTENT_BYTES,
  type MemoryReceipt,
  type MemoryRememberInput,
  type MemoryScope
} from '@mico/protocol'
import { MemoryRememberInputSchema } from '@mico/protocol/schemas'
import {
  MemoryPreviewSchema,
  type MemoryRequest,
  MemoryRequestSchema,
  type MemoryResult
} from '@shared/ipc/schemas/memory'
import { packMemoryRecall } from '../recall/pack'
import type { MemoryVersionRecord } from '../contracts/schema'
import type { CommittedMutation, MemoryMutationCommand } from '../store/mutations'
import { MAX_SIBLING_SWEEP_KEYS, type MemoryRepository } from '../store/repository'
import { toMemoryDriftResult, toMemoryItem, toMemoryVersionView } from './mappers'

interface ManageDispatcherDeps {
  initialize: () => Promise<void>
  enqueueWrite: <T>(operation: () => Promise<T>) => Promise<T>
  repository: MemoryRepository
  mutate: (
    scope: BoundScope,
    command: MemoryMutationCommand,
    authority: WriteAuthority,
    signal?: AbortSignal
  ) => Promise<CommittedMutation>
  getVersionHistory: (
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string
  ) => Promise<MemoryVersionRecord[]>
  rollback: (
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string,
    targetRevision: number,
    expectedRevision?: number
  ) => Promise<MemoryReceipt>
}

export async function dispatchMemoryManage(
  deps: ManageDispatcherDeps,
  rawRequest: MemoryRequest,
  cwd?: string
): Promise<MemoryResult> {
  const request = MemoryRequestSchema.parse(rawRequest)
  const { projectId } = request
  const { user, project, scopes, select } = bindMemoryScopes(projectId)

  if (request.action === 'configure') {
    await deps.enqueueWrite(async () => {
      await deps.initialize()
      deps.repository.writeSettingsSync(request.settings)
    })
    return { kind: 'settings', settings: deps.repository.readSettingsSync() }
  }

  if (request.action === 'preview') {
    await deps.initialize()
    const settings = deps.repository.readSettingsSync()
    if (!settings.automatic) return { kind: 'preview', settings, preview: [] }
    const { summaries } = await packMemoryRecall({
      repository: deps.repository,
      scopes: settings.project ? scopes : [user],
      visibility: { pinnedCommitSeq: deps.repository.currentCommitSeq() },
      requestText: request.query,
      cwd,
      taskPhase: request.taskPhase,
      topics: settings.topics
    })
    const items = summaries.map(({ projectId: _projectId, ...item }) => item)
    return {
      kind: 'preview',
      settings,
      preview: MemoryPreviewSchema.parse(items)
    }
  }

  if (request.action === 'save') {
    const {
      key,
      scope,
      summary,
      content,
      category,
      expectedRevision,
      knowledgeClass,
      enforcement,
      pinned,
      conditions,
      exceptions,
      sourceQuote,
      verificationState
    } = request
    if (!content.trim() || Buffer.byteLength(content) > MAX_MEMORY_CONTENT_BYTES)
      throw new Error('Enter memory content between 1 byte and 4 KiB.')
    await deps.initialize()
    const previous = expectedRevision
      ? deps.repository.queryRecords([select(scope)], 'current').find((item) => item.key === key)
      : undefined
    if (expectedRevision && !previous)
      throw new Error('This memory was removed. Refresh the list and choose another memory.')

    const rememberPayload: MemoryRememberInput = {
      key,
      scope,
      summary,
      content,
      category,
      expectedRevision,
      provenance: { sourceKind: 'user' },
      verificationState: verificationState ?? previous?.verificationState ?? 'unverified'
    }
    const resolvedKnowledgeClass =
      knowledgeClass === undefined ? previous?.knowledgeClass : knowledgeClass
    if (resolvedKnowledgeClass != null) {
      rememberPayload.knowledgeClass = resolvedKnowledgeClass
    }
    const resolvedEnforcement = enforcement === undefined ? previous?.enforcement : enforcement
    if (resolvedEnforcement != null) {
      rememberPayload.enforcement = resolvedEnforcement
    }
    const resolvedPinned = pinned ?? previous?.pinned
    if (resolvedPinned !== undefined) {
      rememberPayload.pinned = resolvedPinned
    }
    const resolvedConditions = conditions ?? previous?.conditions
    if (resolvedConditions && resolvedConditions.length > 0) {
      rememberPayload.conditions = resolvedConditions
    }
    const resolvedExceptions = exceptions ?? previous?.exceptions
    if (resolvedExceptions && resolvedExceptions.length > 0) {
      rememberPayload.exceptions = resolvedExceptions
    }
    const resolvedSourceQuote =
      sourceQuote === undefined
        ? previous?.sourceQuote
        : sourceQuote && sourceQuote.trim()
          ? sourceQuote.trim()
          : undefined
    if (resolvedSourceQuote !== undefined) {
      rememberPayload.sourceQuote = resolvedSourceQuote
    }
    // An edit is user-authored, but an unchanged citation still refers to the original turn.
    if (previous?.provenance && resolvedSourceQuote === previous.sourceQuote) {
      rememberPayload.provenance = { ...previous.provenance, sourceKind: 'user' }
    }
    if (previous?.evidence && previous.evidence.length > 0) {
      rememberPayload.evidence = previous.evidence
    }

    const parsed = MemoryRememberInputSchema.parse(rememberPayload)
    await deps.mutate(
      select(scope),
      { deleted: false, input: parsed },
      { actor: 'user', taintLevel: 'clean', cwd },
      undefined
    )
    const savedRecord = deps.repository
      .queryRecords([select(scope)], 'current')
      .find((item) => item.key === key)
    if (!savedRecord) throw new Error('Saved memory could not be loaded.')
    return {
      kind: 'saved',
      settings: deps.repository.readSettingsSync(),
      record: toMemoryItem(savedRecord)
    }
  }

  if (request.action === 'forget') {
    const { key, scope, expectedRevision } = request
    const { receipt } = await deps.mutate(
      select(scope),
      { deleted: true, input: { key, scope, expectedRevision } },
      { actor: 'user', taintLevel: 'clean', cwd },
      undefined
    )
    const result: Extract<MemoryResult, { kind: 'forgotten' }> = {
      kind: 'forgotten',
      settings: deps.repository.readSettingsSync(),
      scope: receipt.scope,
      key: receipt.key,
      revision: receipt.revision
    }
    if (receipt.relatedActiveKeys?.length) {
      result.relatedActiveKeys = receipt.relatedActiveKeys.slice(0, MAX_SIBLING_SWEEP_KEYS)
    }
    return result
  }

  if (request.action === 'history') {
    const history = await deps.getVersionHistory(request.scope, projectId, request.key)
    const newestFirst = [...history].reverse()
    const currentRevision = newestFirst[0]?.revision ?? 0
    const versions = newestFirst.slice(0, request.limit).map(toMemoryVersionView)
    return {
      kind: 'history',
      scope: request.scope,
      key: request.key,
      currentRevision,
      versions
    }
  }

  if (request.action === 'rollback') {
    await deps.rollback(
      request.scope,
      projectId,
      request.key,
      request.targetRevision,
      request.expectedRevision
    )
    const restored = deps.repository
      .queryRecords([select(request.scope)], 'current')
      .find((item) => item.key === request.key)
    if (!restored) throw new Error('Restored memory could not be loaded.')
    return {
      kind: 'rolled-back',
      settings: deps.repository.readSettingsSync(),
      record: toMemoryItem(restored),
      targetRevision: request.targetRevision
    }
  }

  if (request.action === 'verify') {
    await deps.initialize()
    const allActive = deps.repository.queryRecords(scopes, 'current')
    const targetKeys = new Set(request.targets.map((item) => `${item.scope}:${item.key}`))
    const matched = allActive.filter((record) => targetKeys.has(`${record.scope}:${record.key}`))
    const verifications = await verifyMemoryEvidence(matched, cwd)
    const results = matched.map((record) =>
      toMemoryDriftResult(applyEvidenceVerification(record, verifications))
    )
    return { kind: 'verified', results }
  }

  // action === 'list'
  await deps.initialize()
  const userCount = deps.repository.countActiveInScopes([user])
  const projectCount = project ? deps.repository.countActiveInScopes([project]) : 0
  const targetScopes = request.scope ? [select(request.scope)] : scopes
  const allRecords = deps.repository.queryRecords(targetScopes, 'current')
  const searchLower = request.search?.trim().toLowerCase() ?? ''

  const filtered = allRecords.filter((record) => {
    if (request.category && record.category !== request.category) return false
    if (request.knowledgeClass && record.knowledgeClass !== request.knowledgeClass) return false
    if (request.verificationState && record.verificationState !== request.verificationState)
      return false
    if (request.pinnedOnly && !record.pinned) return false
    if (searchLower) {
      const hay = `${record.key} ${record.summary} ${record.content}`.toLowerCase()
      if (!hay.includes(searchLower)) return false
    }
    return true
  })

  // Sort pinned guardrails first within each scope, then newest first.
  filtered.sort((left, right) => {
    if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1
    if (left.scope !== right.scope) return left.scope === 'project' ? -1 : 1
    return right.updatedAt - left.updatedAt || left.key.localeCompare(right.key, 'en')
  })

  const totalCount = filtered.length
  const pageRecords = filtered.slice(request.offset, request.offset + request.limit)
  const hydrated =
    request.verifyDrift && pageRecords.length > 0
      ? await verifyMemoryEvidence(pageRecords, cwd).then((verifications) =>
          pageRecords.map((record) => applyEvidenceVerification(record, verifications))
        )
      : pageRecords

  return {
    kind: 'page',
    settings: deps.repository.readSettingsSync(),
    records: hydrated.map(toMemoryItem),
    totalCount,
    scopeCounts: { user: userCount, project: projectCount },
    offset: request.offset,
    limit: request.limit,
    hasMore: request.offset + hydrated.length < totalCount
  }
}
