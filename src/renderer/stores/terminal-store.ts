import { getDesktopApi } from '@renderer/api'
import type {
  TerminalEvent,
  TerminalSessionStatus,
  TerminalSessionSummary
} from '@shared/ipc/schemas/terminal'
import * as React from 'react'

type TerminalEventListener = (event: TerminalEvent) => void

const EMPTY_SESSIONS: readonly TerminalSessionSummary[] = []

const eventListeners = new Set<TerminalEventListener>()
const projectListeners = new Map<string, Set<() => void>>()
const sessionListeners = new Map<string, Set<() => void>>()
const sessionsByProject = new Map<string, readonly TerminalSessionSummary[]>()
const sessionById = new Map<string, TerminalSessionSummary>()
const inFlightListByProject = new Map<string, Promise<readonly TerminalSessionSummary[]>>()

let ipcUnsubscribe: (() => void) | undefined

function hasAnySubscribers(): boolean {
  if (eventListeners.size > 0) return true
  for (const listeners of projectListeners.values()) {
    if (listeners.size > 0) return true
  }
  for (const listeners of sessionListeners.values()) {
    if (listeners.size > 0) return true
  }
  return false
}

function emitProject(projectId: string): void {
  const listeners = projectListeners.get(projectId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function emitSession(sessionId: string): void {
  const listeners = sessionListeners.get(sessionId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function areSessionListsEqual(
  left: readonly TerminalSessionSummary[],
  right: readonly TerminalSessionSummary[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.id !== b.id ||
      a.projectId !== b.projectId ||
      a.name !== b.name ||
      a.status !== b.status ||
      a.exitCode !== b.exitCode ||
      a.createdAt !== b.createdAt
    ) {
      return false
    }
  }
  return true
}

function handleTerminalEvent(event: TerminalEvent): void {
  if (event.type === 'exit') {
    const existing = sessionById.get(event.sessionId)
    if (existing && (existing.status !== 'exited' || existing.exitCode !== event.exitCode)) {
      const updated: TerminalSessionSummary = {
        ...existing,
        status: 'exited',
        exitCode: event.exitCode
      }
      sessionById.set(updated.id, updated)
      const projectSessions = sessionsByProject.get(updated.projectId)
      if (projectSessions) {
        const nextSessions = projectSessions.map((item) =>
          item.id === updated.id ? updated : item
        )
        sessionsByProject.set(updated.projectId, nextSessions)
        emitProject(updated.projectId)
      }
      emitSession(updated.id)
    }
  }

  for (const listener of Array.from(eventListeners)) {
    if (eventListeners.has(listener)) {
      listener(event)
    }
  }
}

function ensureIpcSubscribed(): void {
  if (ipcUnsubscribe) return
  const onEventApi = getDesktopApi()?.terminal?.onEvent
  if (!onEventApi) return
  ipcUnsubscribe = onEventApi(handleTerminalEvent)
}

function releaseIpcIfIdle(): void {
  if (!ipcUnsubscribe || hasAnySubscribers()) return
  const detach = ipcUnsubscribe
  ipcUnsubscribe = undefined
  detach()
}

/**
 * Registers a multiplexed listener on the single shared `terminal.onEvent` IPC
 * subscription. Attaches the IPC listener on the first subscriber and detaches
 * once all event and selector subscribers unsubscribe.
 */
function subscribeTerminalEvents(listener: TerminalEventListener): () => void {
  eventListeners.add(listener)
  ensureIpcSubscribed()

  let active = true
  return () => {
    if (!active) return
    active = false
    eventListeners.delete(listener)
    releaseIpcIfIdle()
  }
}

function subscribeProjectTerminals(projectId: string | null, listener: () => void): () => void {
  if (!projectId) return () => undefined
  let listeners = projectListeners.get(projectId)
  if (!listeners) {
    listeners = new Set()
    projectListeners.set(projectId, listeners)
  }
  listeners.add(listener)
  ensureIpcSubscribed()

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = projectListeners.get(projectId)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        projectListeners.delete(projectId)
      }
    }
    releaseIpcIfIdle()
  }
}

function subscribeTerminalSession(sessionId: string | null, listener: () => void): () => void {
  if (!sessionId) return () => undefined
  let listeners = sessionListeners.get(sessionId)
  if (!listeners) {
    listeners = new Set()
    sessionListeners.set(sessionId, listeners)
  }
  listeners.add(listener)
  ensureIpcSubscribed()

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = sessionListeners.get(sessionId)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        sessionListeners.delete(sessionId)
      }
    }
    releaseIpcIfIdle()
  }
}

/** Commits the authoritative list of terminal sessions for a project. */
function syncProjectTerminals(
  projectId: string,
  sessions: readonly TerminalSessionSummary[]
): void {
  const previous = sessionsByProject.get(projectId) ?? EMPTY_SESSIONS
  const next = sessions.length === 0 ? EMPTY_SESSIONS : sessions
  if (areSessionListsEqual(previous, next)) return

  const changedSessionIds = new Set<string>()
  for (const prevSession of previous) {
    sessionById.delete(prevSession.id)
    changedSessionIds.add(prevSession.id)
  }
  for (const nextSession of next) {
    sessionById.set(nextSession.id, nextSession)
    changedSessionIds.add(nextSession.id)
  }

  if (next.length === 0) {
    sessionsByProject.delete(projectId)
  } else {
    sessionsByProject.set(projectId, next)
  }

  emitProject(projectId)
  for (const sessionId of changedSessionIds) {
    emitSession(sessionId)
  }
}

/** Inserts or updates a single terminal session summary in its owning project. */
function upsertTerminalSession(session: TerminalSessionSummary): void {
  const previous = sessionsByProject.get(session.projectId) ?? EMPTY_SESSIONS
  const existingIndex = previous.findIndex((item) => item.id === session.id)
  const next =
    existingIndex === -1
      ? [...previous, session]
      : previous.map((item) => (item.id === session.id ? session : item))
  if (areSessionListsEqual(previous, next)) return

  sessionById.set(session.id, session)
  sessionsByProject.set(session.projectId, next)
  emitProject(session.projectId)
  emitSession(session.id)
}

/** Removes a closed or killed terminal session from the store. */
function removeTerminalSession(sessionId: string): void {
  const existing = sessionById.get(sessionId)
  if (!existing) return
  sessionById.delete(sessionId)
  const previous = sessionsByProject.get(existing.projectId) ?? EMPTY_SESSIONS
  const next = previous.filter((item) => item.id !== sessionId)
  if (next.length === 0) {
    sessionsByProject.delete(existing.projectId)
  } else {
    sessionsByProject.set(existing.projectId, next)
  }
  emitProject(existing.projectId)
  emitSession(sessionId)
}

/** Fetches terminal sessions for a project with per-project in-flight deduplication. */
function refreshProjectTerminals(projectId: string): Promise<readonly TerminalSessionSummary[]> {
  const listApi = getDesktopApi()?.terminal?.list
  if (!listApi) return Promise.resolve(getProjectTerminalSessions(projectId))

  const existingRequest = inFlightListByProject.get(projectId)
  if (existingRequest) return existingRequest

  const request = listApi(projectId)
    .then((response) => {
      syncProjectTerminals(projectId, response.sessions)
      return response.sessions
    })
    .finally(() => {
      if (inFlightListByProject.get(projectId) === request) {
        inFlightListByProject.delete(projectId)
      }
    })

  inFlightListByProject.set(projectId, request)
  return request
}

function getProjectTerminalSessions(projectId: string | null): readonly TerminalSessionSummary[] {
  if (!projectId) return EMPTY_SESSIONS
  return sessionsByProject.get(projectId) ?? EMPTY_SESSIONS
}

function getProjectRunningTerminalCount(projectId: string | null): number {
  if (!projectId) return 0
  const sessions = sessionsByProject.get(projectId)
  if (!sessions) return 0
  let running = 0
  for (const session of sessions) {
    if (session.status === 'connected') running += 1
  }
  return running
}

function getTerminalSessionStatus(sessionId: string | null): TerminalSessionStatus | undefined {
  if (!sessionId) return undefined
  return sessionById.get(sessionId)?.status
}

function useProjectTerminalSessions(projectId: string | null): readonly TerminalSessionSummary[] {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeProjectTerminals(projectId, listener),
    [projectId]
  )
  const getSnapshot = React.useCallback(() => getProjectTerminalSessions(projectId), [projectId])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useProjectRunningTerminalCount(projectId: string | null): number {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeProjectTerminals(projectId, listener),
    [projectId]
  )
  const getSnapshot = React.useCallback(
    () => getProjectRunningTerminalCount(projectId),
    [projectId]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

function useTerminalSessionStatus(sessionId: string | null): TerminalSessionStatus | undefined {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeTerminalSession(sessionId, listener),
    [sessionId]
  )
  const getSnapshot = React.useCallback(() => getTerminalSessionStatus(sessionId), [sessionId])
  return React.useSyncExternalStore(subscribe, getSnapshot)
}

/** Test-only seam to isolate terminal store state across Vitest cases without vi.mock. */
function resetTerminalStoreForTests(): void {
  const detach = ipcUnsubscribe
  ipcUnsubscribe = undefined
  detach?.()
  eventListeners.clear()
  projectListeners.clear()
  sessionListeners.clear()
  sessionsByProject.clear()
  sessionById.clear()
  inFlightListByProject.clear()
}

export {
  getProjectRunningTerminalCount,
  getProjectTerminalSessions,
  getTerminalSessionStatus,
  refreshProjectTerminals,
  removeTerminalSession,
  resetTerminalStoreForTests,
  subscribeProjectTerminals,
  subscribeTerminalEvents,
  subscribeTerminalSession,
  syncProjectTerminals,
  upsertTerminalSession,
  useProjectRunningTerminalCount,
  useProjectTerminalSessions,
  useTerminalSessionStatus,
  type TerminalEventListener
}
