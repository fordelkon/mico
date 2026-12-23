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

const JsonValueSchema = z.json()
const JsonObjectSchema = z.record(z.string(), z.json())

type CodeModeRpcRequest =
  | {
      readonly namespace: 'ws'
      readonly method: 'read' | 'glob' | 'grep'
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

type CodeModeExecutionLimits = {
  readonly timeoutMs?: number
  readonly maxMemoryBytes?: number
  readonly maxStackBytes?: number
  readonly maxRpcCalls?: number
  readonly maxConsoleBytes?: number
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

/**
 * Embedded QuickJS-WASM Code-Mode runtime.
 *
 * Each invocation creates a brand-new `QuickJSRuntime` + `QuickJSContext` with strict
 * memory, stack, CPU interrupt, RPC-count, and console-output caps, exposing zero
 * filesystem/network/environment globals and strictly stateless execution across calls.
 */
class QuickJsWasmCodeExecutor implements CodeModeSandboxExecutor {
  readonly runtimeKind = 'quickjs-wasm'

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now()
    const timeoutMs = Math.max(
      100,
      Math.min(
        MAX_CODE_MODE_TIMEOUT_MS,
        Math.trunc(limits.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS)
      )
    )
    const maxMemoryBytes = Math.max(
      1024 * 1024,
      Math.trunc(limits.maxMemoryBytes ?? DEFAULT_CODE_MODE_MEMORY_BYTES)
    )
    const maxStackBytes = Math.max(
      64 * 1024,
      Math.trunc(limits.maxStackBytes ?? DEFAULT_CODE_MODE_STACK_BYTES)
    )
    const maxRpcCalls = Math.max(
      1,
      Math.trunc(limits.maxRpcCalls ?? DEFAULT_CODE_MODE_MAX_RPC_CALLS)
    )
    const maxConsoleBytes = Math.max(
      1024,
      Math.trunc(limits.maxConsoleBytes ?? DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES)
    )

    if (signal.aborted) {
      return {
        ok: false,
        error: 'Code execution aborted.',
        errorKind: 'aborted',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt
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
    let rpcCalls = 0
    let rpcLimitHit = false
    let consoleBytes = 0
    let consoleTruncated = false
    const consoleChunks: string[] = []
    let settledOutcome: SettledOutcome | undefined
    let wakeupRequested = false
    let wakeupResolve: (() => void) | undefined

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

    const onCallerAbort = (): void => {
      aborted = true
      execAbortController.abort()
      notifyWakeup()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    const deadline = Date.now() + timeoutMs
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      execAbortController.abort()
      notifyWakeup()
    }, timeoutMs)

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
      durationMs: Date.now() - startedAt
    })

    const classifyRuntimeError = (message: string): CodeModeErrorKind => {
      if (aborted) return 'aborted'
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
        if (signal.aborted) {
          aborted = true
          return true
        }
        if (Date.now() > deadline) {
          timedOut = true
          return true
        }
        if (checkMemoryLimitExceeded()) {
          return true
        }
        return false
      })

      const appendConsoleLine = (line: string): void => {
        if (consoleTruncated) return
        const entry = consoleChunks.length > 0 ? `\n${line}` : line
        const entryBytes = Buffer.byteLength(entry, 'utf8')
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
        const deferred = vm.newPromise()
        pendingDeferreds.add(deferred)

        void hostBridge
          .invoke(request, execAbortController.signal)
          .then(
            (response) => {
              if (disposed || !deferred.alive) return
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
                if (settledOutcome === undefined) {
                  settledOutcome = {
                    ok: false,
                    error: 'QuickJS memory limit exceeded while delivering host RPC response.',
                    errorKind: 'memory_limit'
                  }
                }
              }
            },
            (err) => {
              if (disposed || !deferred.alive) return
              const message = err instanceof Error ? err.message : 'Host RPC call failed.'
              try {
                const errHandle = vm.newError(message)
                deferred.reject(errHandle)
                errHandle.dispose()
              } catch {
                if (settledOutcome === undefined) {
                  settledOutcome = {
                    ok: false,
                    error: message,
                    errorKind: 'runtime'
                  }
                }
              }
            }
          )
          .finally(() => {
            pendingDeferreds.delete(deferred)
            notifyWakeup()
          })

        return deferred.handle
      }

      // Bind console.log / info / warn / error into bounded capture buffer.
      const consoleObj = vm.newObject()
      const logHandler = (...args: QuickJSHandle[]): void => {
        const rendered = args.map((arg) => formatConsoleArg(vm, vmIntrinsics, arg)).join(' ')
        appendConsoleLine(rendered)
      }
      for (const methodName of ['log', 'info', 'warn', 'error']) {
        attachNamespaceMethod(vm, consoleObj, methodName, logHandler)
      }
      vm.setProp(vm.global, 'console', consoleObj)
      consoleObj.dispose()

      // Bind ws namespace: ws.read(args), ws.glob(args), ws.grep(args)
      const wsObj = vm.newObject()
      for (const method of ['read', 'glob', 'grep'] as const) {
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

      // Wrap script in a strict async IIFE so top-level `await` and `return` work cleanly.
      const wrappedSource = `(async () => {\n"use strict";\n${code}\n})()`
      const evalResult = vm.evalCode(wrappedSource, 'code-program.js', { type: 'global' })
      if (evalResult.error) {
        const msg = extractErrorMessage(vm, evalResult.error)
        evalResult.error.dispose()
        if (aborted) return makeErrorResult('Code execution aborted.', 'aborted')
        if (memoryLimitExceeded) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        if (timedOut) {
          return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
        }
        return makeErrorResult(msg, classifyRuntimeError(msg))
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
        return makeErrorResult(msg, classifyRuntimeError(msg))
      }
      thenResult.value.dispose()

      const drainMicrotasks = (): string | null => {
        while (!disposed && !timedOut && !aborted && runtime !== undefined) {
          const jobResult = runtime.executePendingJobs()
          if (jobResult.error) {
            const msg = extractErrorMessage(vm, jobResult.error)
            jobResult.error.dispose()
            return msg
          }
          if (jobResult.value === 0) return null
        }
        return null
      }

      while (settledOutcome === undefined) {
        if (aborted) return makeErrorResult('Code execution aborted.', 'aborted')
        if (memoryLimitExceeded) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        if (timedOut) {
          return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
        }
        const jobError = drainMicrotasks()
        if (jobError !== null) {
          if (aborted) return makeErrorResult('Code execution aborted.', 'aborted')
          if (memoryLimitExceeded) {
            return makeErrorResult(
              `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
              'memory_limit'
            )
          }
          if (timedOut) {
            return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
          }
          return makeErrorResult(jobError, classifyRuntimeError(jobError))
        }
        if (checkMemoryLimitExceeded()) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        if (settledOutcome !== undefined) break
        if (aborted) return makeErrorResult('Code execution aborted.', 'aborted')
        if (timedOut) {
          return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
        }
        if (pendingDeferreds.size === 0 && !runtime.hasPendingJob()) {
          return makeErrorResult(
            'Code program returned an unresolved Promise with no pending host operations.',
            'runtime'
          )
        }
        await waitForWakeup()
      }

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
          durationMs: Date.now() - startedAt
        }
        if (settledOutcome.value !== undefined) {
          return { ...successResult, value: settledOutcome.value }
        }
        return successResult
      }

      if (aborted) return makeErrorResult('Code execution aborted.', 'aborted')
      if (memoryLimitExceeded) {
        return makeErrorResult(
          `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
          'memory_limit'
        )
      }
      if (timedOut) {
        return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
      }
      return makeErrorResult(settledOutcome.error, settledOutcome.errorKind)
    } finally {
      clearTimeout(timeoutTimer)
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
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor
}
