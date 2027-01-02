import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'
import * as z from 'zod'

import { JsonObjectSchema, JsonValueSchema } from '../contracts/limits'

import {
  type ExtractedJsonResult,
  extractQuickJsErrorMessage,
  type MarshalResult,
  type PristineIntrinsics
} from './quickjs'

function extractJsonFromQuickJs(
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
    const msg = extractQuickJsErrorMessage(context, stringified.error)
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

function extractArgsJsonObject(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  handle: QuickJSHandle | undefined,
  label: string
):
  | { readonly ok: true; readonly args: JsonObject }
  | { readonly ok: false; readonly error: string } {
  const extracted = extractJsonFromQuickJs(context, intrinsics, handle)
  if (!extracted.ok) return { ok: false, error: `${label}: ${extracted.error}` }
  const parsed = JsonObjectSchema.safeParse(extracted.value)
  if (!parsed.success) {
    return { ok: false, error: `${label} must be a plain JSON object.` }
  }
  return { ok: true, args: parsed.data }
}

function extractOptionalArgsJsonObject(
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
  return extractArgsJsonObject(context, intrinsics, handle, label)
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

function extractOptionalStringArg(
  context: QuickJSContext,
  handle: QuickJSHandle | undefined,
  label: string
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly error: string } {
  if (handle === undefined || context.typeof(handle) === 'undefined') {
    return { ok: true, value: undefined }
  }
  if (context.typeof(handle) !== 'string') {
    return { ok: false, error: `${label} must be a string.` }
  }
  return { ok: true, value: context.getString(handle) }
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

function marshalJsonStringToQuickJs(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  serialized: string
): MarshalResult {
  try {
    const strHandle = context.newString(serialized)
    try {
      const parsed = context.callFunction(intrinsics.jsonParseFn, intrinsics.jsonObj, strHandle)
      if (parsed.error) {
        const msg = extractQuickJsErrorMessage(context, parsed.error)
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

function marshalJsonToQuickJs(
  context: QuickJSContext,
  intrinsics: PristineIntrinsics,
  value: JsonValue
): MarshalResult {
  try {
    const serialized = JSON.stringify(value) ?? 'null'
    return marshalJsonStringToQuickJs(context, intrinsics, serialized)
  } catch {
    return {
      ok: false,
      error: 'Failed to marshal host response into QuickJS (memory limit exceeded).'
    }
  }
}

function createRejectedPromise(context: QuickJSContext, message: string): QuickJSHandle {
  const deferred = context.newPromise()
  const errHandle = context.newError(message)
  deferred.reject(errHandle)
  errHandle.dispose()
  return deferred.handle
}

export {
  createRejectedPromise,
  extractArgsJsonObject,
  extractJsonFromQuickJs,
  extractOptionalArgsJsonObject,
  extractOptionalStringArg,
  extractRequiredStringArg,
  formatConsoleArg,
  marshalJsonStringToQuickJs,
  marshalJsonToQuickJs
}
