import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { isJsonObject, parseStructuredJson } from './projection'

const StringField = z.string().trim()

// Some models emit null for omitted options and quote JSON arrays or scalar limits.
// Decode only named fields. The original strict schema still checks every value.
function prepareFields(raw: JsonObject, fields: readonly string[]): JsonObject {
  const result = { ...raw }
  for (const key of fields) {
    const value = raw[key]
    if (value === null) {
      delete result[key]
      continue
    }
    if (value === undefined) continue
    const text = StringField.safeParse(value)
    if (!text.success) continue
    switch (key) {
      case 'agents':
      case 'ownedPaths':
      case 'premises':
      case 'runIds': {
        const parsed = parseStructuredJson(text.data)
        if (Array.isArray(parsed)) result[key] = parsed
        break
      }
      case 'timeoutMs':
      case 'maxSteps':
        if (/^\d+$/.test(text.data)) result[key] = Number(text.data)
        break
      case 'background':
      case 'detached':
      case 'wait':
        if (text.data === 'true' || text.data === 'false') result[key] = text.data === 'true'
        break
    }
  }
  return result
}

const spawnOptions = [
  'role',
  'title',
  'contextMode',
  'isolationMode',
  'sandboxMode',
  'approvalMode',
  'mergePolicy',
  'outputFormat',
  'verifyCommand',
  'maxSteps',
  'timeoutMs',
  'ownedPaths',
  'premises'
]

function prepareSpawnArguments(raw: JsonObject): JsonObject {
  const result = prepareFields(raw, [...spawnOptions, 'task', 'agents', 'background', 'detached'])
  if (Array.isArray(result.agents)) {
    result.agents = result.agents.map((spec) =>
      isJsonObject(spec) ? prepareFields(spec, spawnOptions) : spec
    )
  }
  return result
}

function prepareWaitArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['runIds', 'mode', 'timeoutMs'])
}

function prepareSendArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['wait', 'timeoutMs'])
}

function prepareStopArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['reason', 'mode'])
}

export { prepareSendArguments, prepareSpawnArguments, prepareStopArguments, prepareWaitArguments }
