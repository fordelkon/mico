import type { JsonValue } from '@mico/ai-providers'
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule
} from 'quickjs-emscripten'
import * as z from 'zod'

import {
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
  type CodeModeExecutionLimits,
  type NormalizedCodeModeLimits,
  type PristineIntrinsics
} from './types'

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV1A_64_PRIME = 0x100000001b3n
const FNV1A_64_MASK = 0xffffffffffffffffn

const JsonValueSchema = z.json()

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

export {
  capturePristineIntrinsics,
  computeCodeModeRuntimeFingerprint,
  disposePristineIntrinsics,
  extractErrorMessage,
  getRuntimeMemoryUsedBytes,
  installDeterministicPrelude,
  installPrototypeLockdownPrelude,
  isJsonString,
  isMemoryLimitMessage,
  JsonValueSchema,
  loadQuickJsModule,
  resolveNormalizedLimits,
  safeDispose,
  sliceUtf8Prefix,
  yieldToEventLoop
}
