import type { SubagentEventRecord } from '@mico/protocol'
import type { SubagentEventSink } from '../../../ports/subagent-events'
import type { SubagentRunStorePort } from '../../../ports/subagent-run-store'

function emitEventSafe(
  sink: SubagentEventSink | undefined,
  event: Parameters<SubagentEventSink['emit']>[0]
): void {
  if (!sink) return
  try {
    sink.emit(event)
  } catch {
    // Best-effort observer.
  }
}

async function saveActivity(store: SubagentRunStorePort, event: SubagentEventRecord) {
  try {
    await store.appendEvent(event)
  } catch {
    // An unavailable activity log cannot invalidate a durable worker transition.
    console.warn('Could not save a worker activity event.')
  }
}

function publishActivity(
  store: SubagentRunStorePort,
  sink: SubagentEventSink | undefined,
  event: SubagentEventRecord
): void {
  void saveActivity(store, event)
  emitEventSafe(sink, { type: 'event', event })
}

export { emitEventSafe, publishActivity }
