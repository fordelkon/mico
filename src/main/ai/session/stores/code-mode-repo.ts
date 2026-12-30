import { createHash } from 'node:crypto'

import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { JsonValue } from '@mico/ai-providers'
import {
  type CodeModeReplayStorePort,
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  type CodeModeStoredReplayRecord,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '@mico/agent-runtime'
import { CODE_MODE_EPOCH_PHASES, type CodeModeEpochPhase } from '@mico/protocol'
import * as z from 'zod'

import type { SessionEventLog } from '../journal/event-log'
import type { SessionRow } from './session-crud-repo'

const MAX_STORE_KEY_LENGTH = 256
const JsonValueSchema = z.json()
const JsonObjectSchema = z.record(z.string(), JsonValueSchema)
const CodeModeEpochPhaseSchema = z.enum(CODE_MODE_EPOCH_PHASES)

const CodeModeStoredReplayEntrySchema = z.strictObject({
  seq: z.number().int().positive(),
  deliverySeq: z.number().int().positive().optional(),
  requestDigest: z.string().min(1),
  requestJson: JsonObjectSchema,
  value: JsonValueSchema,
  isError: z.boolean()
})

const CodeModeStoredReplayRecordSchema = z.strictObject({
  runId: z.string().min(1),
  phase: CodeModeEpochPhaseSchema,
  epoch: z.number().int().nonnegative(),
  fingerprint: z.string().min(1),
  seed: z.number().int().nonnegative(),
  baseEpochMs: z.number().int(),
  entries: z.array(CodeModeStoredReplayEntrySchema),
  taint: z.strictObject({
    privateRead: z.boolean(),
    untrustedIngested: z.boolean()
  }),
  updatedAt: z.number().int().nonnegative()
})

type ReplayDbStatus = 'running' | 'paused_approval' | 'completed' | 'failed' | 'aborted'

type CodeModeStoreRow = {
  key: string
  value_json: string
  value_bytes: number
}

type CodeModeReplayRow = {
  id: string
  session_id: string
  branch_id: string
  run_id: string | null
  log_blob_digest: string | null
}

type RunOwnerRow = {
  session_id: string
  branch_id: string
}

interface CodeModeRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly findSession: (sessionId: string) => SessionRow
}

interface CodeModeStoreBinding {
  readonly sessionId: string
  readonly branchId?: string
}

interface CodeModeReplayBinding {
  readonly sessionId: string
  readonly branchId?: string
  readonly getRunId?: () => string | null | undefined
  readonly toolCallId?: string
  readonly codeHash?: string
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function phaseToReplayDbStatus(phase: CodeModeEpochPhase): ReplayDbStatus {
  if (phase === 'paused_approval') return 'paused_approval'
  if (phase === 'completed') return 'completed'
  if (phase === 'denied' || phase === 'failed') return 'failed'
  if (phase === 'interrupted') return 'aborted'
  return 'running'
}

function assertValidStoreKey(key: string): void {
  if (key.length === 0 || key.length > MAX_STORE_KEY_LENGTH) {
    throw new Error(
      `Code Mode store key must be a non-empty string up to ${MAX_STORE_KEY_LENGTH} characters.`
    )
  }
}

function serializeAndMeasureValue(key: string, value: JsonValue) {
  assertValidStoreKey(key)
  const validated = JsonValueSchema.parse(value)
  const valueJson = JSON.stringify(validated)
  const valueBytes = Buffer.byteLength(valueJson, 'utf8')
  if (valueBytes > MAX_CODE_MODE_STORE_KEY_BYTES) {
    throw new Error(
      `Code Mode store value for "${key}" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
    )
  }
  const entryTotalBytes = Buffer.byteLength(key, 'utf8') + valueBytes
  return { valueJson, valueBytes, entryTotalBytes }
}

/**
 * SQLite-backed branch-scoped key-value store for Code Mode (`code_mode_store`).
 * Enforces bounded capacity: 64 KiB/key, 64 keys/branch, and 512 KiB/branch,
 * with atomic `applyBatch` commits and MVCC audit journaling.
 */
class CodeModeStoreRepo implements CodeModeStorePort {
  constructor(
    private readonly deps: CodeModeRepoDependencies,
    private readonly binding?: CodeModeStoreBinding
  ) {}

  bind(sessionId: string, branchId?: string): CodeModeStorePort {
    return new CodeModeStoreRepo(
      this.deps,
      branchId !== undefined ? { sessionId, branchId } : { sessionId }
    )
  }

  private resolveScope() {
    if (!this.binding) {
      throw new Error(
        'CodeModeStoreRepo requires bind(sessionId, branchId?) before performing store operations.'
      )
    }
    const session = this.deps.findSession(this.binding.sessionId)
    return {
      sessionId: session.id,
      branchId: this.binding.branchId ?? session.active_branch_id
    }
  }

  get(key: string): JsonValue | undefined {
    const { sessionId, branchId } = this.resolveScope()
    const row = prepareCached<[string, string, string], { value_json: string }>(
      this.deps.database.connection,
      'SELECT value_json FROM code_mode_store WHERE session_id = ? AND branch_id = ? AND key = ?'
    ).get(sessionId, branchId, key)
    if (!row) return undefined
    return JsonValueSchema.parse(JSON.parse(row.value_json))
  }

  keys(prefix?: string): readonly string[] {
    const { sessionId, branchId } = this.resolveScope()
    const rows = prepareCached<[string, string], { key: string }>(
      this.deps.database.connection,
      'SELECT key FROM code_mode_store WHERE session_id = ? AND branch_id = ? ORDER BY key ASC'
    ).all(sessionId, branchId)
    const allKeys = rows.map((row) => row.key)
    return prefix !== undefined ? allKeys.filter((key) => key.startsWith(prefix)) : allKeys
  }

  snapshot() {
    const { sessionId, branchId } = this.resolveScope()
    const rows = prepareCached<[string, string], CodeModeStoreRow>(
      this.deps.database.connection,
      'SELECT key, value_json, value_bytes FROM code_mode_store WHERE session_id = ? AND branch_id = ? ORDER BY key ASC'
    ).all(sessionId, branchId)
    const out: Record<string, JsonValue> = {}
    for (const row of rows) {
      out[row.key] = JsonValueSchema.parse(JSON.parse(row.value_json))
    }
    return out
  }

  set(key: string, value: JsonValue): void {
    this.applyBatch([{ op: 'set', key, value }])
  }

  delete(key: string): boolean {
    const { sessionId, branchId } = this.resolveScope()
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string, string, string], { key: string }>(
        db,
        'SELECT key FROM code_mode_store WHERE session_id = ? AND branch_id = ? AND key = ?'
      ).get(sessionId, branchId, key)
      if (!existing) return false

      const now = this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'code_mode_store_updated',
        now
      })
      prepareCached<[string, string, string]>(
        db,
        'DELETE FROM code_mode_store WHERE session_id = ? AND branch_id = ? AND key = ?'
      ).run(sessionId, branchId, key)
      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        branchId,
        actor: this.deps.ownerId,
        action: 'code_mode_store_updated',
        targetKind: 'code_mode_store',
        targetId: `${sessionId}:${branchId}`,
        details: { deletedKeys: [key], setKeys: [] },
        now
      })
      return true
    })
  }

  applyBatch(mutations: readonly CodeModeStoreMutation[]): void {
    if (mutations.length === 0) return
    const { sessionId, branchId } = this.resolveScope()
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existingRows = prepareCached<[string, string], CodeModeStoreRow>(
        db,
        'SELECT key, value_json, value_bytes FROM code_mode_store WHERE session_id = ? AND branch_id = ?'
      ).all(sessionId, branchId)

      const working = new Map<
        string,
        { valueJson: string; valueBytes: number; entryBytes: number }
      >()
      let runningTotalBytes = 0
      for (const row of existingRows) {
        const entryBytes = Buffer.byteLength(row.key, 'utf8') + row.value_bytes
        runningTotalBytes += entryBytes
        working.set(row.key, {
          valueJson: row.value_json,
          valueBytes: row.value_bytes,
          entryBytes
        })
      }

      const upserts = new Map<string, { valueJson: string; valueBytes: number }>()
      const deletes = new Set<string>()

      for (const mutation of mutations) {
        if (mutation.op === 'delete') {
          assertValidStoreKey(mutation.key)
          const prior = working.get(mutation.key)
          if (prior) {
            runningTotalBytes -= prior.entryBytes
            working.delete(mutation.key)
          }
          upserts.delete(mutation.key)
          deletes.add(mutation.key)
          continue
        }

        const measured = serializeAndMeasureValue(mutation.key, mutation.value)
        const prior = working.get(mutation.key)
        const nextCount = prior ? working.size : working.size + 1
        if (nextCount > MAX_CODE_MODE_STORE_KEYS) {
          throw new Error(
            `Code Mode store exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`
          )
        }
        const nextTotalBytes =
          runningTotalBytes - (prior?.entryBytes ?? 0) + measured.entryTotalBytes
        if (nextTotalBytes > MAX_CODE_MODE_STORE_TOTAL_BYTES) {
          throw new Error(
            `Code Mode store exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
          )
        }
        runningTotalBytes = nextTotalBytes
        working.set(mutation.key, {
          valueJson: measured.valueJson,
          valueBytes: measured.valueBytes,
          entryBytes: measured.entryTotalBytes
        })
        deletes.delete(mutation.key)
        upserts.set(mutation.key, {
          valueJson: measured.valueJson,
          valueBytes: measured.valueBytes
        })
      }

      const now = this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'code_mode_store_updated',
        now
      })

      const deleteStmt = prepareCached<[string, string, string]>(
        db,
        'DELETE FROM code_mode_store WHERE session_id = ? AND branch_id = ? AND key = ?'
      )
      for (const key of deletes) {
        deleteStmt.run(sessionId, branchId, key)
      }

      const upsertStmt = prepareCached<[string, string, string, string, number, number, number]>(
        db,
        `INSERT INTO code_mode_store (
           session_id, branch_id, key, value_json, value_bytes, updated_tx, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, branch_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           value_bytes = excluded.value_bytes,
           updated_tx = excluded.updated_tx,
           updated_at = excluded.updated_at`
      )
      for (const [key, entry] of upserts.entries()) {
        upsertStmt.run(sessionId, branchId, key, entry.valueJson, entry.valueBytes, txId, now)
      }

      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        branchId,
        actor: this.deps.ownerId,
        action: 'code_mode_store_updated',
        targetKind: 'code_mode_store',
        targetId: `${sessionId}:${branchId}`,
        details: {
          setKeys: [...upserts.keys()],
          deletedKeys: [...deletes]
        },
        now
      })
    })
  }
}

/**
 * SQLite + CAS blob persistence for Code Mode `cm_log` replay state (`code_mode_replay_logs`).
 * Stores serialized `cm_log` JSON payloads in `CasBlobStore` via `log_blob_digest` so
 * updates and cascading session deletes automatically maintain exact `blobs.ref_count`.
 */
class CodeModeReplayRepo implements CodeModeReplayStorePort {
  constructor(
    private readonly deps: CodeModeRepoDependencies,
    private readonly binding?: CodeModeReplayBinding
  ) {}

  bind(
    sessionId: string,
    options?: Omit<CodeModeReplayBinding, 'sessionId'>
  ): CodeModeReplayStorePort {
    return new CodeModeReplayRepo(this.deps, { ...options, sessionId })
  }

  load(runId: string): CodeModeStoredReplayRecord | null {
    const db = this.deps.database.connection
    let row: CodeModeReplayRow | undefined
    if (this.binding) {
      const session = this.deps.findSession(this.binding.sessionId)
      const branchId = this.binding.branchId ?? session.active_branch_id
      row = prepareCached<[string, string, string], CodeModeReplayRow>(
        db,
        `SELECT id, session_id, branch_id, run_id, log_blob_digest
         FROM code_mode_replay_logs
         WHERE id = ? AND session_id = ? AND branch_id = ?`
      ).get(runId, session.id, branchId)
    } else {
      row = prepareCached<[string], CodeModeReplayRow>(
        db,
        `SELECT id, session_id, branch_id, run_id, log_blob_digest
         FROM code_mode_replay_logs
         WHERE id = ?`
      ).get(runId)
    }
    if (!row?.log_blob_digest) return null
    const rawText = this.deps.eventLog.blobs.getText(row.log_blob_digest)
    if (rawText === undefined) return null
    return CodeModeStoredReplayRecordSchema.parse(JSON.parse(rawText))
  }

  save(record: CodeModeStoredReplayRecord): void {
    const validated = CodeModeStoredReplayRecordSchema.parse(record)
    const serialized = JSON.stringify(validated)
    const contentDigest = sha256Utf8(serialized)
    const status = phaseToReplayDbStatus(validated.phase)

    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], CodeModeReplayRow>(
        db,
        'SELECT id, session_id, branch_id, run_id, log_blob_digest FROM code_mode_replay_logs WHERE id = ?'
      ).get(validated.runId)

      let sessionId: string
      let branchId: string
      let parentRunId: string | null = existing?.run_id ?? null

      if (this.binding) {
        const session = this.deps.findSession(this.binding.sessionId)
        sessionId = session.id
        branchId = this.binding.branchId ?? session.active_branch_id
        if (existing && existing.session_id !== sessionId) {
          throw new Error(
            `Code Mode replay log "${validated.runId}" belongs to a different session.`
          )
        }
        const candidateRunId = this.binding.getRunId?.() ?? null
        if (candidateRunId) {
          const existsRun = prepareCached<[string, string], { id: string }>(
            db,
            'SELECT id FROM runs WHERE id = ? AND session_id = ?'
          ).get(candidateRunId, sessionId)
          parentRunId = existsRun ? existsRun.id : null
        }
      } else if (existing) {
        sessionId = existing.session_id
        branchId = existing.branch_id
      } else {
        const runRow = prepareCached<[string], RunOwnerRow>(
          db,
          'SELECT session_id, branch_id FROM runs WHERE id = ?'
        ).get(validated.runId)
        if (!runRow) {
          throw new Error(
            'CodeModeReplayRepo.save requires bind(sessionId) or an existing run/replay row.'
          )
        }
        sessionId = runRow.session_id
        branchId = runRow.branch_id
        parentRunId = validated.runId
      }

      const now = validated.updatedAt || this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'code_mode_replay_committed',
        now
      })

      // Reuse unchanged digest without double-incrementing CAS ref_count (trigger only fires on digest change).
      const blobDigest =
        existing?.log_blob_digest === contentDigest && this.deps.eventLog.blobs.has(contentDigest)
          ? existing.log_blob_digest
          : this.deps.eventLog.blobs.putText(serialized, {
              encoding: 'json',
              txId,
              now,
              precomputedDigest: contentDigest
            }).digest

      if (existing) {
        prepareCached<[number, ReplayDbStatus, string, number, number, string]>(
          db,
          `UPDATE code_mode_replay_logs
           SET epoch = ?, status = ?, log_blob_digest = ?, updated_tx = ?, updated_at = ?
           WHERE id = ?`
        ).run(validated.epoch, status, blobDigest, txId, now, validated.runId)
      } else {
        const toolCallId = this.binding?.toolCallId ?? validated.runId
        const codeHash = this.binding?.codeHash ?? validated.fingerprint
        prepareCached<
          [
            string,
            string,
            string,
            string | null,
            string,
            string,
            number,
            ReplayDbStatus,
            string,
            number,
            number,
            number,
            number
          ]
        >(
          db,
          `INSERT INTO code_mode_replay_logs (
             id, session_id, branch_id, run_id, tool_call_id, code_hash, epoch, status,
             log_blob_digest, created_tx, updated_tx, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          validated.runId,
          sessionId,
          branchId,
          parentRunId,
          toolCallId,
          codeHash,
          validated.epoch,
          status,
          blobDigest,
          txId,
          txId,
          now,
          now
        )
      }

      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        branchId,
        runId: parentRunId,
        actor: this.deps.ownerId,
        action: 'code_mode_replay_committed',
        targetKind: 'code_mode_replay_log',
        targetId: validated.runId,
        details: {
          epoch: validated.epoch,
          status,
          entryCount: validated.entries.length,
          logBlobDigest: blobDigest
        },
        now
      })
    })
  }

  delete(runId: string): void {
    const db = this.deps.database.connection
    if (this.binding) {
      const session = this.deps.findSession(this.binding.sessionId)
      const branchId = this.binding.branchId ?? session.active_branch_id
      prepareCached<[string, string, string]>(
        db,
        'DELETE FROM code_mode_replay_logs WHERE id = ? AND session_id = ? AND branch_id = ?'
      ).run(runId, session.id, branchId)
      return
    }
    prepareCached<[string]>(db, 'DELETE FROM code_mode_replay_logs WHERE id = ?').run(runId)
  }
}

export {
  CodeModeReplayRepo,
  CodeModeStoreRepo,
  type CodeModeReplayBinding,
  type CodeModeRepoDependencies,
  type CodeModeStoreBinding
}
