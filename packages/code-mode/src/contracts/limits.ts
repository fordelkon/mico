import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

import type { CodeModeSdkBindingManifest } from './manifest'
import type { CodeModeUnifiedRpcRequest } from './rpc'

const DEFAULT_CODE_MODE_TIMEOUT_MS = 10_000
const MAX_CODE_MODE_TIMEOUT_MS = 30_000
const DEFAULT_CODE_MODE_MEMORY_BYTES = 32 * 1024 * 1024
const DEFAULT_CODE_MODE_STACK_BYTES = 512 * 1024
const DEFAULT_CODE_MODE_MAX_RPC_CALLS = 24
const DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES = 256 * 1024
const DEFAULT_CODE_MODE_FATAL_CONSOLE_MULTIPLIER = 16
const MIN_CODE_MODE_FATAL_CONSOLE_BYTES = 16 * 1024
const JOBS_PER_POLL = 50
const WORKER_RUNTIME_KIND = 'quickjs-wasm-worker'

const JsonValueSchema = z.json()
const JsonObjectSchema = z.record(z.string(), z.json())

type CodeModeDeterministicConfig = {
  readonly seed: number
  readonly baseEpochMs: number
}

type CodeModeExecutionLimits = {
  readonly timeoutMs?: number
  readonly maxMemoryBytes?: number
  readonly maxStackBytes?: number
  readonly maxRpcCalls?: number
  readonly maxConsoleBytes?: number
  /**
   * Fatal uncatchable console output ceiling in bytes. Once cumulative emitted console
   * output exceeds this limit, execution is terminated uncatchably via the VM interrupt
   * handler so `try/catch` loops cannot keep spinning unbounded output.
   */
  readonly maxFatalConsoleBytes?: number
  /**
   * Optional deterministic VM mode for `cm_log` replay: replaces `Math.random` with a
   * seeded mulberry32 PRNG, replaces `Date.now()` / no-arg `new Date()` with a monotonic
   * virtual clock advancing on RPC deliveries, and disables `WeakRef`/`FinalizationRegistry`.
   */
  readonly deterministic?: CodeModeDeterministicConfig
  /**
   * Pause the execution wall-clock timer while QuickJS is idle awaiting one or more
   * in-flight host bridge RPCs (default `true`). Caller `AbortSignal` always aborts immediately.
   */
  readonly pauseTimeoutDuringRpc?: boolean
  /** Optional 1:1 SDK binding manifest used by Worker QuickJS executors. */
  readonly sdkManifest?: CodeModeSdkBindingManifest
}

type NormalizedCodeModeLimits = {
  readonly timeoutMs: number
  readonly maxMemoryBytes: number
  readonly maxStackBytes: number
  readonly maxRpcCalls: number
  readonly maxConsoleBytes: number
  readonly maxFatalConsoleBytes: number
  readonly pauseTimeoutDuringRpc: boolean
  readonly deterministic?: CodeModeDeterministicConfig
}

type CodeModeErrorKind = 'runtime' | 'timeout' | 'aborted' | 'memory_limit' | 'rpc_limit'

type CodeModeExecutionResult = {
  readonly ok: boolean
  readonly value?: JsonValue
  readonly error?: string
  readonly errorKind?: CodeModeErrorKind
  readonly consoleOutput: string
  readonly consoleTruncated: boolean
  readonly rpcCalls: number
  readonly durationMs: number
  readonly fingerprint?: string
}

type CodeModeExecutionErrorInput = {
  readonly error: string
  readonly errorKind: CodeModeErrorKind
  readonly consoleOutput?: string
  readonly consoleTruncated?: boolean
  readonly rpcCalls?: number
  readonly durationMs: number
  readonly fingerprint?: string
}

interface CodeModeHostBridge {
  invoke(request: CodeModeUnifiedRpcRequest, signal: AbortSignal): Promise<JsonValue>
}

interface CodeModeSandboxExecutor {
  readonly runtimeKind: string
  execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult>
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isPlainJsonObject(value: JsonValue | undefined): value is JsonObject {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

function isMemoryLimitMessage(message: string): boolean {
  return /out of memory|memory limit/i.test(message)
}

function extractErrorMessage(cause: unknown, fallback = 'Unknown error.'): string {
  if (cause instanceof Error) {
    return cause.message || fallback
  }
  if (Object.prototype.toString.call(cause) === '[object String]') {
    const text = String(cause)
    return text.length > 0 ? text : fallback
  }
  return fallback
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

function resolveNormalizedLimits(limits: CodeModeExecutionLimits): NormalizedCodeModeLimits {
  const timeoutMs = Math.max(
    100,
    Math.min(MAX_CODE_MODE_TIMEOUT_MS, Math.trunc(limits.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS))
  )
  const maxMemoryBytes = Math.max(
    1024 * 1024,
    Math.trunc(limits.maxMemoryBytes ?? DEFAULT_CODE_MODE_MEMORY_BYTES)
  )
  const maxStackBytes = Math.max(
    64 * 1024,
    Math.trunc(limits.maxStackBytes ?? DEFAULT_CODE_MODE_STACK_BYTES)
  )
  const maxRpcCalls = Math.max(1, Math.trunc(limits.maxRpcCalls ?? DEFAULT_CODE_MODE_MAX_RPC_CALLS))
  const maxConsoleBytes = Math.max(
    1024,
    Math.trunc(limits.maxConsoleBytes ?? DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES)
  )
  const defaultFatalConsoleBytes = Math.max(
    MIN_CODE_MODE_FATAL_CONSOLE_BYTES,
    maxConsoleBytes * DEFAULT_CODE_MODE_FATAL_CONSOLE_MULTIPLIER
  )
  const maxFatalConsoleBytes =
    limits.maxFatalConsoleBytes !== undefined
      ? Math.max(maxConsoleBytes, Math.trunc(limits.maxFatalConsoleBytes))
      : defaultFatalConsoleBytes
  const pauseTimeoutDuringRpc = limits.pauseTimeoutDuringRpc !== false
  const deterministic =
    limits.deterministic !== undefined
      ? {
          seed: Math.trunc(limits.deterministic.seed) >>> 0,
          baseEpochMs: Math.trunc(limits.deterministic.baseEpochMs)
        }
      : undefined
  return {
    timeoutMs,
    maxMemoryBytes,
    maxStackBytes,
    maxRpcCalls,
    maxConsoleBytes,
    maxFatalConsoleBytes,
    pauseTimeoutDuringRpc,
    deterministic
  }
}

function makeExecutionErrorResult(input: CodeModeExecutionErrorInput): CodeModeExecutionResult {
  const base: CodeModeExecutionResult = {
    ok: false,
    error: input.error,
    errorKind: input.errorKind,
    consoleOutput: input.consoleOutput ?? '',
    consoleTruncated: input.consoleTruncated ?? false,
    rpcCalls: input.rpcCalls ?? 0,
    durationMs: input.durationMs
  }
  if (input.fingerprint !== undefined) {
    return { ...base, fingerprint: input.fingerprint }
  }
  return base
}

export {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionErrorInput,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  DEFAULT_CODE_MODE_FATAL_CONSOLE_MULTIPLIER,
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  extractErrorMessage,
  isJsonString,
  isMemoryLimitMessage,
  isPlainJsonObject,
  JOBS_PER_POLL,
  JsonObjectSchema,
  JsonValueSchema,
  MAX_CODE_MODE_TIMEOUT_MS,
  MIN_CODE_MODE_FATAL_CONSOLE_BYTES,
  makeExecutionErrorResult,
  type NormalizedCodeModeLimits,
  resolveNormalizedLimits,
  sliceUtf8Prefix,
  WORKER_RUNTIME_KIND,
  yieldToEventLoop
}
