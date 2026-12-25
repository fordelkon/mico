import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule
} from 'quickjs-emscripten'
import * as z from 'zod'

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

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV1A_64_PRIME = 0x100000001b3n
const FNV1A_64_MASK = 0xffffffffffffffffn

const JsonValueSchema = z.json()
const JsonObjectSchema = z.record(z.string(), z.json())

/**
 * Deterministic prelude installing mulberry32 PRNG (`Math.random`), a monotonic
 * virtual clock (`Date.now()` / `new Date()`), and removing non-deterministic GC
 * introspection APIs (`WeakRef`, `FinalizationRegistry`).
 */
const DETERMINISTIC_PRELUDE_FACTORY_SOURCE = `(function __micoInstallDeterministic(__getNow, __seed) {
  "use strict";
  const imul = Math.imul;
  let state = (__seed >>> 0);
  const nextRandom = function random() {
    state = (state + 0x6d2b79f5) | 0;
    let t = imul(state ^ (state >>> 15), 1 | state);
    t = (t + imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Object.defineProperty(Math, 'random', {
    value: nextRandom,
    writable: false,
    enumerable: false,
    configurable: false
  });

  const OriginalDate = Date;
  const reflectConstruct = Reflect.construct;
  function DeterministicDate(...args) {
    if (!new.target) {
      return new OriginalDate(__getNow()).toString();
    }
    const effectiveArgs = args.length === 0 ? [__getNow()] : args;
    return reflectConstruct(OriginalDate, effectiveArgs, new.target);
  }
  DeterministicDate.prototype = OriginalDate.prototype;
  Object.defineProperty(OriginalDate.prototype, 'constructor', {
    value: DeterministicDate,
    writable: true,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(DeterministicDate, 'length', {
    value: 7,
    writable: false,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(DeterministicDate, 'name', {
    value: 'Date',
    writable: false,
    enumerable: false,
    configurable: true
  });
  DeterministicDate.now = function now() {
    return __getNow();
  };
  DeterministicDate.parse = OriginalDate.parse;
  DeterministicDate.UTC = OriginalDate.UTC;
  Object.defineProperty(globalThis, 'Date', {
    value: DeterministicDate,
    writable: true,
    enumerable: false,
    configurable: true
  });

  delete globalThis.WeakRef;
  delete globalThis.FinalizationRegistry;
})`

/**
 * Strict realm prototype lockdown executed before user code:
 * - BFS-freezes built-in prototypes, namespaces, and constructors reachable from `globalThis`
 *   (without freezing `globalThis` itself so user scripts can declare globals freely).
 * - Explicitly includes hidden intrinsics (`GeneratorFunction`, `AsyncFunction`,
 *   `AsyncGeneratorFunction`, `%TypedArray%`, iterator prototypes).
 * - Installs override-mistake-safe accessors for `constructor`, `name`, `message`,
 *   `toString`, `valueOf`, and `toJSON` so user scripts can subclass `Error` or define
 *   instance overrides while prototype poisoning throws `TypeError`.
 */
const PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE = `(function __micoLockdown() {
  "use strict";
  const defineProperty = Object.defineProperty;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getOwnPropertyNames = Object.getOwnPropertyNames;
  const getOwnPropertySymbols = Object.getOwnPropertySymbols;
  const getPrototypeOf = Object.getPrototypeOf;
  const freeze = Object.freeze;
  const isFrozen = Object.isFrozen;
  const TypeErrorCtor = TypeError;

  const overrideSafeNames = [
    'constructor',
    'name',
    'message',
    'toString',
    'valueOf',
    'toJSON'
  ];

  const visited = new Set();
  const queue = [];

  const enqueue = (candidate) => {
    if (candidate === null || candidate === undefined) return;
    if (candidate === globalThis) return;
    const kind = typeof candidate;
    if (kind !== 'object' && kind !== 'function') return;
    if (visited.has(candidate)) return;
    visited.add(candidate);
    queue.push(candidate);
  };

  for (const key of getOwnPropertyNames(globalThis)) {
    const desc = getOwnPropertyDescriptor(globalThis, key);
    if (!desc) continue;
    enqueue(desc.value);
    enqueue(desc.get);
    enqueue(desc.set);
  }
  for (const sym of getOwnPropertySymbols(globalThis)) {
    const desc = getOwnPropertyDescriptor(globalThis, sym);
    if (!desc) continue;
    enqueue(desc.value);
    enqueue(desc.get);
    enqueue(desc.set);
  }

  // Hidden intrinsics not directly attached to globalThis.
  try { enqueue(getPrototypeOf(function* () {})); } catch {}
  try { enqueue(getPrototypeOf(async function () {})); } catch {}
  try { enqueue(getPrototypeOf(async function* () {})); } catch {}
  try { enqueue(getPrototypeOf((function* () {})())); } catch {}
  try { enqueue(getPrototypeOf((async function* () {})())); } catch {}
  try { enqueue(getPrototypeOf(Int8Array)); } catch {}
  try { enqueue(getPrototypeOf([][Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(''[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new Map()[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new Set()[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new RegExp('a')[Symbol.matchAll]('a'))); } catch {}

  const installOverrideSafeSetter = (target, prop) => {
    const desc = getOwnPropertyDescriptor(target, prop);
    if (!desc || !desc.configurable || !('value' in desc)) return;
    const capturedValue = desc.value;
    const getter = function () {
      return capturedValue;
    };
    const setter = function (nextValue) {
      if (this === target) {
        throw new TypeErrorCtor("Cannot assign to read only property '" + prop + "'");
      }
      if (this === null || this === undefined) {
        throw new TypeErrorCtor("Cannot set property '" + prop + "' on null or undefined");
      }
      defineProperty(this, prop, {
        value: nextValue,
        writable: true,
        enumerable: true,
        configurable: true
      });
    };
    freeze(getter);
    freeze(setter);
    defineProperty(target, prop, {
      get: getter,
      set: setter,
      enumerable: desc.enumerable,
      configurable: false
    });
  };

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    try {
      enqueue(getPrototypeOf(current));
    } catch {}
    for (const key of getOwnPropertyNames(current)) {
      let desc;
      try {
        desc = getOwnPropertyDescriptor(current, key);
      } catch {
        continue;
      }
      if (!desc) continue;
      enqueue(desc.value);
      enqueue(desc.get);
      enqueue(desc.set);
    }
    for (const sym of getOwnPropertySymbols(current)) {
      let desc;
      try {
        desc = getOwnPropertyDescriptor(current, sym);
      } catch {
        continue;
      }
      if (!desc) continue;
      enqueue(desc.value);
      enqueue(desc.get);
      enqueue(desc.set);
    }
  }

  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    if (isFrozen(current)) continue;
    for (let j = 0; j < overrideSafeNames.length; j += 1) {
      try {
        installOverrideSafeSetter(current, overrideSafeNames[j]);
      } catch {}
    }
    try {
      freeze(current);
    } catch {}
  }
})();`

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

let cachedQuickJsModule: Promise<QuickJSWASMModule> | undefined

function loadQuickJsModule(): Promise<QuickJSWASMModule> {
  if (cachedQuickJsModule === undefined) {
    cachedQuickJsModule = getQuickJS().catch((error) => {
      cachedQuickJsModule = undefined
      throw error
    })
  }
  return cachedQuickJsModule
}

function fnv1a64Hex(input: string): string {
  const bytes = Buffer.from(input, 'utf8')
  let hash = FNV1A_64_OFFSET_BASIS
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i])
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}

function resolveNormalizedLimits(limits: CodeModeExecutionLimits) {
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

/**
 * Computes a deterministic FNV-1a 64-bit runtime fingerprint covering runtime kind,
 * normalized configuration, prelude sources, and deterministic VM seed/clock settings.
 */
function computeCodeModeRuntimeFingerprint(
  limits: CodeModeExecutionLimits,
  runtimeKind = RUNTIME_KIND
): string {
  const normalized = resolveNormalizedLimits(limits)
  const payload = JSON.stringify({
    runtimeKind,
    jobsPerPoll: JOBS_PER_POLL,
    maxMemoryBytes: normalized.maxMemoryBytes,
    maxStackBytes: normalized.maxStackBytes,
    maxRpcCalls: normalized.maxRpcCalls,
    maxConsoleBytes: normalized.maxConsoleBytes,
    maxFatalConsoleBytes: normalized.maxFatalConsoleBytes,
    deterministic: normalized.deterministic ?? null,
    lockdownPrelude: PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE,
    deterministicPrelude:
      normalized.deterministic !== undefined ? DETERMINISTIC_PRELUDE_FACTORY_SOURCE : null
  })
  return `fnv1a64:${fnv1a64Hex(payload)}`
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

function isMemoryLimitMessage(message: string): boolean {
  return /out of memory|memory limit/i.test(message)
}

function safeDispose(handle: QuickJSHandle | undefined): void {
  if (handle !== undefined && handle.alive) {
    handle.dispose()
  }
}

function capturePristineIntrinsics(context: QuickJSContext): PristineIntrinsics {
  const jsonObj = context.getProp(context.global, 'JSON')
  const jsonParseFn = context.getProp(jsonObj, 'parse')
  const jsonStringifyFn = context.getProp(jsonObj, 'stringify')
  const promiseCtor = context.getProp(context.global, 'Promise')
  const promiseProto = context.getProp(promiseCtor, 'prototype')
  const promiseThenFn = context.getProp(promiseProto, 'then')
  promiseProto.dispose()
  promiseCtor.dispose()
  return { jsonObj, jsonParseFn, jsonStringifyFn, promiseThenFn }
}

function disposePristineIntrinsics(intrinsics: PristineIntrinsics | undefined): void {
  if (intrinsics === undefined) return
  safeDispose(intrinsics.promiseThenFn)
  safeDispose(intrinsics.jsonStringifyFn)
  safeDispose(intrinsics.jsonParseFn)
  safeDispose(intrinsics.jsonObj)
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function getRuntimeMemoryUsedBytes(runtime: QuickJSRuntime, context: QuickJSContext): number {
  try {
    const usageHandle = runtime.computeMemoryUsage()
    try {
      const usedHandle = context.getProp(usageHandle, 'memory_used_size')
      try {
        const used = context.getNumber(usedHandle)
        return Number.isFinite(used) ? used : 0
      } finally {
        usedHandle.dispose()
      }
    } finally {
      usageHandle.dispose()
    }
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

function extractErrorMessage(
  context: QuickJSContext,
  errHandle: QuickJSHandle | undefined
): string {
  if (errHandle === undefined) return 'Unknown QuickJS execution error.'
  try {
    const kind = context.typeof(errHandle)
    if (kind === 'string') return context.getString(errHandle)
    if (kind === 'object') {
      const nameHandle = context.getProp(errHandle, 'name')
      const messageHandle = context.getProp(errHandle, 'message')
      try {
        const name = context.typeof(nameHandle) === 'string' ? context.getString(nameHandle) : ''
        const message =
          context.typeof(messageHandle) === 'string' ? context.getString(messageHandle) : ''
        if (name && message) return `${name}: ${message}`
        if (message) return message
        if (name) return name
      } finally {
        nameHandle.dispose()
        messageHandle.dispose()
      }
    }
    const dumped = JsonValueSchema.safeParse(context.dump(errHandle))
    if (dumped.success) {
      return isJsonString(dumped.data) ? dumped.data : JSON.stringify(dumped.data)
    }
    return 'QuickJS runtime error.'
  } catch {
    return 'QuickJS runtime error (out of memory or unprintable exception).'
  }
}

function extractJsonValue(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  handle: QuickJSHandle | undefined
): ExtractedJsonResult {
  if (handle === undefined) return { ok: true, value: undefined }
  const kind = context.typeof(handle)
  if (kind === 'undefined') return { ok: true, value: undefined }
  if (kind === 'string') return { ok: true, value: context.getString(handle) }
  if (kind === 'number') {
    const num = context.getNumber(handle)
    return Number.isFinite(num) ? { ok: true, value: num } : { ok: true, value: null }
  }
  if (kind === 'boolean') {
    const dumped = z.boolean().safeParse(context.dump(handle))
    return dumped.success
      ? { ok: true, value: dumped.data }
      : { ok: false, error: 'Invalid boolean value.' }
  }
  const stringified = context.callFunction(intrinsics.jsonStringifyFn, intrinsics.jsonObj, handle)
  if (stringified.error) {
    const msg = extractErrorMessage(context, stringified.error)
    stringified.error.dispose()
    return { ok: false, error: `Value is not JSON-serializable: ${msg}` }
  }
  const rawHandle = stringified.value
  try {
    if (context.typeof(rawHandle) !== 'string') {
      return { ok: false, error: 'Value must be JSON-serializable.' }
    }
    const rawJson = context.getString(rawHandle)
    const parsed = JsonValueSchema.safeParse(JSON.parse(rawJson))
    if (!parsed.success) {
      return { ok: false, error: 'Value is not valid JSON.' }
    }
    return { ok: true, value: parsed.data }
  } catch {
    return { ok: false, error: 'Failed to decode JSON value from sandbox.' }
  } finally {
    rawHandle.dispose()
  }
}

function extractOptionalJsonObjectArg(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  handle: QuickJSHandle | undefined,
  label: string
):
  | { readonly ok: true; readonly args: JsonObject }
  | { readonly ok: false; readonly error: string } {
  if (handle === undefined || context.typeof(handle) === 'undefined') {
    return { ok: true, args: {} }
  }
  const extracted = extractJsonValue(context, intrinsics, handle)
  if (!extracted.ok) return { ok: false, error: `${label}: ${extracted.error}` }
  const parsed = JsonObjectSchema.safeParse(extracted.value)
  if (!parsed.success) {
    return { ok: false, error: `${label} must be a plain JSON object.` }
  }
  return { ok: true, args: parsed.data }
}

function extractRequiredStringArg(
  context: QuickJSContext,
  handle: QuickJSHandle | undefined,
  label: string
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  if (handle === undefined || context.typeof(handle) !== 'string') {
    return { ok: false, error: `${label} must be a string.` }
  }
  return { ok: true, value: context.getString(handle) }
}

function extractRequiredNumberArg(
  context: QuickJSContext,
  handle: QuickJSHandle | undefined,
  label: string
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string } {
  if (handle === undefined || context.typeof(handle) !== 'number') {
    return { ok: false, error: `${label} must be a finite number.` }
  }
  const num = context.getNumber(handle)
  if (!Number.isFinite(num)) {
    return { ok: false, error: `${label} must be a finite number.` }
  }
  return { ok: true, value: num }
}

function formatConsoleArg(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  handle: QuickJSHandle
): string {
  const kind = context.typeof(handle)
  if (kind === 'string') return context.getString(handle)
  if (kind === 'undefined') return 'undefined'
  if (kind === 'number') return String(context.getNumber(handle))
  if (kind === 'boolean') {
    const parsed = z.boolean().safeParse(context.dump(handle))
    return parsed.success ? String(parsed.data) : 'false'
  }
  if (kind === 'function') return '[Function]'
  if (kind === 'symbol') return '[Symbol]'
  if (kind === 'bigint') return String(context.getBigInt(handle))
  const stringified = context.callFunction(intrinsics.jsonStringifyFn, intrinsics.jsonObj, handle)
  if (stringified.error) {
    stringified.error.dispose()
    return '[Unserializable]'
  }
  const strHandle = stringified.value
  try {
    return context.typeof(strHandle) === 'string' ? context.getString(strHandle) : '[Object]'
  } finally {
    strHandle.dispose()
  }
}

function marshalJsonToQuickJs(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  value: JsonValue
): MarshalResult {
  try {
    const serialized = JSON.stringify(value)
    const strHandle = context.newString(serialized)
    try {
      const parsed = context.callFunction(intrinsics.jsonParseFn, intrinsics.jsonObj, strHandle)
      if (parsed.error) {
        const msg = extractErrorMessage(context, parsed.error)
        parsed.error.dispose()
        return { ok: false, error: msg }
      }
      return { ok: true, handle: parsed.value }
    } finally {
      strHandle.dispose()
    }
  } catch {
    return {
      ok: false,
      error: 'Failed to marshal host response into QuickJS (memory limit exceeded).'
    }
  }
}

function attachNamespaceMethod(
  context: QuickJSContext,
  target: QuickJSHandle,
  name: string,
  fn: (...args: QuickJSHandle[]) => QuickJSHandle | void
): void {
  const fnHandle = context.newFunction(name, (...args) => fn(...args))
  context.setProp(target, name, fnHandle)
  fnHandle.dispose()
}

function createRejectedPromiseHandle(context: QuickJSContext, message: string): QuickJSHandle {
  const deferred = context.newPromise()
  const errHandle = context.newError(message)
  deferred.reject(errHandle)
  errHandle.dispose()
  return deferred.handle
}

function installDeterministicPrelude(
  context: QuickJSContext,
  seed: number,
  getVirtualNow: () => number
): string | null {
  const factoryEval = context.evalCode(
    DETERMINISTIC_PRELUDE_FACTORY_SOURCE,
    'code-mode-deterministic-prelude.js',
    { type: 'global' }
  )
  if (factoryEval.error) {
    const msg = extractErrorMessage(context, factoryEval.error)
    factoryEval.error.dispose()
    return `Deterministic prelude initialization failed: ${msg}`
  }
  const factoryHandle = factoryEval.value
  const getNowHandle = context.newFunction('__micoGetVirtualNow', () =>
    context.newNumber(getVirtualNow())
  )
  const seedHandle = context.newNumber(seed)
  try {
    const invokeResult = context.callFunction(
      factoryHandle,
      context.undefined,
      getNowHandle,
      seedHandle
    )
    if (invokeResult.error) {
      const msg = extractErrorMessage(context, invokeResult.error)
      invokeResult.error.dispose()
      return `Deterministic prelude activation failed: ${msg}`
    }
    invokeResult.value.dispose()
    return null
  } finally {
    seedHandle.dispose()
    getNowHandle.dispose()
    factoryHandle.dispose()
  }
}

function installPrototypeLockdownPrelude(context: QuickJSContext): string | null {
  const evalResult = context.evalCode(
    PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE,
    'code-mode-lockdown-prelude.js',
    { type: 'global' }
  )
  if (evalResult.error) {
    const msg = extractErrorMessage(context, evalResult.error)
    evalResult.error.dispose()
    return `Prototype lockdown initialization failed: ${msg}`
  }
  evalResult.value.dispose()
  return null
}

/**
 * Embedded QuickJS-WASM Code-Mode runtime.
 *
 * Each invocation creates a brand-new `QuickJSRuntime` + `QuickJSContext` with strict
 * memory, stack, CPU interrupt, bounded microtask polling, prototype lockdown,
 * RPC-count, uncatchable console-output caps, optional deterministic PRNG/clock mode,
 * and pausable wall-clock execution timers during host bridge RPCs.
 */
class QuickJsWasmCodeExecutor implements CodeModeSandboxExecutor {
  readonly runtimeKind = RUNTIME_KIND

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now()
    const normalized = resolveNormalizedLimits(limits)
    const {
      timeoutMs,
      maxMemoryBytes,
      maxStackBytes,
      maxRpcCalls,
      maxConsoleBytes,
      maxFatalConsoleBytes,
      pauseTimeoutDuringRpc,
      deterministic
    } = normalized
    const fingerprint = computeCodeModeRuntimeFingerprint(limits, this.runtimeKind)

    if (signal.aborted) {
      return {
        ok: false,
        error: 'Code execution aborted.',
        errorKind: 'aborted',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    }

    const wasm = await loadQuickJsModule()

    let runtime: QuickJSRuntime | undefined
    let context: QuickJSContext | undefined
    let intrinsics: PristineIntrinsics | undefined
    const pendingDeferreds = new Set<QuickJSDeferredPromise>()
    const execAbortController = new AbortController()

    let disposed = false
    let timedOut = false
    let aborted = false
    let memoryLimitExceeded = false
    let fatalHostError: FatalHostError | undefined
    let rpcCalls = 0
    let activeRpcCount = 0
    let rpcLimitHit = false
    let consoleBytes = 0
    let totalConsoleBytes = 0
    let consoleTruncated = false
    const consoleChunks: string[] = []
    let settledOutcome: SettledOutcome | undefined
    let wakeupRequested = false
    let wakeupResolve: (() => void) | undefined

    let virtualClockMs = deterministic !== undefined ? deterministic.baseEpochMs : undefined

    // Pausable execution wall-clock timer: ticks while QuickJS runs bytecode/microtasks
    // and pauses while QuickJS is idle awaiting host RPCs (when pauseTimeoutDuringRpc is true).
    let remainingBudgetMs = timeoutMs
    let timerRunningSince: number | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    const notifyWakeup = (): void => {
      if (wakeupResolve !== undefined) {
        const resolve = wakeupResolve
        wakeupResolve = undefined
        wakeupRequested = false
        resolve()
      } else {
        wakeupRequested = true
      }
    }

    const waitForWakeup = (): Promise<void> => {
      if (wakeupRequested) {
        wakeupRequested = false
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        wakeupResolve = resolve
      })
    }

    const getRemainingBudgetMs = (): number => {
      if (timerRunningSince === undefined) return remainingBudgetMs
      return remainingBudgetMs - Math.max(0, Date.now() - timerRunningSince)
    }

    const pauseBudgetTimer = (): void => {
      if (timerRunningSince === undefined) return
      const elapsed = Math.max(0, Date.now() - timerRunningSince)
      remainingBudgetMs = Math.max(0, remainingBudgetMs - elapsed)
      timerRunningSince = undefined
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
    }

    const startBudgetTimer = (): void => {
      if (disposed || timedOut || aborted || fatalHostError !== undefined) return
      if (timerRunningSince !== undefined) return
      if (remainingBudgetMs <= 0) {
        timedOut = true
        execAbortController.abort()
        notifyWakeup()
        return
      }
      timerRunningSince = Date.now()
      timeoutTimer = setTimeout(() => {
        remainingBudgetMs = 0
        timerRunningSince = undefined
        timeoutTimer = undefined
        timedOut = true
        execAbortController.abort()
        notifyWakeup()
      }, remainingBudgetMs)
    }

    const isBudgetExhausted = (): boolean => {
      if (timedOut) return true
      if (timerRunningSince === undefined) return false
      if (getRemainingBudgetMs() <= 0) {
        remainingBudgetMs = 0
        timedOut = true
        return true
      }
      return false
    }

    const triggerFatalHostError = (error: string, errorKind: CodeModeErrorKind): void => {
      if (fatalHostError === undefined) {
        fatalHostError = { error, errorKind }
        execAbortController.abort()
        notifyWakeup()
      }
    }

    const onCallerAbort = (): void => {
      aborted = true
      execAbortController.abort()
      notifyWakeup()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    const buildConsoleOutput = (): string => consoleChunks.join('')

    const makeErrorResult = (
      error: string,
      errorKind: CodeModeErrorKind
    ): CodeModeExecutionResult => ({
      ok: false,
      error,
      errorKind,
      consoleOutput: buildConsoleOutput(),
      consoleTruncated,
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    })

    const checkTerminalInterruption = (): CodeModeExecutionResult | undefined => {
      if (aborted || signal.aborted) {
        aborted = true
        return makeErrorResult('Code execution aborted.', 'aborted')
      }
      if (fatalHostError !== undefined) {
        return makeErrorResult(fatalHostError.error, fatalHostError.errorKind)
      }
      if (memoryLimitExceeded) {
        return makeErrorResult(
          `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
          'memory_limit'
        )
      }
      if (timedOut || isBudgetExhausted()) {
        return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
      }
      return undefined
    }

    const classifyRuntimeError = (message: string): CodeModeErrorKind => {
      if (aborted) return 'aborted'
      if (fatalHostError !== undefined) return fatalHostError.errorKind
      if (memoryLimitExceeded) return 'memory_limit'
      if (timedOut) return 'timeout'
      if (isMemoryLimitMessage(message)) return 'memory_limit'
      if (rpcLimitHit && message.includes('RPC call limit exceeded')) return 'rpc_limit'
      return 'runtime'
    }

    try {
      runtime = wasm.newRuntime()
      runtime.setMemoryLimit(maxMemoryBytes)
      runtime.setMaxStackSize(maxStackBytes)

      context = runtime.newContext()
      const vm = context
      const vmRuntime = runtime
      const vmIntrinsics = capturePristineIntrinsics(vm)
      intrinsics = vmIntrinsics

      const checkMemoryLimitExceeded = (): boolean => {
        if (memoryLimitExceeded) return true
        if (getRuntimeMemoryUsedBytes(vmRuntime, vm) > maxMemoryBytes) {
          memoryLimitExceeded = true
          return true
        }
        return false
      }

      vmRuntime.setInterruptHandler(() => {
        if (signal.aborted || aborted) {
          aborted = true
          return true
        }
        if (fatalHostError !== undefined) {
          return true
        }
        if (isBudgetExhausted()) {
          return true
        }
        if (checkMemoryLimitExceeded()) {
          return true
        }
        return false
      })

      const appendConsoleLine = (line: string): void => {
        const entry = consoleChunks.length > 0 ? `\n${line}` : line
        const entryBytes = Buffer.byteLength(entry, 'utf8')
        totalConsoleBytes += entryBytes
        if (totalConsoleBytes > maxFatalConsoleBytes) {
          consoleTruncated = true
          triggerFatalHostError(
            `Console output exceeded fatal ceiling (${maxFatalConsoleBytes} bytes).`,
            'runtime'
          )
          return
        }
        if (consoleTruncated) return
        if (consoleBytes + entryBytes <= maxConsoleBytes) {
          consoleChunks.push(entry)
          consoleBytes += entryBytes
          return
        }
        const remaining = maxConsoleBytes - consoleBytes
        if (remaining > 0) {
          consoleChunks.push(sliceUtf8Prefix(entry, remaining))
          consoleBytes = maxConsoleBytes
        }
        consoleTruncated = true
      }

      const dispatchRpc = (request: CodeModeRpcRequest): QuickJSHandle => {
        if (rpcCalls >= maxRpcCalls) {
          rpcLimitHit = true
          return createRejectedPromiseHandle(
            vm,
            `RPC call limit exceeded (maximum ${maxRpcCalls} host calls per invocation).`
          )
        }
        rpcCalls += 1
        activeRpcCount += 1
        const deferred = vm.newPromise()
        pendingDeferreds.add(deferred)

        void hostBridge
          .invoke(request, execAbortController.signal)
          .then(
            (response) => {
              if (disposed || !deferred.alive) return
              if (virtualClockMs !== undefined) {
                virtualClockMs += 1
              }
              const marshaled = marshalJsonToQuickJs(vm, vmIntrinsics, response)
              try {
                if (marshaled.ok) {
                  deferred.resolve(marshaled.handle)
                  marshaled.handle.dispose()
                } else {
                  const errHandle = vm.newError(marshaled.error)
                  deferred.reject(errHandle)
                  errHandle.dispose()
                }
              } catch {
                triggerFatalHostError(
                  'QuickJS memory limit exceeded while delivering host RPC response.',
                  'memory_limit'
                )
              }
            },
            (err) => {
              if (disposed || !deferred.alive) return
              if (virtualClockMs !== undefined) {
                virtualClockMs += 1
              }
              const message = err instanceof Error ? err.message : 'Host RPC call failed.'
              try {
                const errHandle = vm.newError(message)
                deferred.reject(errHandle)
                errHandle.dispose()
              } catch {
                triggerFatalHostError(message, 'runtime')
              }
            }
          )
          .finally(() => {
            activeRpcCount = Math.max(0, activeRpcCount - 1)
            pendingDeferreds.delete(deferred)
            notifyWakeup()
          })

        return deferred.handle
      }

      // Bind console.log / info / warn / error into bounded capture buffer.
      const consoleObj = vm.newObject()
      const logHandler = (...args: QuickJSHandle[]): void => {
        if (fatalHostError !== undefined) return
        const rendered = args.map((arg) => formatConsoleArg(vm, vmIntrinsics, arg)).join(' ')
        appendConsoleLine(rendered)
      }
      for (const methodName of ['log', 'info', 'warn', 'error']) {
        attachNamespaceMethod(vm, consoleObj, methodName, logHandler)
      }
      vm.setProp(vm.global, 'console', consoleObj)
      consoleObj.dispose()

      // Bind ws namespace: ws.read(args), ws.glob(args), ws.grep(args), ws.planEdits(args), ws.applyEditPlan(args)
      const wsObj = vm.newObject()
      for (const method of ['read', 'glob', 'grep', 'planEdits', 'applyEditPlan'] as const) {
        attachNamespaceMethod(vm, wsObj, method, (argsHandle) => {
          const parsed = extractOptionalJsonObjectArg(
            vm,
            vmIntrinsics,
            argsHandle,
            `ws.${method} args`
          )
          if (!parsed.ok) return createRejectedPromiseHandle(vm, parsed.error)
          return dispatchRpc({ namespace: 'ws', method, args: parsed.args })
        })
      }
      vm.setProp(vm.global, 'ws', wsObj)
      wsObj.dispose()

      // Bind obs namespace: obs.search(query, limit?), obs.readLines(handle, start, end), obs.regex(handle, pattern)
      const obsObj = vm.newObject()
      attachNamespaceMethod(vm, obsObj, 'search', (queryHandle, limitHandle) => {
        const query = extractRequiredStringArg(vm, queryHandle, 'obs.search query')
        if (!query.ok) return createRejectedPromiseHandle(vm, query.error)
        if (limitHandle !== undefined && vm.typeof(limitHandle) !== 'undefined') {
          const limit = extractRequiredNumberArg(vm, limitHandle, 'obs.search limit')
          if (!limit.ok) return createRejectedPromiseHandle(vm, limit.error)
          return dispatchRpc({
            namespace: 'obs',
            method: 'search',
            query: query.value,
            limit: Math.trunc(limit.value)
          })
        }
        return dispatchRpc({ namespace: 'obs', method: 'search', query: query.value })
      })
      attachNamespaceMethod(vm, obsObj, 'readLines', (handleArg, startArg, endArg) => {
        const handle = extractRequiredStringArg(vm, handleArg, 'obs.readLines handle')
        if (!handle.ok) return createRejectedPromiseHandle(vm, handle.error)
        const start = extractRequiredNumberArg(vm, startArg, 'obs.readLines start')
        if (!start.ok) return createRejectedPromiseHandle(vm, start.error)
        const end = extractRequiredNumberArg(vm, endArg, 'obs.readLines end')
        if (!end.ok) return createRejectedPromiseHandle(vm, end.error)
        return dispatchRpc({
          namespace: 'obs',
          method: 'readLines',
          handle: handle.value,
          start: Math.trunc(start.value),
          end: Math.trunc(end.value)
        })
      })
      attachNamespaceMethod(vm, obsObj, 'regex', (handleArg, patternArg) => {
        const handle = extractRequiredStringArg(vm, handleArg, 'obs.regex handle')
        if (!handle.ok) return createRejectedPromiseHandle(vm, handle.error)
        const pattern = extractRequiredStringArg(vm, patternArg, 'obs.regex pattern')
        if (!pattern.ok) return createRejectedPromiseHandle(vm, pattern.error)
        return dispatchRpc({
          namespace: 'obs',
          method: 'regex',
          handle: handle.value,
          pattern: pattern.value
        })
      })
      vm.setProp(vm.global, 'obs', obsObj)
      obsObj.dispose()

      // Bind mem namespace: mem.search(args)
      const memObj = vm.newObject()
      attachNamespaceMethod(vm, memObj, 'search', (argsHandle) => {
        const parsed = extractOptionalJsonObjectArg(vm, vmIntrinsics, argsHandle, 'mem.search args')
        if (!parsed.ok) return createRejectedPromiseHandle(vm, parsed.error)
        return dispatchRpc({ namespace: 'mem', method: 'search', args: parsed.args })
      })
      vm.setProp(vm.global, 'mem', memObj)
      memObj.dispose()

      // Bind skills namespace: skills.search(args)
      const skillsObj = vm.newObject()
      attachNamespaceMethod(vm, skillsObj, 'search', (argsHandle) => {
        const parsed = extractOptionalJsonObjectArg(
          vm,
          vmIntrinsics,
          argsHandle,
          'skills.search args'
        )
        if (!parsed.ok) return createRejectedPromiseHandle(vm, parsed.error)
        return dispatchRpc({ namespace: 'skills', method: 'search', args: parsed.args })
      })
      vm.setProp(vm.global, 'skills', skillsObj)
      skillsObj.dispose()

      // Bind mcp namespace: mcp.search(args), mcp.call(serverId, tool, args)
      const mcpObj = vm.newObject()
      attachNamespaceMethod(vm, mcpObj, 'search', (argsHandle) => {
        const parsed = extractOptionalJsonObjectArg(vm, vmIntrinsics, argsHandle, 'mcp.search args')
        if (!parsed.ok) return createRejectedPromiseHandle(vm, parsed.error)
        return dispatchRpc({ namespace: 'mcp', method: 'search', args: parsed.args })
      })
      attachNamespaceMethod(vm, mcpObj, 'call', (serverIdArg, toolArg, argsHandle) => {
        const serverId = extractRequiredStringArg(vm, serverIdArg, 'mcp.call serverId')
        if (!serverId.ok) return createRejectedPromiseHandle(vm, serverId.error)
        const tool = extractRequiredStringArg(vm, toolArg, 'mcp.call tool')
        if (!tool.ok) return createRejectedPromiseHandle(vm, tool.error)
        const parsed = extractOptionalJsonObjectArg(vm, vmIntrinsics, argsHandle, 'mcp.call args')
        if (!parsed.ok) return createRejectedPromiseHandle(vm, parsed.error)
        return dispatchRpc({
          namespace: 'mcp',
          method: 'call',
          serverId: serverId.value,
          tool: tool.value,
          args: parsed.args
        })
      })
      vm.setProp(vm.global, 'mcp', mcpObj)
      mcpObj.dispose()

      startBudgetTimer()

      // Deterministic PRNG/clock prelude runs before prototype lockdown so replaced
      // `Math.random` and `Date` intrinsics are also frozen by lockdown.
      if (deterministic !== undefined) {
        const detError = installDeterministicPrelude(
          vm,
          deterministic.seed,
          () => virtualClockMs ?? deterministic.baseEpochMs
        )
        if (detError !== null) {
          return makeErrorResult(detError, 'runtime')
        }
      }

      const lockdownError = installPrototypeLockdownPrelude(vm)
      if (lockdownError !== null) {
        return makeErrorResult(lockdownError, 'runtime')
      }

      // Wrap script in a strict async IIFE so top-level `await` and `return` work cleanly.
      const wrappedSource = `(async () => {\n"use strict";\n${code}\n})()`
      const evalResult = vm.evalCode(wrappedSource, 'code-program.js', { type: 'global' })
      if (evalResult.error) {
        const msg = extractErrorMessage(vm, evalResult.error)
        evalResult.error.dispose()
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted
        return makeErrorResult(msg, classifyRuntimeError(msg))
      }

      const postEvalInterrupted = checkTerminalInterruption()
      if (postEvalInterrupted !== undefined) {
        safeDispose(evalResult.value)
        return postEvalInterrupted
      }

      if (checkMemoryLimitExceeded()) {
        safeDispose(evalResult.value)
        return makeErrorResult(
          `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
          'memory_limit'
        )
      }

      const promiseHandle = evalResult.value
      const onResolve = vm.newFunction('__codeModeResolve', (valHandle) => {
        const extracted = extractJsonValue(vm, vmIntrinsics, valHandle)
        if (extracted.ok) {
          settledOutcome = { ok: true, value: extracted.value }
        } else {
          settledOutcome = { ok: false, error: extracted.error, errorKind: 'runtime' }
        }
        notifyWakeup()
      })
      const onReject = vm.newFunction('__codeModeReject', (errHandle) => {
        const message = extractErrorMessage(vm, errHandle)
        settledOutcome = {
          ok: false,
          error: message,
          errorKind: classifyRuntimeError(message)
        }
        notifyWakeup()
      })

      const thenResult = vm.callFunction(
        vmIntrinsics.promiseThenFn,
        promiseHandle,
        onResolve,
        onReject
      )
      onResolve.dispose()
      onReject.dispose()
      promiseHandle.dispose()

      if (thenResult.error) {
        const msg = extractErrorMessage(vm, thenResult.error)
        thenResult.error.dispose()
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted
        return makeErrorResult(msg, classifyRuntimeError(msg))
      }
      thenResult.value.dispose()

      const drainMicrotasks = async (): Promise<string | null> => {
        while (
          !disposed &&
          !timedOut &&
          !aborted &&
          fatalHostError === undefined &&
          !memoryLimitExceeded &&
          runtime !== undefined
        ) {
          if (signal.aborted) {
            aborted = true
            return null
          }
          if (isBudgetExhausted() || checkMemoryLimitExceeded()) {
            return null
          }
          const jobResult = runtime.executePendingJobs(JOBS_PER_POLL)
          if (jobResult.error) {
            const msg = extractErrorMessage(vm, jobResult.error)
            jobResult.error.dispose()
            return msg
          }
          if (
            settledOutcome !== undefined ||
            aborted ||
            timedOut ||
            fatalHostError !== undefined ||
            memoryLimitExceeded
          ) {
            return null
          }
          if (jobResult.value === 0 || !runtime.hasPendingJob()) {
            return null
          }
          // Yield to the host event loop between bounded microtask chunks so microtask
          // infinite loops (`while (true) await null`) cannot starve timers or aborts.
          await yieldToEventLoop()
        }
        return null
      }

      const isStalled = (): boolean =>
        settledOutcome === undefined &&
        activeRpcCount === 0 &&
        pendingDeferreds.size === 0 &&
        runtime !== undefined &&
        !runtime.hasPendingJob()

      while (settledOutcome === undefined) {
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted

        const jobError = await drainMicrotasks()
        if (jobError !== null) {
          const postJobInterrupted = checkTerminalInterruption()
          if (postJobInterrupted !== undefined) return postJobInterrupted
          return makeErrorResult(jobError, classifyRuntimeError(jobError))
        }

        const afterDrainInterrupted = checkTerminalInterruption()
        if (afterDrainInterrupted !== undefined) return afterDrainInterrupted
        if (checkMemoryLimitExceeded()) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        if (settledOutcome !== undefined) break

        if (isStalled()) {
          return makeErrorResult(
            'Script stalled with unresolved Promise and no pending RPCs.',
            'runtime'
          )
        }

        // Pause the execution wall-clock timer strictly while QuickJS is idle awaiting
        // in-flight host RPCs so human approval or slow I/O never burns execution budget.
        const pausedForRpc = pauseTimeoutDuringRpc && activeRpcCount > 0
        if (pausedForRpc) {
          pauseBudgetTimer()
        }
        await waitForWakeup()
        if (pausedForRpc) {
          startBudgetTimer()
        }
      }

      const finalInterrupted = checkTerminalInterruption()
      if (finalInterrupted !== undefined) return finalInterrupted

      if (settledOutcome.ok) {
        if (checkMemoryLimitExceeded()) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        const successResult: CodeModeExecutionResult = {
          ok: true,
          consoleOutput: buildConsoleOutput(),
          consoleTruncated,
          rpcCalls,
          durationMs: Date.now() - startedAt,
          fingerprint
        }
        if (settledOutcome.value !== undefined) {
          return { ...successResult, value: settledOutcome.value }
        }
        return successResult
      }

      return makeErrorResult(settledOutcome.error, settledOutcome.errorKind)
    } finally {
      pauseBudgetTimer()
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      signal.removeEventListener('abort', onCallerAbort)
      disposed = true
      execAbortController.abort()
      for (const deferred of pendingDeferreds) {
        if (deferred.alive) deferred.dispose()
      }
      pendingDeferreds.clear()
      disposePristineIntrinsics(intrinsics)
      if (context !== undefined && context.alive) context.dispose()
      if (runtime !== undefined && runtime.alive) runtime.dispose()
    }
  }
}

export {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  computeCodeModeRuntimeFingerprint,
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  JOBS_PER_POLL,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor
}
