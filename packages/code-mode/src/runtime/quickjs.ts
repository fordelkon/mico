import type { JsonValue } from '@mico/ai-providers'
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule
} from 'quickjs-emscripten'

import { type CodeModeErrorKind, isJsonString, JsonValueSchema } from '../contracts/limits'
import {
  DETERMINISTIC_PRELUDE_FACTORY_SOURCE,
  PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE
} from '../contracts/preludes'

type PristineIntrinsics = {
  readonly jsonObj: QuickJSHandle
  readonly jsonParseFn: QuickJSHandle
  readonly jsonStringifyFn: QuickJSHandle
  readonly promiseThenFn: QuickJSHandle
}

type MarshalResult =
  | { readonly ok: true; readonly handle: QuickJSHandle }
  | { readonly ok: false; readonly error: string }

type ExtractedJsonResult =
  { readonly ok: true; readonly value?: JsonValue } | { readonly ok: false; readonly error: string }

type FatalHostError = {
  readonly error: string
  readonly errorKind: CodeModeErrorKind
}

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

function extractQuickJsErrorMessage(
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
    const msg = extractQuickJsErrorMessage(context, factoryEval.error)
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
      const msg = extractQuickJsErrorMessage(context, invokeResult.error)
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
    const msg = extractQuickJsErrorMessage(context, evalResult.error)
    evalResult.error.dispose()
    return `Prototype lockdown initialization failed: ${msg}`
  }
  evalResult.value.dispose()
  return null
}

export {
  capturePristineIntrinsics,
  disposePristineIntrinsics,
  type ExtractedJsonResult,
  extractQuickJsErrorMessage,
  type FatalHostError,
  getRuntimeMemoryUsedBytes,
  installDeterministicPrelude,
  installPrototypeLockdownPrelude,
  loadQuickJsModule,
  type MarshalResult,
  type PristineIntrinsics,
  safeDispose
}
