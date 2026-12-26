import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { CodeModeNamespace } from '@mico/protocol'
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
const WORKER_RUNTIME_KIND = 'quickjs-wasm-worker'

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

type CodeModeAgentOp = 'spawn' | 'send' | 'wait' | 'stop' | 'list'
type CodeModeStoreOp = 'get' | 'set' | 'delete' | 'keys'
type CodeModeDiscoverOp = 'api' | 'searchTools' | 'describe'

type CodeModeUnifiedRpcRequest =
  | {
      readonly kind: 'tool'
      readonly toolName: string
      readonly args: JsonObject
      readonly namespace?: CodeModeNamespace
      readonly method?: string
    }
  | {
      readonly kind: 'agent'
      readonly op: CodeModeAgentOp
      readonly args: JsonObject
    }
  | {
      readonly kind: 'discover'
      readonly op: CodeModeDiscoverOp
      readonly args: JsonObject
    }
  | {
      readonly kind: 'store'
      readonly op: CodeModeStoreOp
      readonly key?: string
      readonly value?: JsonValue
      readonly prefix?: string
    }

type CodeModeAnyRpcRequest = CodeModeRpcRequest | CodeModeUnifiedRpcRequest

function isUnifiedCodeModeRpcRequest(
  request: CodeModeAnyRpcRequest
): request is CodeModeUnifiedRpcRequest {
  return 'kind' in request
}

type CodeModeToolMethodBinding = {
  readonly namespace: 'tools'
  readonly method: string
  readonly toolName: string
  readonly description: string
  readonly inputTs: string
  readonly outputTs: string
  readonly requiredArgs: boolean
  readonly readOnly?: boolean
  readonly openWorld?: boolean
}

type CodeModeMcpMethodBinding = {
  readonly namespace: 'mcp'
  readonly serverSlug: string
  readonly serverId: string
  readonly serverName: string
  readonly method: string
  readonly toolName: string
  readonly callToolName: string
  readonly description: string
  readonly inputTs: string
  readonly outputTs: string
  readonly requiredArgs: boolean
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
}

type CodeModeMcpServerBinding = {
  readonly serverSlug: string
  readonly serverId: string
  readonly serverName: string
  readonly methods: readonly CodeModeMcpMethodBinding[]
}

/**
 * Full JSON-serializable host manifest, including on-demand type information.
 * QuickJS workers receive only the routing fields needed to install these bindings.
 */
type CodeModeSdkBindingManifest = {
  readonly version: 1
  readonly tools: readonly CodeModeToolMethodBinding[]
  readonly mcpServers: readonly CodeModeMcpServerBinding[]
  readonly agents: readonly CodeModeAgentOp[]
  readonly store: readonly CodeModeStoreOp[]
  readonly discovery: readonly CodeModeDiscoverOp[]
}

interface CodeModeHostBridge<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> {
  invoke(request: TReq, signal: AbortSignal): Promise<JsonValue>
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

interface CodeModeSandboxExecutor<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> {
  readonly runtimeKind: string
  execute(
    code: string,
    hostBridge: CodeModeHostBridge<TReq>,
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
  isUnifiedCodeModeRpcRequest,
  JOBS_PER_POLL,
  MAX_CODE_MODE_TIMEOUT_MS,
  MIN_CODE_MODE_FATAL_CONSOLE_BYTES,
  RUNTIME_KIND,
  WORKER_RUNTIME_KIND,
  type CodeModeAgentOp,
  type CodeModeAnyRpcRequest,
  type CodeModeDeterministicConfig,
  type CodeModeDiscoverOp,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeMcpMethodBinding,
  type CodeModeMcpServerBinding,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  type CodeModeSdkBindingManifest,
  type CodeModeStoreOp,
  type CodeModeToolMethodBinding,
  type CodeModeUnifiedRpcRequest,
  type ExtractedJsonResult,
  type FatalHostError,
  type MarshalResult,
  type NormalizedCodeModeLimits,
  type PristineIntrinsics,
  type SettledOutcome
}
