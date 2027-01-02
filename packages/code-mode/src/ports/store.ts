import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { CodeModeEpochPhase } from '@mico/protocol'

const MAX_CODE_MODE_STORE_KEY_BYTES = 64 * 1024
const MAX_CODE_MODE_STORE_KEYS = 64
const MAX_CODE_MODE_STORE_TOTAL_BYTES = 512 * 1024

type CodeModeStoreMutation =
  | { readonly op: 'set'; readonly key: string; readonly value: JsonValue }
  | { readonly op: 'delete'; readonly key: string }

/**
 * Branch-scoped persistent key-value store port for Code Mode scripts.
 * Enforces bounded storage: max 64 KiB per key, max 64 keys, and max 512 KiB per branch.
 * Mutations are buffered per invocation and committed atomically via `applyBatch` on success only.
 */
interface CodeModeStorePort {
  get(key: string): JsonValue | undefined | Promise<JsonValue | undefined>
  set(key: string, value: JsonValue): void | Promise<void>
  delete(key: string): boolean | Promise<boolean>
  keys(prefix?: string): readonly string[] | Promise<readonly string[]>
  snapshot(): Readonly<Record<string, JsonValue>> | Promise<Readonly<Record<string, JsonValue>>>
  applyBatch(mutations: readonly CodeModeStoreMutation[]): void | Promise<void>
}

type CodeModeStoredReplayEntry = {
  readonly seq: number
  /** Legacy records only have request order (seq). New records retain reply order as well. */
  readonly deliverySeq?: number
  readonly requestDigest: string
  readonly requestJson: JsonObject
  readonly value: JsonValue
  readonly isError: boolean
}

type CodeModeReplayTaint = {
  readonly privateRead: boolean
  readonly untrustedIngested: boolean
}

type CodeModeStoredReplayRecord = {
  readonly runId: string
  readonly phase: CodeModeEpochPhase
  readonly epoch: number
  readonly fingerprint: string
  readonly seed: number
  readonly baseEpochMs: number
  readonly entries: readonly CodeModeStoredReplayEntry[]
  readonly taint: CodeModeReplayTaint
  readonly updatedAt: number
}

/** Durable persistence port for Code Mode `cm_log` replay state across crash recovery. */
interface CodeModeReplayStorePort {
  load(
    runId: string
  ): CodeModeStoredReplayRecord | null | Promise<CodeModeStoredReplayRecord | null>
  save(record: CodeModeStoredReplayRecord): void | Promise<void>
  delete(runId: string): void | Promise<void>
}

export {
  type CodeModeReplayStorePort,
  type CodeModeReplayTaint,
  type CodeModeStoredReplayEntry,
  type CodeModeStoredReplayRecord,
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
}
