import { canonicalJsonFromUnknown } from '@main/data/canonical-json'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import type { SubagentWorkerHistorySnapshot } from '@mico/coding-agent'
import { sha256Utf8 } from '../persistence/primitives'
import type { SubagentRunsRepoDependencies } from './types'

type MemoizedForkSlice<T> = {
  readonly elements: readonly T[]
  readonly json: string
  readonly digest: string
}

const MAX_MEMOIZED_FORK_RUNS = 256

function shallowElementsMatch<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/**
 * Instance-scoped helper owned by `SubagentRunsRepo` that memoizes fork prefix/tool
 * slices and pins immutable `subagent_fork_context` CAS blobs per session.
 */
class SubagentForkBlobStore {
  private readonly forkPrefixMemoByRef = new WeakMap<
    readonly ChatProviderMessage[],
    MemoizedForkSlice<ChatProviderMessage>
  >()
  private readonly forkToolsMemoByRef = new WeakMap<
    readonly ChatProviderTool[],
    MemoizedForkSlice<ChatProviderTool>
  >()
  private readonly forkSlicesByRunId = new Map<
    string,
    {
      prefix?: MemoizedForkSlice<ChatProviderMessage>
      tools?: MemoizedForkSlice<ChatProviderTool>
    }
  >()

  constructor(private readonly deps: Pick<SubagentRunsRepoDependencies, 'database' | 'eventLog'>) {}

  evictRun(runId: string): void {
    this.forkSlicesByRunId.delete(runId)
  }

  storeWorkerHistory(
    sessionId: string,
    history: SubagentWorkerHistorySnapshot,
    txId: number,
    now: number
  ): string {
    const { forkPrefix, forkTools, ...fields } = history
    const pin = (slice: { json: string; digest: string }) =>
      this.ensureSessionPinnedForkBlob(sessionId, slice.json, slice.digest, txId, now)
    const envelope = {
      ...fields,
      historyFormatVersion: 2,
      ...(forkPrefix.length
        ? { forkPrefixBlobDigest: pin(this.resolveMemoizedForkPrefix(history.runId, forkPrefix)) }
        : { forkPrefix }),
      ...(forkTools?.length
        ? { forkToolsBlobDigest: pin(this.resolveMemoizedForkTools(history.runId, forkTools)) }
        : { forkTools })
    }

    const envelopeJson = canonicalJsonFromUnknown(envelope)
    return this.deps.eventLog.blobs.putText(envelopeJson, { encoding: 'json', txId, now }).digest
  }

  private ensureSessionPinnedForkBlob(
    sessionId: string,
    json: string,
    digest: string,
    txId: number,
    now: number
  ): string {
    const db = this.deps.database.connection
    const handle = `subagent-fork:${digest.slice(0, 32)}`
    const existingPin = prepareCached<[string, string], { blob_digest: string }>(
      db,
      'SELECT blob_digest FROM artifact_handles WHERE session_id = ? AND handle = ?'
    ).get(sessionId, handle)
    if (existingPin) return existingPin.blob_digest

    const blob = this.deps.eventLog.blobs.putText(json, {
      encoding: 'json',
      txId,
      now,
      precomputedDigest: digest
    })
    // Register session-scoped ownership without an `artifact_run_links` row so
    // `ArtifactHandleStore` queries never expose internal fork handles while
    // `DELETE FROM sessions` cascades `artifact_handles_ad` to decrement `blobs.ref_count`.
    prepareCached<[string, string, string, number, number, number, number]>(
      db,
      `INSERT INTO artifact_handles (
         session_id, handle, run_id, tool_call_id, tool_name, kind,
         blob_digest, l0_preview, byte_length, utf16_length,
         pinned_checkpoint_id, created_tx, created_at
       ) VALUES (?, ?, NULL, NULL, NULL, 'subagent_fork_context', ?, '', ?, ?, NULL, ?, ?)`
    ).run(sessionId, handle, blob.digest, blob.rawBytes, blob.utf16Length, txId, now)
    return blob.digest
  }

  private rememberSlice(
    runId: string,
    patch: {
      prefix?: MemoizedForkSlice<ChatProviderMessage>
      tools?: MemoizedForkSlice<ChatProviderTool>
    }
  ): void {
    const current = this.forkSlicesByRunId.get(runId)
    if (!current && this.forkSlicesByRunId.size >= MAX_MEMOIZED_FORK_RUNS) {
      const oldest = this.forkSlicesByRunId.keys().next().value
      if (oldest !== undefined) this.forkSlicesByRunId.delete(oldest)
    }
    this.forkSlicesByRunId.set(runId, { ...current, ...patch })
  }

  private resolveMemoizedForkPrefix(
    runId: string,
    forkPrefix: readonly ChatProviderMessage[]
  ): MemoizedForkSlice<ChatProviderMessage> {
    const byRef = this.forkPrefixMemoByRef.get(forkPrefix)
    if (byRef) return byRef
    const byRun = this.forkSlicesByRunId.get(runId)?.prefix
    if (byRun && shallowElementsMatch(byRun.elements, forkPrefix)) {
      this.forkPrefixMemoByRef.set(forkPrefix, byRun)
      return byRun
    }
    const json = canonicalJsonFromUnknown(forkPrefix)
    const slice: MemoizedForkSlice<ChatProviderMessage> = {
      elements: forkPrefix,
      json,
      digest: sha256Utf8(json)
    }
    this.forkPrefixMemoByRef.set(forkPrefix, slice)
    this.rememberSlice(runId, { prefix: slice })
    return slice
  }

  private resolveMemoizedForkTools(
    runId: string,
    forkTools: readonly ChatProviderTool[]
  ): MemoizedForkSlice<ChatProviderTool> {
    const byRef = this.forkToolsMemoByRef.get(forkTools)
    if (byRef) return byRef
    const byRun = this.forkSlicesByRunId.get(runId)?.tools
    if (byRun && shallowElementsMatch(byRun.elements, forkTools)) {
      this.forkToolsMemoByRef.set(forkTools, byRun)
      return byRun
    }
    const json = canonicalJsonFromUnknown(forkTools)
    const slice: MemoizedForkSlice<ChatProviderTool> = {
      elements: forkTools,
      json,
      digest: sha256Utf8(json)
    }
    this.forkToolsMemoByRef.set(forkTools, slice)
    this.rememberSlice(runId, { tools: slice })
    return slice
  }
}

export { SubagentForkBlobStore }
