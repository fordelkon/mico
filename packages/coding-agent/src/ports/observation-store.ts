import type { ObservationBackingStore } from '../context/observations'

/** Optional restart-durable CAS + search observation backing store port for `ReadToolResult`. */
interface ObservationStore {
  getObservationBackingStore?(sessionId: string): ObservationBackingStore
}

export type { ObservationBackingStore, ObservationStore }
