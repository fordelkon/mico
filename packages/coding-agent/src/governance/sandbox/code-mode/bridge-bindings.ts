import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'
import * as z from 'zod'

import type {
  CodeModeRpcRequest,
  ExtractedJsonResult,
  MarshalResult,
  PristineIntrinsics
} from './types'
import { extractErrorMessage, JsonValueSchema } from './vm-runtime'

const JsonObjectSchema = z.record(z.string(), z.json())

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

type HostBindingCallbacks = {
  readonly isFatal: () => boolean
  readonly onConsoleLine: (line: string) => void
  readonly dispatchRpc: (request: CodeModeRpcRequest) => QuickJSHandle
}

function installHostBindings(
  vm: QuickJSContext,
  vmIntrinsics: PristineIntrinsics,
  callbacks: HostBindingCallbacks
): void {
  const { isFatal, onConsoleLine, dispatchRpc } = callbacks

  // Bind console.log / info / warn / error into bounded capture buffer.
  const consoleObj = vm.newObject()
  const logHandler = (...args: QuickJSHandle[]): void => {
    if (isFatal()) return
    const rendered = args.map((arg) => formatConsoleArg(vm, vmIntrinsics, arg)).join(' ')
    onConsoleLine(rendered)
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
      const parsed = extractOptionalJsonObjectArg(vm, vmIntrinsics, argsHandle, `ws.${method} args`)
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
    const parsed = extractOptionalJsonObjectArg(vm, vmIntrinsics, argsHandle, 'skills.search args')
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
}

export {
  createRejectedPromiseHandle,
  extractJsonValue,
  installHostBindings,
  marshalJsonToQuickJs,
  type HostBindingCallbacks
}
