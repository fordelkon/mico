import { desktopApi } from '@renderer/api'
import type { SessionOverview } from '@shared/ipc/schemas/session-actions'
import * as React from 'react'

type ResearchRun = {
  request: { sessionId: string; branchId: string; action: 'run'; id: string }
  result: Promise<SessionOverview>
}

// The run IPC lasts until settlement. Reopening the controls can observe its
// result without issuing a second turn, even after the header unmounts.
const runs = new Map<string, ResearchRun>()
const listeners = new Set<() => void>()

function subscribe(notify: () => void): () => void {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}

function useSessionResearch(sessionId?: string | null): ResearchRun | undefined {
  return React.useSyncExternalStore(subscribe, () => (sessionId ? runs.get(sessionId) : undefined))
}

async function runSessionResearch(request: ResearchRun['request']): Promise<SessionOverview> {
  const { sessionId } = request
  if (runs.has(sessionId)) throw new Error('Wait for the current research attempt to finish.')
  const result = desktopApi.sessions.manage(request)
  runs.set(sessionId, { request, result })
  for (const notify of listeners) notify()
  try {
    return await result
  } finally {
    runs.delete(sessionId)
    for (const notify of listeners) notify()
  }
}

export { runSessionResearch, useSessionResearch }
