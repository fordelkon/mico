import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { ToolInput } from '../../ports/tool-contract'

const MAX_FAST_CLONE_DEPTH = 64
const DEEP_FROZEN_CONTAINERS = new WeakSet<JsonObject | readonly JsonValue[]>()

function isDeepFrozenInput(input: ToolInput): boolean {
  return DEEP_FROZEN_CONTAINERS.has(input)
}

function isStringPrimitive(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isNumberPrimitive(value: JsonValue): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  if (value === null || Array.isArray(value) || !(value instanceof Object)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  if ('toJSON' in value && value.toJSON instanceof Function) {
    return false
  }
  return true
}

function fallbackJsonCloneFreeze<T extends JsonValue>(value: T): T {
  // SAFETY: JSON round-trip preserves JsonValue contract and freezes nested containers.
  const parsed = JSON.parse(JSON.stringify(value), (_key, current) => {
    if (current !== null && current instanceof Object) {
      Object.freeze(current)
      DEEP_FROZEN_CONTAINERS.add(current)
    }
    return current
  }) as T
  return parsed
}

function cloneAndFreezeJsonValue(value: JsonValue, depth: number): JsonValue | undefined {
  if (value === null || value === true || value === false || isStringPrimitive(value)) {
    return value
  }
  if (isNumberPrimitive(value)) {
    return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
  }
  if (!(value instanceof Object)) {
    return undefined
  }
  if (DEEP_FROZEN_CONTAINERS.has(value)) {
    return value
  }
  if (depth >= MAX_FAST_CLONE_DEPTH) {
    return fallbackJsonCloneFreeze(value)
  }
  if (Array.isArray(value)) {
    const copy: JsonValue[] = Array.from({ length: value.length })
    for (let index = 0; index < value.length; index += 1) {
      const cloned = cloneAndFreezeJsonValue(value[index], depth + 1)
      copy[index] = cloned === undefined ? null : cloned
    }
    Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(copy)
    return copy
  }
  if (isPlainJsonObject(value)) return freezeObject(value, depth)
  return fallbackJsonCloneFreeze(value)
}

function freezeObject(input: JsonObject, depth: number): JsonObject {
  const copy: JsonObject = {}
  for (const key of Object.keys(input)) {
    const child = input[key]
    if (child === undefined || child instanceof Function) continue
    const cloned = cloneAndFreezeJsonValue(child, depth + 1)
    if (cloned !== undefined) {
      // Keep arbitrary JSON keys as own properties, including "__proto__".
      if (key === '__proto__') {
        Object.defineProperty(copy, key, { value: cloned, enumerable: true })
      } else {
        copy[key] = cloned
      }
    }
  }
  DEEP_FROZEN_CONTAINERS.add(copy)
  return Object.freeze(copy)
}

/**
 * Clones and deep-freezes tool inputs while sharing immutable V8 strings by reference
 * (avoiding multi-megabyte `JSON.stringify`/`JSON.parse` churn on large `Write`/`Edit`
 * payloads) and returning already deep-frozen snapshots in `O(1)`.
 */
function freezeInput(input: ToolInput): ToolInput {
  if (isDeepFrozenInput(input)) return input
  return isPlainJsonObject(input) ? freezeObject(input, 0) : fallbackJsonCloneFreeze(input)
}

export { freezeInput, isDeepFrozenInput }
