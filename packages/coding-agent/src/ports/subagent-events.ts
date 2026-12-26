import type { SubagentStreamEvent } from '@mico/protocol'

/**
 * Best-effort live streaming sink for subagent deltas, milestones, and run snapshots.
 */
interface SubagentEventSink {
  emit(event: SubagentStreamEvent): void
}

export type { SubagentEventSink }
