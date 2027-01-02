import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { isJsonObject, parseStructuredJson } from '../../tools/output/structured-json'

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
      case 'shareFrom':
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
      case 'followUp':
      case 'wait':
        if (text.data === 'true' || text.data === 'false') result[key] = text.data === 'true'
        break
    }
  }
  return result
}

const spawnOptions = [
  'key',
  'shareFrom',
  'role',
  'title',
  'taskNodeId',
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

function prepareSpawnArguments(raw: JsonObject, managedDelegation = false): JsonObject {
  // Older turns may replay fields from a cached tool declaration. Discard only
  // host-owned limits, retaining all scope, permission and validation fields.
  const prepareAssignment = (input: JsonObject, fields = spawnOptions) => {
    const result = prepareFields(input, fields)
    if (managedDelegation) {
      delete result.maxSteps
      delete result.timeoutMs
    }
    return result
  }
  const result = prepareAssignment(raw, [
    ...spawnOptions,
    'task',
    'agents',
    'background',
    'detached'
  ])
  if (managedDelegation) {
    if (result.detached === true && result.background === undefined) result.background = true
  }
  if (Array.isArray(result.agents)) {
    result.agents = result.agents.map((spec) =>
      isJsonObject(spec) ? prepareAssignment(spec) : spec
    )
  }
  return result
}

function prepareWaitArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['runIds', 'mode', 'timeoutMs'])
}

function prepareSendArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['assignmentId', 'intent', 'followUp', 'replyTo', 'wait', 'timeoutMs'])
}

function prepareStopArguments(raw: JsonObject): JsonObject {
  return prepareFields(raw, ['reason', 'mode'])
}

export { prepareSendArguments, prepareSpawnArguments, prepareStopArguments, prepareWaitArguments }
