import type { MessagePort } from 'node:worker_threads'
import * as z from 'zod'

import {
  type CodeModeErrorKind,
  JsonObjectSchema,
  JsonValueSchema,
  type NormalizedCodeModeLimits
} from '../contracts/limits'
import { CodeModeWorkerManifestSchema } from '../contracts/manifest'
import { AGENT_OPS, DISCOVERY_OPS, STORE_OPS } from '../contracts/rpc'

const WORKER_CONTROL_BUFFER_BYTES = 4
const CONTROL_SLOT_INTERRUPT = 0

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

const PooledWorkerInitDataSchema = z.object({
  mode: z.literal('pool'),
  workerId: z.number().int().nonnegative()
})

type PooledWorkerInitData = z.infer<typeof PooledWorkerInitDataSchema>

function isPooledWorkerInitData(
  value: PooledWorkerInitData | null | undefined
): value is PooledWorkerInitData {
  return PooledWorkerInitDataSchema.safeParse(value).success
}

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
    op: z.enum(AGENT_OPS),
    args: JsonObjectSchema
  }),
  z.object({
    kind: z.literal('discover'),
    op: z.enum(DISCOVERY_OPS),
    args: JsonObjectSchema
  }),
  z.object({
    kind: z.literal('store'),
    op: z.enum(STORE_OPS),
    key: z.string().optional(),
    value: JsonValueSchema.optional(),
    prefix: z.string().optional()
  })
])

const DeterministicConfigSchema = z.object({
  seed: z.number(),
  baseEpochMs: z.number()
})

const NormalizedCodeModeLimitsSchema = z.object({
  timeoutMs: z.number(),
  maxMemoryBytes: z.number(),
  maxStackBytes: z.number(),
  maxRpcCalls: z.number(),
  maxConsoleBytes: z.number(),
  maxFatalConsoleBytes: z.number(),
  pauseTimeoutDuringRpc: z.boolean(),
  deterministic: DeterministicConfigSchema.optional()
})

const LeaseStartPayloadSchema = z.object({
  type: z.literal('lease_start'),
  leaseId: z.string().min(1),
  code: z.string(),
  manifest: CodeModeWorkerManifestSchema,
  limits: NormalizedCodeModeLimitsSchema,
  deterministic: DeterministicConfigSchema.optional(),
  fingerprint: z.string()
})

type LeaseStartPayload = z.infer<typeof LeaseStartPayloadSchema>

type LeaseStartMessage = LeaseStartPayload & {
  readonly controlBuffer: SharedArrayBuffer
  readonly port: MessagePort
}

const HostToWorkerPortMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('interrupt') }),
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

type HostToWorkerPortMessage = z.infer<typeof HostToWorkerPortMessageSchema>

const CodeModeConsoleLineEntrySchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  line: z.string()
})

type CodeModeConsoleLineEntry = z.infer<typeof CodeModeConsoleLineEntrySchema>

const CodeModeExecutionResultSchema = z.object({
  ok: z.boolean(),
  value: JsonValueSchema.optional(),
  error: z.string().optional(),
  errorKind: CodeModeErrorKindSchema.optional(),
  consoleOutput: z.string(),
  consoleTruncated: z.boolean(),
  rpcCalls: z.number(),
  durationMs: z.number(),
  fingerprint: z.string().optional()
})

const WorkerToHostMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({
    type: z.literal('lease_settled'),
    leaseId: z.string().min(1),
    clean: z.boolean()
  }),
  z.object({
    type: z.literal('rpc_call'),
    callId: z.number().int().positive(),
    request: CodeModeUnifiedRpcRequestSchema
  }),
  z.object({
    type: z.literal('console'),
    entries: z.array(CodeModeConsoleLineEntrySchema)
  }),
  z.object({
    type: z.literal('result'),
    leaseId: z.string().min(1),
    result: CodeModeExecutionResultSchema
  }),
  z.object({
    type: z.literal('fatal'),
    leaseId: z.string().min(1),
    error: z.string()
  })
])

type WorkerToHostMessage = z.infer<typeof WorkerToHostMessageSchema>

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
 * Atomically latches the first non-zero interrupt code into slot 0 of the 4-byte shared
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
  type CodeModeConsoleLineEntry,
  createWorkerControlBuffer,
  describeInterruptReason,
  type HostToWorkerPortMessage,
  HostToWorkerPortMessageSchema,
  INTERRUPT_ABORT,
  INTERRUPT_APPROVAL_PAUSE,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_MEMORY_LIMIT,
  INTERRUPT_NONE,
  INTERRUPT_TIMEOUT,
  isPooledWorkerInitData,
  type LeaseStartMessage,
  type LeaseStartPayload,
  LeaseStartPayloadSchema,
  type PooledWorkerInitData,
  PooledWorkerInitDataSchema,
  readWorkerInterrupt,
  signalWorkerInterrupt,
  WORKER_CONTROL_BUFFER_BYTES,
  type WorkerControlBuffer,
  type WorkerInterruptReason,
  type WorkerToHostMessage,
  WorkerToHostMessageSchema
}
