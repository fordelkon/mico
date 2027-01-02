import type { JsonValue } from '@mico/ai-providers'

import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'
import {
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '../ports/store'

const MAX_STORE_KEY_CHARS = 256

type WorkingStoreOverlay = {
  readonly values: Map<string, JsonValue>
  readonly entryBytes: Map<string, number>
  readonly mutations: CodeModeStoreMutation[]
  totalBytes: number
}

function measureStoreEntryBytes(key: string, value: JsonValue): number {
  return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8')
}

async function createWorkingStoreOverlay(
  store?: CodeModeStorePort,
  buffer?: CodeModeStoreMutation[]
): Promise<WorkingStoreOverlay> {
  const base = store !== undefined ? await store.snapshot() : {}
  const values = new Map<string, JsonValue>(Object.entries(base))
  const mutations = buffer ?? []
  for (const mutation of mutations) {
    if (mutation.op === 'set') {
      values.set(mutation.key, mutation.value)
    } else {
      values.delete(mutation.key)
    }
  }
  const entryBytes = new Map<string, number>()
  let totalBytes = 0
  for (const [key, value] of values.entries()) {
    const bytes = measureStoreEntryBytes(key, value)
    entryBytes.set(key, bytes)
    totalBytes += bytes
  }
  return { values, entryBytes, mutations, totalBytes }
}

function deleteFromWorkingStore(overlay: WorkingStoreOverlay, key: string): boolean {
  const existed = overlay.values.delete(key)
  if (!existed) return false
  const removedBytes = overlay.entryBytes.get(key)
  if (removedBytes !== undefined) {
    overlay.entryBytes.delete(key)
    overlay.totalBytes = Math.max(0, overlay.totalBytes - removedBytes)
  }
  return true
}

function validateAndStageStoreSet(
  overlay: WorkingStoreOverlay,
  key: string,
  value: JsonValue
): void {
  if (key.length === 0 || key.length > MAX_STORE_KEY_CHARS) {
    throw new Error('store.set key must be a non-empty string up to 256 characters.')
  }
  const serializedValueBytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (serializedValueBytes > MAX_CODE_MODE_STORE_KEY_BYTES) {
    throw new Error(
      `store.set value for "${key}" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
    )
  }
  const previousBytes = overlay.entryBytes.get(key)
  const nextCount = previousBytes !== undefined ? overlay.values.size : overlay.values.size + 1
  if (nextCount > MAX_CODE_MODE_STORE_KEYS) {
    throw new Error(
      `store.set exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`
    )
  }
  const nextEntryBytes = Buffer.byteLength(key, 'utf8') + serializedValueBytes
  const totalBytes = overlay.totalBytes - (previousBytes ?? 0) + nextEntryBytes
  if (totalBytes > MAX_CODE_MODE_STORE_TOTAL_BYTES) {
    throw new Error(
      `store.set exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
    )
  }
  overlay.values.set(key, value)
  overlay.entryBytes.set(key, nextEntryBytes)
  overlay.totalBytes = totalBytes
}

function executeTransactionalStoreOp(
  overlay: WorkingStoreOverlay,
  request: Extract<CodeModeUnifiedRpcRequest, { readonly kind: 'store' }>
): JsonValue {
  if (request.op === 'get') {
    if (request.key === undefined) throw new Error('store.get requires a string key.')
    const value = overlay.values.get(request.key)
    return value === undefined ? null : value
  }
  if (request.op === 'keys') {
    const { prefix } = request
    const allKeys = [...overlay.values.keys()].sort((left, right) => left.localeCompare(right))
    return prefix !== undefined ? allKeys.filter((key) => key.startsWith(prefix)) : allKeys
  }
  if (request.op === 'set') {
    if (request.key === undefined || request.value === undefined) {
      throw new Error('store.set requires both key and JSON value.')
    }
    validateAndStageStoreSet(overlay, request.key, request.value)
    overlay.mutations.push({ op: 'set', key: request.key, value: request.value })
    return null
  }
  if (request.key === undefined) throw new Error('store.delete requires a string key.')
  const existed = deleteFromWorkingStore(overlay, request.key)
  overlay.mutations.push({ op: 'delete', key: request.key })
  return existed
}

export { createWorkingStoreOverlay, executeTransactionalStoreOp, type WorkingStoreOverlay }
