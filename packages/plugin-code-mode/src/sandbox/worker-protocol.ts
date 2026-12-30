import type { MessagePort } from 'node:worker_threads'
import type { JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

import type {
  CodeModeErrorKind,
  CodeModeExecutionResult,
  CodeModeUnifiedRpcRequest,
  NormalizedCodeModeLimits
} from './types'

const WORKER_CONTROL_BUFFER_BYTES = 8
const CONTROL_SLOT_INTERRUPT = 0
const CONTROL_SLOT_PAUSED_IN_RPC = 1

const INTERRUPT_NONE = 0
const INTERRUPT_TIMEOUT = 1
const INTERRUPT_ABORT = 2
const INTERRUPT_CONSOLE_LIMIT = 3
const INTERRUPT_APPROVAL_PAUSE = 4
const INTERRUPT_MEMORY_LIMIT = 5

type WorkerInterruptReason =
  | typeof INTERRUPT_NONE
  | typeof INTERRUPT_TIMEOUT
  | typeof INTERRUPT_ABORT
  | typeof INTERRUPT_CONSOLE_LIMIT
  | typeof INTERRUPT_APPROVAL_PAUSE
  | typeof INTERRUPT_MEMORY_LIMIT

type CodeModeWorkerData = {
  readonly controlBuffer: SharedArrayBuffer
  readonly rpcPort: MessagePort
}

type PooledCodeModeWorkerData = {
  readonly pooled: true
}

type PoolHostToWorkerMessage =
  | {
      readonly type: 'lease'
      readonly leaseId: string
      readonly controlBuffer: SharedArrayBuffer
      readonly rpcPort: MessagePort
    }
  | { readonly type: 'shutdown' }

type PoolWorkerToHostMessage =
  | { readonly type: 'worker_ready' }
  | {
      readonly type: 'lease_settled'
      readonly leaseId: string
      readonly clean: boolean
    }

type CodeModeConsoleLineEntry = {
  readonly stream: 'stdout' | 'stderr'
  readonly line: string
}

type HostToWorkerMessage =
  | { readonly type: 'interrupt' }
  | {
      readonly type: 'run'
      readonly runId: string
      readonly code: string
      readonly manifest: CodeModeWorkerManifest
      readonly limits: NormalizedCodeModeLimits
      readonly fingerprint: string
    }
  | {
      readonly type: 'rpc_resolve'
      readonly callId: number
      readonly value: JsonValue
    }
  | {
      readonly type: 'rpc_resolve_json'
      readonly callId: number
      readonly valueJson: string
    }
  | {
      readonly type: 'rpc_reject'
      readonly callId: number
      readonly error: string
    }

type WorkerToHostMessage =
  | { readonly type: 'ready' }
  | {
      readonly type: 'rpc_call'
      readonly callId: number
      readonly request: CodeModeUnifiedRpcRequest
    }
  | {
      readonly type: 'console'
      readonly stream: 'stdout' | 'stderr'
      readonly line: string
    }
  | {
      readonly type: 'console_batch'
      readonly entries: readonly CodeModeConsoleLineEntry[]
    }
  | {
      readonly type: 'result'
      readonly runId: string
      readonly result: CodeModeExecutionResult
    }

const JsonObjectSchema = z.record(z.string(), z.json())

const CodeModeErrorKindSchema = z.enum([
  'runtime',
  'timeout',
  'aborted',
  'memory_limit',
  'rpc_limit'
])

const CodeModeUnifiedRpcRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('tool'),
    toolName: z.string(),
    args: JsonObjectSchema,
    namespace: z
      .enum(['tools', 'ws', 'obs', 'mem', 'skills', 'mcp', 'agents', 'tasks', 'store'])
      .optional(),
    method: z.string().optional()
  }),
  z.object({
    kind: z.literal('agent'),
    op: z.enum(['spawn', 'send', 'wait', 'stop', 'list']),
    args: JsonObjectSchema
  }),
  z.object({
    kind: z.literal('discover'),
    op: z.enum(['api', 'searchTools', 'describe']),
    args: JsonObjectSchema
  }),
  z.object({
    kind: z.literal('store'),
    op: z.enum(['get', 'set', 'delete', 'keys']),
    key: z.string().optional(),
    value: z.json().optional(),
    prefix: z.string().optional()
  })
])

// Project the host's full manifest before postMessage, then validate it again at worker ingress.
// Only RPC routing fields cross the boundary. Documentation and policy stay on the host.
const CodeModeWorkerManifestSchema = z.object({
  version: z.literal(1),
  tools: z.array(z.object({ method: z.string().min(1), toolName: z.string().min(1) })),
  mcpServers: z.array(
    z.object({
      serverSlug: z.string().min(1),
      methods: z.array(
        z.object({
          serverId: z.string().min(1),
          method: z.string().min(1),
          toolName: z.string().min(1),
          callToolName: z.string().min(1)
        })
      )
    })
  ),
  agents: z.array(z.enum(['spawn', 'send', 'wait', 'stop', 'list'])),
  store: z.array(z.enum(['get', 'set', 'delete', 'keys'])),
  discovery: z.array(z.enum(['api', 'searchTools', 'describe']))
})
type CodeModeWorkerManifest = z.infer<typeof CodeModeWorkerManifestSchema>

const NormalizedCodeModeLimitsSchema = z.object({
  timeoutMs: z.number(),
  maxMemoryBytes: z.number(),
  maxStackBytes: z.number(),
  maxRpcCalls: z.number(),
  maxConsoleBytes: z.number(),
  maxFatalConsoleBytes: z.number(),
  pauseTimeoutDuringRpc: z.boolean(),
  deterministic: z
    .object({
      seed: z.number(),
      baseEpochMs: z.number()
    })
    .optional()
})

const HostToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('interrupt') }),
  z.object({
    type: z.literal('run'),
    runId: z.string(),
    code: z.string(),
    manifest: CodeModeWorkerManifestSchema,
    limits: NormalizedCodeModeLimitsSchema,
    fingerprint: z.string()
  }),
  z.object({
    type: z.literal('rpc_resolve'),
    callId: z.number().int().positive(),
    value: z.json()
  }),
  z.object({
    type: z.literal('rpc_resolve_json'),
    callId: z.number().int().positive(),
    valueJson: z.string()
  }),
  z.object({
    type: z.literal('rpc_reject'),
    callId: z.number().int().positive(),
    error: z.string()
  })
])

const CodeModeExecutionResultSchema = z.object({
  ok: z.boolean(),
  value: z.json().optional(),
  error: z.string().optional(),
  errorKind: CodeModeErrorKindSchema.optional(),
  consoleOutput: z.string(),
  consoleTruncated: z.boolean(),
  rpcCalls: z.number(),
  durationMs: z.number(),
  fingerprint: z.string().optional()
})

const CodeModeConsoleLineEntrySchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  line: z.string()
})

const WorkerToHostMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({
    type: z.literal('rpc_call'),
    callId: z.number().int().positive(),
    request: CodeModeUnifiedRpcRequestSchema
  }),
  z.object({
    type: z.literal('console'),
    stream: z.enum(['stdout', 'stderr']),
    line: z.string()
  }),
  z.object({
    type: z.literal('console_batch'),
    entries: z.array(CodeModeConsoleLineEntrySchema)
  }),
  z.object({
    type: z.literal('result'),
    runId: z.string(),
    result: CodeModeExecutionResultSchema
  })
])

const PoolWorkerToHostMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('worker_ready') }),
  z.object({
    type: z.literal('lease_settled'),
    leaseId: z.string(),
    clean: z.boolean()
  })
])

type WorkerControlBuffer = {
  readonly buffer: SharedArrayBuffer
  readonly view: Int32Array
}

function createWorkerControlBuffer(): WorkerControlBuffer {
  const buffer = new SharedArrayBuffer(WORKER_CONTROL_BUFFER_BYTES)
  const view = new Int32Array(buffer)
  return { buffer, view }
}

/**
 * Atomically latches the first non-zero interrupt code into slot 0 of the shared
 * control buffer so QuickJS's interrupt handler observes it on the next bytecode check.
 */
function signalWorkerInterrupt(view: Int32Array, reason: WorkerInterruptReason): number {
  if (reason === INTERRUPT_NONE) return INTERRUPT_NONE
  const previous = Atomics.compareExchange(view, CONTROL_SLOT_INTERRUPT, INTERRUPT_NONE, reason)
  return previous === INTERRUPT_NONE ? reason : previous
}

function readWorkerInterrupt(view: Int32Array): number {
  return Atomics.load(view, CONTROL_SLOT_INTERRUPT)
}

function setWorkerPausedInRpc(view: Int32Array, paused: boolean): void {
  Atomics.store(view, CONTROL_SLOT_PAUSED_IN_RPC, paused ? 1 : 0)
}

function isWorkerPausedInRpc(view: Int32Array): boolean {
  return Atomics.load(view, CONTROL_SLOT_PAUSED_IN_RPC) === 1
}

function describeInterruptReason(
  reason: number,
  limits: Pick<NormalizedCodeModeLimits, 'timeoutMs' | 'maxMemoryBytes' | 'maxFatalConsoleBytes'>
): { readonly error: string; readonly errorKind: CodeModeErrorKind } | undefined {
  if (reason === INTERRUPT_TIMEOUT) {
    return {
      error: `Code execution timed out after ${limits.timeoutMs}ms.`,
      errorKind: 'timeout'
    }
  }
  if (reason === INTERRUPT_ABORT) {
    return { error: 'Code execution aborted.', errorKind: 'aborted' }
  }
  if (reason === INTERRUPT_APPROVAL_PAUSE) {
    return { error: 'Code execution paused for approval.', errorKind: 'aborted' }
  }
  if (reason === INTERRUPT_CONSOLE_LIMIT) {
    return {
      error: `Console output exceeded fatal ceiling (${limits.maxFatalConsoleBytes} bytes).`,
      errorKind: 'runtime'
    }
  }
  if (reason === INTERRUPT_MEMORY_LIMIT) {
    return {
      error: `Code execution exceeded memory limit (${limits.maxMemoryBytes} bytes).`,
      errorKind: 'memory_limit'
    }
  }
  return undefined
}

export {
  CONTROL_SLOT_INTERRUPT,
  CONTROL_SLOT_PAUSED_IN_RPC,
  type CodeModeConsoleLineEntry,
  type CodeModeWorkerData,
  type CodeModeWorkerManifest,
  CodeModeWorkerManifestSchema,
  createWorkerControlBuffer,
  describeInterruptReason,
  type HostToWorkerMessage,
  HostToWorkerMessageSchema,
  INTERRUPT_ABORT,
  INTERRUPT_APPROVAL_PAUSE,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_MEMORY_LIMIT,
  INTERRUPT_NONE,
  INTERRUPT_TIMEOUT,
  isWorkerPausedInRpc,
  type PooledCodeModeWorkerData,
  type PoolHostToWorkerMessage,
  type PoolWorkerToHostMessage,
  PoolWorkerToHostMessageSchema,
  readWorkerInterrupt,
  setWorkerPausedInRpc,
  signalWorkerInterrupt,
  WORKER_CONTROL_BUFFER_BYTES,
  type WorkerInterruptReason,
  type WorkerToHostMessage,
  WorkerToHostMessageSchema
}
