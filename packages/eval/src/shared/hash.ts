import { createHash } from 'node:crypto'
import type { EvalArm, EvalScenario, EvalSubagentOptions } from '../contracts'

type CanonicalJsonPrimitive = string | number | boolean | null
type CanonicalJsonObject = { readonly [key: string]: CanonicalJsonValue }
type CanonicalJsonValue =
  CanonicalJsonPrimitive | readonly CanonicalJsonValue[] | CanonicalJsonObject

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Include executable validators and fault matchers that ordinary JSON would silently omit. */
function fingerprintEvalConfig(
  value:
    | EvalScenario
    | Pick<EvalSubagentOptions, 'profiles'>
    | Pick<EvalArm, 'faultRules'>
    | Readonly<Record<string, CanonicalJsonValue | EvalArm | undefined>>
): string {
  return sha256Hex(
    JSON.stringify(
      value,
      (_key, item: CanonicalJsonValue | RegExp | ((...args: never[]) => void)) => {
        if (item instanceof Function) return { functionSource: item.toString() }
        if (item instanceof RegExp) return { pattern: item.source, flags: item.flags }
        if (item instanceof Object && !Array.isArray(item)) {
          return Object.fromEntries(
            Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          )
        }
        return item
      }
    )
  )
}

export {
  type CanonicalJsonObject,
  type CanonicalJsonPrimitive,
  type CanonicalJsonValue,
  fingerprintEvalConfig,
  sha256Buffer,
  sha256Hex
}
