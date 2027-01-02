import type {
  ModelStepAccepted,
  ToolExecutionSettled,
  ToolExecutionStarted
} from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  type ChatMessage,
  canonicalizeJson,
  type ExecutionProfileSnapshot,
  type JsonObject,
  type JsonValue,
  type SessionSummary,
  type SteeringReceipt
} from '@mico/protocol'
import type {
  CompactionNoticeReason,
  ProviderUserMessage,
  SessionAuthorizationAuditRecord,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint
} from '../../ports/session-store'
import type { JsonlSessionStore } from '../tree/jsonl-session-store'
import type { SessionTree } from '../tree/session-tree'
import type { SessionTreeEntry } from '../tree/types'
import type { InMemoryObservationBackingStore } from './observation-backing'

const DEFAULT_SESSION_TITLE = 'New chat'
const UNKNOWN_TOOL_OUTCOME_MESSAGE =
  'A tool execution outcome is unknown. Inspect the workspace files and command results before starting a new request.'

type SessionSensitivityTier = NonNullable<StoredSessionTaint['sensitivityTier']>

interface SessionTaintState {
  privateDataRead: boolean
  untrustedExternalIngested: boolean
  sensitivityTier: SessionSensitivityTier
  taintedTurnId: string | null
}

function createInitialSessionTaint(): SessionTaintState {
  return {
    privateDataRead: false,
    untrustedExternalIngested: false,
    sensitivityTier: 'none',
    taintedTurnId: null
  }
}

interface InMemorySessionStoreOptions {
  createId?: () => string
  now?: () => number
}

interface CreateSessionInput {
  id?: string
  title?: string
  cwd?: string | null
  projectId?: string | null
  defaultProfile?: ExecutionProfileSnapshot | null
  tree?: SessionTree
  jsonlStore?: JsonlSessionStore
}

interface StoredAuthorizationAuditEntry extends SessionAuthorizationAuditRecord {
  readonly sessionId: string
  readonly runId?: string | null
}

interface CompactionNoticeRecord {
  sessionId: string
  throughSequence: number
  sourceDigest: string
  reason: CompactionNoticeReason
  message: string
  timestamp: number
}

interface AcceptedContextCheckpoint {
  checkpointEventId: string
}

interface RunReplayProjection {
  messages: ChatProviderMessage[]
  turnContextEnd: number
}

interface MessageTreeEntryExtra {
  displayMessage?: ChatMessage
  requestId?: string
}

type RunTimelineEvent =
  | { kind: 'model_step'; step: ModelStepAccepted }
  | { kind: 'continuation_injected'; text: string }
  | { kind: 'steering_applied'; id: string; text: string }

interface RunRecord {
  id: string
  turnId: string
  requestId: string
  profile: ExecutionProfileSnapshot
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  modelSteps: Map<number, ModelStepAccepted>
  startedTools: Map<string, ToolExecutionStarted>
  settledTools: Map<string, ToolExecutionSettled>
  timeline: RunTimelineEvent[]
  steeringReceiptIds: string[]
}

interface TurnRecord {
  id: string
  ordinal: number
  userMessage: ChatMessage
  contextMessages: ProviderUserMessage[] | undefined
  baseLeafId: string | null
  pinnedCheckpointCoverage: number
  runIds: string[]
}

interface CompactionBoundary {
  sequence: number
  leafId: string | null
}

interface ProjectedRunMessage {
  message: ChatProviderMessage
  isSteeringApplied?: boolean
}

interface SessionRecord {
  summary: SessionSummary
  tree: SessionTree
  jsonlStore?: JsonlSessionStore
  persistenceQueue: Promise<void>
  pendingPersistenceError: Error | null
  nextSequence: number
  nextTurnOrdinal: number
  activeRunId: string | null
  isCompacting: boolean
  turns: Map<string, TurnRecord>
  runs: Map<string, RunRecord>
  runsByRequestId: Map<string, string>
  orderedRunIds: string[]
  steeringReceipts: SteeringReceipt[]
  steeringById: Map<string, SteeringReceipt>
  steeringAppliedEntryIds: Set<string>
  compactionBoundaries: CompactionBoundary[]
  checkpointCoverageByEntryId: Map<string, number>
  compactionNotices: CompactionNoticeRecord[]
  taint: SessionTaintState
  constraints: StoredSessionConstraint[]
  contextFolds: StoredContextFold[]
  authorizationAudit: StoredAuthorizationAuditEntry[]
  observationStore: InMemoryObservationBackingStore
}

type ToJsonHost = {
  toJSON: (propertyKey: string) => JsonValue | undefined
}

function getObjectTag<T>(value: T): string {
  return Object.prototype.toString.call(value)
}

function isFunctionTag(tag: string): boolean {
  return (
    tag === '[object Function]' ||
    tag === '[object AsyncFunction]' ||
    tag === '[object GeneratorFunction]'
  )
}

function isOmittedTag<T>(value: T, tag: string): boolean {
  return value === undefined || tag === '[object Symbol]' || isFunctionTag(tag)
}

function resolveToJson<T>(value: T, key: string): T | JsonValue | undefined {
  if (value === null || value === undefined || Object(value) !== value) {
    return value
  }
  // SAFETY: Object(value) === value confirmed a non-null object reference.
  const obj = value as object
  if ('toJSON' in obj) {
    // SAFETY: `'toJSON' in obj` confirmed property presence; tag check below verifies callable function.
    const candidate = obj as Partial<ToJsonHost>
    if (isFunctionTag(getObjectTag(candidate.toJSON))) {
      // SAFETY: getObjectTag confirmed `toJSON` is a callable function.
      return (obj as ToJsonHost).toJSON(key)
    }
  }
  return value
}

function normalizeResolvedJsonValue<T>(value: T): JsonValue {
  if (value === null) return null
  if (value === true) return true
  if (value === false) return false

  const tag = getObjectTag(value)
  if (tag === '[object String]') return String(value)
  if (tag === '[object Boolean]') return JSON.stringify(value) === 'true'
  if (tag === '[object Number]') {
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }
  if (tag === '[object BigInt]') {
    throw new TypeError('Cannot serialize BigInt to canonical JSON.')
  }
  if (isOmittedTag(value, tag)) {
    throw new TypeError('Top-level value is not JSON-serializable.')
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const resolved = resolveToJson(item, String(index))
      const itemTag = getObjectTag(resolved)
      return isOmittedTag(resolved, itemTag) ? null : normalizeResolvedJsonValue(resolved)
    })
  }

  // SAFETY: non-null, non-array, non-primitive values have enumerable own string keys normalized below.
  const record = value as JsonObject
  const normalized: JsonObject = {}
  for (const propKey of Object.keys(record)) {
    const propVal = resolveToJson(record[propKey], propKey)
    const propTag = getObjectTag(propVal)
    if (isOmittedTag(propVal, propTag)) continue
    const normalizedVal = normalizeResolvedJsonValue(propVal)
    if (propKey === '__proto__') {
      Object.defineProperty(normalized, propKey, {
        value: normalizedVal,
        enumerable: true,
        configurable: true,
        writable: true
      })
    } else {
      normalized[propKey] = normalizedVal
    }
  }
  return normalized
}

function canonicalJson<T>(value: T): string {
  return canonicalizeJson(normalizeResolvedJsonValue(resolveToJson(value, '')))
}

function trackWrite<T>(session: SessionRecord, operation: Promise<T>): void {
  // Attach a rejection handler synchronously so a chained failure never triggers
  // an UnhandledPromiseRejection before persistenceQueue advances to await it.
  void operation.catch(() => {})
  session.persistenceQueue = session.persistenceQueue.then(async () => {
    try {
      await operation
    } catch (error) {
      if (session.pendingPersistenceError === null) {
        session.pendingPersistenceError = error instanceof Error ? error : new Error(String(error))
      }
    }
  })
}

function persistTreeEntry<T extends SessionTreeEntry>(session: SessionRecord, entry: T): T {
  if (session.jsonlStore) {
    trackWrite(session, session.jsonlStore.persistEntry(entry))
  }
  return entry
}

async function flushSession(session: SessionRecord): Promise<void> {
  await session.persistenceQueue
  if (session.pendingPersistenceError !== null) {
    const error = session.pendingPersistenceError
    session.pendingPersistenceError = null
    throw error
  }
}

function touchSession(session: SessionRecord, now: () => number): void {
  const timestamp = now()
  session.summary.updatedAt = timestamp
  session.summary.lastActivityAt = timestamp
}

function requireTurn(session: SessionRecord, turnId: string): TurnRecord {
  const turn = session.turns.get(turnId)
  if (!turn) throw new Error(`Turn does not exist: ${turnId}`)
  return turn
}

function requireRun(session: SessionRecord, runId: string): RunRecord {
  const run = session.runs.get(runId)
  if (!run) throw new Error(`Run does not exist: ${runId}`)
  return run
}

function cloneSummary(summary: SessionSummary): SessionSummary {
  return {
    id: summary.id,
    title: summary.title,
    projectId: summary.projectId ?? null,
    cwd: summary.cwd ?? null,
    defaultProfile: summary.defaultProfile ? { ...summary.defaultProfile } : null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    lastActivityAt: summary.lastActivityAt
  }
}

export type {
  AcceptedContextCheckpoint,
  CompactionBoundary,
  CompactionNoticeRecord,
  CreateSessionInput,
  InMemorySessionStoreOptions,
  MessageTreeEntryExtra,
  ProjectedRunMessage,
  RunRecord,
  RunReplayProjection,
  SessionRecord,
  SessionSensitivityTier,
  StoredAuthorizationAuditEntry,
  TurnRecord
}
export {
  canonicalJson,
  cloneSummary,
  createInitialSessionTaint,
  DEFAULT_SESSION_TITLE,
  flushSession,
  persistTreeEntry,
  requireRun,
  requireTurn,
  touchSession,
  UNKNOWN_TOOL_OUTCOME_MESSAGE
}
