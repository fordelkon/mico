import type { ApprovalGrant, SessionExecutionModes, SessionSummary } from '@mico/protocol'
import { getDesktopApi, useIpcEvent } from '@renderer/api'
import type {
  ListApprovalGrantsRequest,
  RevokeAllGrantsRequest
} from '@shared/ipc/schemas/approvals'
import type { SetSessionExecutionModesRequest } from '@shared/ipc/schemas/sessions'
import * as React from 'react'

const DEFAULT_SESSION_EXECUTION_MODES: Readonly<SessionExecutionModes> = Object.freeze({
  sandboxMode: 'workspace-write',
  approvalMode: 'ask'
})

const EMPTY_GRANTS: readonly ApprovalGrant[] = Object.freeze([])

type ApprovalGrantsSnapshot = {
  readonly grants: readonly ApprovalGrant[]
  readonly loading: boolean
  readonly loaded: boolean
  readonly error: string | null
}

const INITIAL_GRANTS_SNAPSHOT: ApprovalGrantsSnapshot = Object.freeze({
  grants: EMPTY_GRANTS,
  loading: false,
  loaded: false,
  error: null
})

const canonicalModePairs = new Map<string, Readonly<SessionExecutionModes>>()
const sessionModesMap = new Map<string, Readonly<SessionExecutionModes>>()
const sessionModeRevisions = new Map<string, number>()
const sessionModeListeners = new Map<string, Set<() => void>>()

const grantListeners = new Set<() => void>()
const inFlightGrantLoads = new Map<string, Promise<readonly ApprovalGrant[]>>()
let grantsSnapshot: ApprovalGrantsSnapshot = INITIAL_GRANTS_SNAPSHOT
let grantsEpoch = 0
let lastGrantsFilter: ListApprovalGrantsRequest | undefined

function canonicalModes(modes: SessionExecutionModes): Readonly<SessionExecutionModes> {
  const key = `${modes.sandboxMode}:${modes.approvalMode}`
  let cached = canonicalModePairs.get(key)
  if (!cached) {
    cached = Object.freeze({
      sandboxMode: modes.sandboxMode,
      approvalMode: modes.approvalMode
    })
    canonicalModePairs.set(key, cached)
  }
  return cached
}

function emitSessionModes(sessionId: string): void {
  const listeners = sessionModeListeners.get(sessionId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function emitGrants(): void {
  for (const listener of Array.from(grantListeners)) {
    if (grantListeners.has(listener)) {
      listener()
    }
  }
}

function subscribeSessionModes(
  sessionId: string | null | undefined,
  listener: () => void
): () => void {
  if (!sessionId) return () => undefined
  let listeners = sessionModeListeners.get(sessionId)
  if (!listeners) {
    listeners = new Set()
    sessionModeListeners.set(sessionId, listeners)
  }
  listeners.add(listener)

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = sessionModeListeners.get(sessionId)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        sessionModeListeners.delete(sessionId)
      }
    }
  }
}

function subscribeApprovalGrants(listener: () => void): () => void {
  grantListeners.add(listener)
  return () => {
    grantListeners.delete(listener)
  }
}

function areGrantsEqual(left: readonly ApprovalGrant[], right: readonly ApprovalGrant[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.id !== b.id ||
      a.scope !== b.scope ||
      a.matcherKind !== b.matcherKind ||
      a.matcherValue !== b.matcherValue ||
      a.schemaDigest !== b.schemaDigest ||
      a.createdAt !== b.createdAt ||
      a.expiresAt !== b.expiresAt ||
      a.sessionId !== b.sessionId ||
      a.workspaceId !== b.workspaceId ||
      a.revokedAt !== b.revokedAt
    ) {
      return false
    }
  }
  return true
}

function setGrantsSnapshot(next: ApprovalGrantsSnapshot): void {
  const stabilizedGrants = areGrantsEqual(grantsSnapshot.grants, next.grants)
    ? grantsSnapshot.grants
    : next.grants.length === 0
      ? EMPTY_GRANTS
      : next.grants
  if (
    grantsSnapshot.grants === stabilizedGrants &&
    grantsSnapshot.loading === next.loading &&
    grantsSnapshot.loaded === next.loaded &&
    grantsSnapshot.error === next.error
  ) {
    return
  }
  grantsSnapshot = Object.freeze({
    grants: stabilizedGrants,
    loading: next.loading,
    loaded: next.loaded,
    error: next.error
  })
  emitGrants()
}

function serializeGrantFilter(filter: ListApprovalGrantsRequest | undefined): string {
  if (!filter) return '{}'
  return JSON.stringify({
    includeExpired: filter.includeExpired ?? false,
    includeRevoked: filter.includeRevoked ?? false,
    projectId: filter.projectId ?? null,
    scope: filter.scope ?? null,
    sessionId: filter.sessionId ?? null
  })
}

function matchesRevokeFilter(
  grant: ApprovalGrant,
  filter: RevokeAllGrantsRequest | undefined
): boolean {
  if (!filter) return true
  if (filter.scope !== undefined && grant.scope !== filter.scope) return false
  if (filter.sessionId !== undefined && grant.sessionId !== filter.sessionId) return false
  if (filter.projectId !== undefined && grant.workspaceId !== filter.projectId) return false
  return true
}

/** Hydrates persisted session execution modes after `sessions.load` or `sessions.create`. */
function hydrateSessionModes(sessionId: string, modes: SessionExecutionModes): void {
  const normalized = canonicalModes(modes)
  const existing = sessionModesMap.get(sessionId)
  if (existing === normalized) return
  sessionModesMap.set(sessionId, normalized)
  emitSessionModes(sessionId)
}

/** Synchronously reads a session's execution modes (used by transport and external store hooks). */
function getSessionModes(
  sessionId: string | null | undefined,
  fallback: SessionExecutionModes = DEFAULT_SESSION_EXECUTION_MODES
): Readonly<SessionExecutionModes> {
  if (sessionId) {
    const stored = sessionModesMap.get(sessionId)
    if (stored) return stored
  }
  return canonicalModes(fallback)
}

/**
 * Optimistically updates session execution modes, persists them via
 * `sessions.setExecutionModes`, reconciles with the returned `SessionSummary`,
 * and rolls back on failure if no newer update superseded it.
 */
async function updateSessionModes(
  sessionId: string,
  patch: Partial<SessionExecutionModes>,
  fallback: SessionExecutionModes = DEFAULT_SESSION_EXECUTION_MODES
): Promise<SessionSummary> {
  if (patch.sandboxMode === undefined && patch.approvalMode === undefined) {
    throw new Error('Specify at least one execution mode to update.')
  }

  const previous = sessionModesMap.get(sessionId)
  const base = previous ?? fallback
  const optimistic = canonicalModes({
    sandboxMode: patch.sandboxMode ?? base.sandboxMode,
    approvalMode: patch.approvalMode ?? base.approvalMode
  })
  const revision = (sessionModeRevisions.get(sessionId) ?? 0) + 1
  sessionModeRevisions.set(sessionId, revision)
  sessionModesMap.set(sessionId, optimistic)
  emitSessionModes(sessionId)

  const rollback = (): void => {
    if (sessionModeRevisions.get(sessionId) !== revision) return
    if (previous !== undefined) {
      sessionModesMap.set(sessionId, previous)
    } else {
      sessionModesMap.delete(sessionId)
    }
    emitSessionModes(sessionId)
  }

  const setExecutionModesApi = getDesktopApi()?.sessions?.setExecutionModes
  if (!setExecutionModesApi) {
    rollback()
    throw new Error('Session execution mode controls are unavailable.')
  }

  const request: SetSessionExecutionModesRequest = { sessionId }
  if (patch.sandboxMode !== undefined) request.sandboxMode = patch.sandboxMode
  if (patch.approvalMode !== undefined) request.approvalMode = patch.approvalMode

  try {
    const summary = await setExecutionModesApi(request)
    if (sessionModeRevisions.get(sessionId) === revision) {
      const reconciled = canonicalModes({
        sandboxMode: summary.sandboxMode ?? optimistic.sandboxMode,
        approvalMode: summary.approvalMode ?? optimistic.approvalMode
      })
      if (sessionModesMap.get(sessionId) !== reconciled) {
        sessionModesMap.set(sessionId, reconciled)
        emitSessionModes(sessionId)
      }
    }
    return summary
  } catch (error) {
    rollback()
    throw error
  }
}

/** Removes cached session execution modes (for example when a session is deleted). */
function clearSessionModes(sessionId: string): void {
  sessionModeRevisions.delete(sessionId)
  if (sessionModesMap.delete(sessionId)) {
    emitSessionModes(sessionId)
  }
}

function useSessionModes(
  sessionId: string | null | undefined,
  fallback: SessionExecutionModes = DEFAULT_SESSION_EXECUTION_MODES
): Readonly<SessionExecutionModes> {
  const stableFallback = canonicalModes(fallback)
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeSessionModes(sessionId, listener),
    [sessionId]
  )
  const getSnapshot = React.useCallback(
    () => getSessionModes(sessionId, stableFallback),
    [sessionId, stableFallback]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Loads persisted SQLite approval grants with per-filter in-flight deduplication. */
function loadApprovalGrants(filter?: ListApprovalGrantsRequest): Promise<readonly ApprovalGrant[]> {
  lastGrantsFilter = filter
  const filterKey = serializeGrantFilter(filter)
  const existingRequest = inFlightGrantLoads.get(filterKey)
  if (existingRequest) return existingRequest

  const listGrantsApi = getDesktopApi()?.approvals?.listGrants
  if (!listGrantsApi) {
    setGrantsSnapshot({
      ...grantsSnapshot,
      loading: false,
      error: 'Approval grants are unavailable.'
    })
    return Promise.resolve(grantsSnapshot.grants)
  }

  const atEpoch = ++grantsEpoch
  setGrantsSnapshot({
    ...grantsSnapshot,
    loading: true,
    error: null
  })

  const request = listGrantsApi(filter)
    .then(
      (grants) => {
        if (grantsEpoch === atEpoch) {
          setGrantsSnapshot({
            grants,
            loading: false,
            loaded: true,
            error: null
          })
        }
        return grantsSnapshot.grants
      },
      () => {
        if (grantsEpoch === atEpoch) {
          setGrantsSnapshot({
            ...grantsSnapshot,
            loading: false,
            error: 'Could not load approval grants. Try again.'
          })
        }
        return grantsSnapshot.grants
      }
    )
    .finally(() => {
      if (inFlightGrantLoads.get(filterKey) === request) {
        inFlightGrantLoads.delete(filterKey)
      }
    })

  inFlightGrantLoads.set(filterKey, request)
  return request
}

function applyRevocation(matches: (grant: ApprovalGrant) => boolean): void {
  // The change event may start a list read before the revoke acknowledgement arrives.
  // Retire that read and its loading state together, then reconcile any concurrent grants.
  const refreshing = grantsSnapshot.loading
  grantsEpoch += 1
  inFlightGrantLoads.clear()
  setGrantsSnapshot({
    ...grantsSnapshot,
    grants: grantsSnapshot.grants.filter((grant) => !matches(grant)),
    loading: false,
    error: null
  })
  if (refreshing) void loadApprovalGrants(lastGrantsFilter)
}

/** Revokes a single persisted SQLite approval grant and updates the active store snapshot. */
async function revokeApprovalGrant(grantId: string, reason?: string): Promise<boolean> {
  const revokeGrantApi = getDesktopApi()?.approvals?.revokeGrant
  if (!revokeGrantApi) {
    setGrantsSnapshot({
      ...grantsSnapshot,
      error: 'Approval grants are unavailable.'
    })
    throw new Error('Approval grant revocation is unavailable.')
  }

  try {
    const request = reason !== undefined ? { grantId, reason } : { grantId }
    const result = await revokeGrantApi(request)
    if (result.revoked) applyRevocation((grant) => grant.id === grantId)
    return result.revoked
  } catch (error) {
    setGrantsSnapshot({
      ...grantsSnapshot,
      error: 'Could not revoke approval grant. Try again.'
    })
    throw error
  }
}

/** Revokes matching persisted SQLite approval grants and updates the active store snapshot. */
async function revokeAllApprovalGrants(filter?: RevokeAllGrantsRequest): Promise<number> {
  const revokeAllGrantsApi = getDesktopApi()?.approvals?.revokeAllGrants
  if (!revokeAllGrantsApi) {
    setGrantsSnapshot({
      ...grantsSnapshot,
      error: 'Approval grants are unavailable.'
    })
    throw new Error('Approval grant revocation is unavailable.')
  }

  try {
    const result = await revokeAllGrantsApi(filter)
    applyRevocation((grant) => matchesRevokeFilter(grant, filter))
    return result.revokedCount
  } catch (error) {
    setGrantsSnapshot({
      ...grantsSnapshot,
      error: 'Could not revoke approval grants. Try again.'
    })
    throw error
  }
}

function getApprovalGrantsSnapshot(): ApprovalGrantsSnapshot {
  return grantsSnapshot
}

function useApprovalGrants(): ApprovalGrantsSnapshot {
  return React.useSyncExternalStore(subscribeApprovalGrants, getApprovalGrantsSnapshot)
}

/** Keeps persisted approval grants synchronized when main-process grant events fire. */
function useApprovalGrantsSync(enabled = true): void {
  useIpcEvent(
    getDesktopApi()?.approvals?.onGrantsChanged,
    () => {
      if (grantListeners.size === 0) {
        grantsEpoch += 1
        inFlightGrantLoads.clear()
        if (grantsSnapshot.loaded || grantsSnapshot.loading) {
          grantsSnapshot = Object.freeze({
            ...grantsSnapshot,
            loading: false,
            loaded: false
          })
        }
        return
      }
      void loadApprovalGrants(lastGrantsFilter)
    },
    enabled
  )
}

/** Test-only seam to isolate approval grant and session mode state across Vitest cases. */
function resetApprovalGrantsStoreForTests(): void {
  sessionModesMap.clear()
  sessionModeRevisions.clear()
  sessionModeListeners.clear()
  inFlightGrantLoads.clear()
  lastGrantsFilter = undefined
  grantsEpoch = 0
  grantsSnapshot = INITIAL_GRANTS_SNAPSHOT
  emitGrants()
  grantListeners.clear()
}

export {
  type ApprovalGrantsSnapshot,
  clearSessionModes,
  DEFAULT_SESSION_EXECUTION_MODES,
  getApprovalGrantsSnapshot,
  getSessionModes,
  hydrateSessionModes,
  loadApprovalGrants,
  resetApprovalGrantsStoreForTests,
  revokeAllApprovalGrants,
  revokeApprovalGrant,
  subscribeApprovalGrants,
  subscribeSessionModes,
  updateSessionModes,
  useApprovalGrants,
  useApprovalGrantsSync,
  useSessionModes
}
