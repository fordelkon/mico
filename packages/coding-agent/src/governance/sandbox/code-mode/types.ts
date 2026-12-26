import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { QuickJSHandle } from 'quickjs-emscripten'

const DEFAULT_CODE_MODE_TIMEOUT_MS = 10_000
const MAX_CODE_MODE_TIMEOUT_MS = 30_000
const DEFAULT_CODE_MODE_MEMORY_BYTES = 32 * 1024 * 1024
const DEFAULT_CODE_MODE_STACK_BYTES = 512 * 1024
const DEFAULT_CODE_MODE_MAX_RPC_CALLS = 24
const DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES = 256 * 1024
const DEFAULT_CODE_MODE_FATAL_CONSOLE_MULTIPLIER = 16
const MIN_CODE_MODE_FATAL_CONSOLE_BYTES = 16 * 1024
const JOBS_PER_POLL = 50
const RUNTIME_KIND = 'quickjs-wasm'

type CodeModeRpcRequest =
  | {
      readonly namespace: 'ws'
      readonly method: 'read' | 'glob' | 'grep' | 'planEdits' | 'applyEditPlan'
      readonly args: JsonObject
    }
  | {
      readonly namespace: 'obs'
      readonly method: 'search'
      readonly query: string
      readonly limit?: number
    }
  | {
      readonly namespace: 'obs'
      readonly method: 'readLines'
      readonly handle: string
      readonly start: number
      readonly end: number
    }
  | {
      readonly namespace: 'obs'
      readonly method: 'regex'
      readonly handle: string
      readonly pattern: string
    }
  | {
      readonly namespace: 'mem'
      readonly method: 'search'
      readonly args: JsonObject
    }
  | {
      readonly namespace: 'skills'
      readonly method: 'search'
      readonly args: JsonObject
    }
  | {
      readonly namespace: 'mcp'
      readonly method: 'search'
      readonly args: JsonObject
    }
  | {
      readonly namespace: 'mcp'
      readonly method: 'call'
      readonly serverId: string
      readonly tool: string
      readonly args: JsonObject
    }

interface CodeModeHostBridge {
  invoke(request: CodeModeRpcRequest, signal: AbortSignal): Promise<JsonValue>
}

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

interface CodeModeSandboxExecutor {
  readonly runtimeKind: string
  execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult>
}

type PristineIntrinsics = {
  readonly jsonObj: QuickJSHandle
  readonly jsonParseFn: QuickJSHandle
  readonly jsonStringifyFn: QuickJSHandle
  readonly promiseThenFn: QuickJSHandle
}

type SettledOutcome =
  | { readonly ok: true; readonly value?: JsonValue }
  | { readonly ok: false; readonly error: string; readonly errorKind: CodeModeErrorKind }

type FatalHostError = {
  readonly error: string
  readonly errorKind: CodeModeErrorKind
}

type MarshalResult =
  | { readonly ok: true; readonly handle: QuickJSHandle }
  | { readonly ok: false; readonly error: string }

type ExtractedJsonResult =
  { readonly ok: true; readonly value?: JsonValue } | { readonly ok: false; readonly error: string }

export {
  DEFAULT_CODE_MODE_FATAL_CONSOLE_MULTIPLIER,
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  JOBS_PER_POLL,
  MAX_CODE_MODE_TIMEOUT_MS,
  MIN_CODE_MODE_FATAL_CONSOLE_BYTES,
  RUNTIME_KIND,
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  type ExtractedJsonResult,
  type FatalHostError,
  type MarshalResult,
  type NormalizedCodeModeLimits,
  type PristineIntrinsics,
  type SettledOutcome
}
