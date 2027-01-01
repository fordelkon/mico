import type { JsonValue } from '@mico/ai-providers'
import type { CodeModeMetrics } from '@mico/protocol'
import {
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '@mico/code-mode'

interface SessionCodeModeState {
  /** Branch-scoped in-memory Code Mode key-value store fallback when host persistence is absent. */
  codeModeStoreByBranch: Map<string, CodeModeStorePort>
  /** Tool call IDs of RunCode executions that mutated workspace state (skipped by exploration folding). */
  mutatedCodeModeCallIds: Set<string>
  /** Cumulative Code Mode telemetry metrics recorded onto context projections. */
  codeModeMetrics: SessionCodeModeMetrics
}

interface SessionCodeModeMetrics {
  invocations: number
  liveRpcCalls: number
  replayedRpcCalls: number
  blockedRpcCalls: number
  rawResultBytes: number
  selectedResultBytes: number
  lastMetrics?: CodeModeMetrics
}

const MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH = 256

function measureCodeModeStoreEntryBytes(key: string, value: JsonValue): number {
  return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function createInMemoryCodeModeStore(): CodeModeStorePort {
  const entries = new Map<string, JsonValue>()

  const applyMutations = (mutations: readonly CodeModeStoreMutation[]): void => {
    if (mutations.length === 0) return
    const working = new Map<string, JsonValue>(entries)
    for (const mutation of mutations) {
      if (mutation.key.length === 0 || mutation.key.length > MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH) {
        throw new Error(
          `store key must be a non-empty string up to ${MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH} characters.`
        )
      }
      if (mutation.op === 'delete') {
        working.delete(mutation.key)
        continue
      }
      const valueBytes = Buffer.byteLength(JSON.stringify(mutation.value), 'utf8')
      if (valueBytes > MAX_CODE_MODE_STORE_KEY_BYTES) {
        throw new Error(
          `store.set value for "${mutation.key}" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
        )
      }
      const nextCount = working.has(mutation.key) ? working.size : working.size + 1
      if (nextCount > MAX_CODE_MODE_STORE_KEYS) {
        throw new Error(
          `store.set exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`
        )
      }
      let totalBytes = measureCodeModeStoreEntryBytes(mutation.key, mutation.value)
      for (const [existingKey, existingValue] of working.entries()) {
        if (existingKey === mutation.key) continue
        totalBytes += measureCodeModeStoreEntryBytes(existingKey, existingValue)
      }
      if (totalBytes > MAX_CODE_MODE_STORE_TOTAL_BYTES) {
        throw new Error(
          `store.set exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
        )
      }
      working.set(mutation.key, structuredClone(mutation.value))
    }
    entries.clear()
    for (const [key, value] of working.entries()) {
      entries.set(key, value)
    }
  }

  return {
    get(key) {
      const value = entries.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    set(key, value) {
      applyMutations([{ op: 'set', key, value }])
    },
    delete(key) {
      return entries.delete(key)
    },
    keys(prefix) {
      const sorted = [...entries.keys()].sort((left, right) => left.localeCompare(right))
      return prefix !== undefined ? sorted.filter((key) => key.startsWith(prefix)) : sorted
    },
    snapshot() {
      const out: Record<string, JsonValue> = {}
      for (const [key, value] of entries.entries()) {
        out[key] = structuredClone(value)
      }
      return out
    },
    applyBatch(mutations) {
      applyMutations(mutations)
    }
  }
}

function createEmptyCodeModeMetrics(): SessionCodeModeMetrics {
  return {
    invocations: 0,
    liveRpcCalls: 0,
    replayedRpcCalls: 0,
    blockedRpcCalls: 0,
    rawResultBytes: 0,
    selectedResultBytes: 0
  }
}

function createSessionCodeModeState(): SessionCodeModeState {
  return {
    codeModeStoreByBranch: new Map(),
    mutatedCodeModeCallIds: new Set(),
    codeModeMetrics: createEmptyCodeModeMetrics()
  }
}

function clearSessionCodeModeState(state: SessionCodeModeState): void {
  state.codeModeStoreByBranch.clear()
  state.codeModeMetrics = createEmptyCodeModeMetrics()
}

function recordSessionCodeModeMetrics(state: SessionCodeModeState, metrics: CodeModeMetrics): void {
  const target = state.codeModeMetrics
  target.invocations += 1
  target.liveRpcCalls += metrics.liveRpcCalls
  target.replayedRpcCalls += metrics.replayedRpcCalls
  target.blockedRpcCalls += metrics.blockedRpcCalls
  target.rawResultBytes += metrics.rawResultBytes
  target.selectedResultBytes += metrics.selectedResultBytes
  target.lastMetrics = metrics
}

function ensureSessionCodeModeStore(
  state: SessionCodeModeState,
  branchId = 'main'
): CodeModeStorePort {
  const existing = state.codeModeStoreByBranch.get(branchId)
  if (existing) return existing
  const created = createInMemoryCodeModeStore()
  state.codeModeStoreByBranch.set(branchId, created)
  return created
}

export {
  clearSessionCodeModeState,
  createInMemoryCodeModeStore,
  createSessionCodeModeState,
  ensureSessionCodeModeStore,
  recordSessionCodeModeMetrics,
  type SessionCodeModeState
}
