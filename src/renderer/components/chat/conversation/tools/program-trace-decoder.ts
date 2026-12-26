import {
  type ItemRef,
  type JsonValue,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_STEPS,
  MAX_SELECT_JSON_PATHS,
  MAX_SELECT_LINE_CHARS,
  MAX_SELECT_REGEX_CHARS,
  MAX_SELECT_TAIL,
  MAX_SELECT_TAKE,
  MAX_TEMPLATE_REFS,
  type StepRef,
  type TemplateValue,
  TOOL_PROGRAM_TOOLS,
  type ToolProgramStep,
  type ToolProgramValue
} from '@mico/protocol'
import {
  decodeJsonObject,
  hasOnlyKeys,
  isJsonArray,
  isJsonBoolean,
  isJsonNumber,
  isJsonObject,
  isJsonString,
  readBoolean,
  readEnum,
  readInt,
  readString,
  readStringArray
} from './json-decode'

const programEncoder = new TextEncoder()
const MAX_STEPS_BYTES = 16 * 1024
const REF_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const REF_CAST_KINDS = ['string', 'number'] as const
const SORT_DIRECTIONS = ['asc', 'desc'] as const
const FOR_EACH_MODES = ['lines', 'json_array'] as const
const WHEN_CONDITIONS = ['non_empty', 'empty', 'succeeded', 'failed'] as const

const STEP_REF_KEYS = new Set(['from_step', 'as'])
const ITEM_REF_KEYS = new Set(['item', 'as'])
const TEMPLATE_REF_STEP_KEYS = new Set(['from_step'])
const TEMPLATE_REF_ITEM_KEYS = new Set(['item'])
const TEMPLATE_VALUE_KEYS = new Set(['template', 'refs'])
const STEP_KEYS = new Set(['tool', 'input', 'select', 'for_each', 'when', 'continue_on_error'])
const SELECT_KEYS = new Set([
  'json_extract',
  'strip_header',
  'contains',
  'exclude',
  'regex',
  'regex_group',
  'field',
  'trim',
  'unique',
  'sort',
  'skip',
  'take',
  'tail',
  'max_line_chars',
  'count'
])
const FIELD_KEYS = new Set(['delimiter', 'index'])
const FOR_EACH_KEYS = new Set(['from_step', 'max_items', 'mode'])
const WHEN_KEYS = new Set(['from_step', 'condition', 'contains'])

function decodeStepRef(value: JsonValue | undefined): StepRef | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, STEP_REF_KEYS)) return undefined
  const fromStep = readInt(value.from_step, { min: 1, max: MAX_PROGRAM_STEPS })
  if (fromStep === undefined) return undefined
  const result: StepRef = { from_step: fromStep }
  if (value.as !== undefined) {
    const cast = readEnum(value.as, REF_CAST_KINDS)
    if (!cast) return undefined
    result.as = cast
  }
  return result
}

function decodeItemRef(value: JsonValue | undefined): ItemRef | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, ITEM_REF_KEYS) || value.item !== true) {
    return undefined
  }
  const result: ItemRef = { item: true }
  if (value.as !== undefined) {
    const cast = readEnum(value.as, REF_CAST_KINDS)
    if (!cast) return undefined
    result.as = cast
  }
  return result
}

function decodeTemplateValue(value: JsonValue | undefined): TemplateValue | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, TEMPLATE_VALUE_KEYS)) return undefined
  const template = readString(value.template, { min: 1, max: MAX_ARGUMENT_CHARS })
  if (template === undefined) return undefined
  const result: TemplateValue = { template }
  if (value.refs !== undefined) {
    if (!isJsonObject(value.refs)) return undefined
    const entries = Object.entries(value.refs)
    if (entries.length > MAX_TEMPLATE_REFS) return undefined
    const refs: NonNullable<TemplateValue['refs']> = {}
    for (const [key, refVal] of entries) {
      if (!REF_KEY_RE.test(key) || !isJsonObject(refVal)) return undefined
      if (hasOnlyKeys(refVal, TEMPLATE_REF_STEP_KEYS)) {
        const fromStep = readInt(refVal.from_step, { min: 1, max: MAX_PROGRAM_STEPS })
        if (fromStep === undefined) return undefined
        refs[key] = { from_step: fromStep }
      } else if (hasOnlyKeys(refVal, TEMPLATE_REF_ITEM_KEYS) && refVal.item === true) {
        refs[key] = { item: true }
      } else {
        return undefined
      }
    }
    result.refs = refs
  }
  return result
}

type ProgramScalarOrRef = string | number | boolean | null | StepRef | ItemRef | TemplateValue

function decodeScalarOrRef(value: JsonValue | undefined): ProgramScalarOrRef | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (isJsonString(value)) return value.length <= MAX_ARGUMENT_CHARS ? value : undefined
  if (isJsonNumber(value)) return value
  if (isJsonBoolean(value)) return value
  return decodeStepRef(value) ?? decodeItemRef(value) ?? decodeTemplateValue(value)
}

function decodeScalarOrRefArray(value: JsonValue | undefined): ProgramScalarOrRef[] | undefined {
  if (!isJsonArray(value) || value.length > 64) return undefined
  const items: ProgramScalarOrRef[] = []
  for (const item of value) {
    const decoded = decodeScalarOrRef(item)
    if (decoded === undefined) return undefined
    items.push(decoded)
  }
  return items
}

function decodeToolProgramValue(value: JsonValue | undefined): ToolProgramValue | undefined {
  if (value === undefined || value === null) return undefined
  if (isJsonString(value)) return value.length <= MAX_ARGUMENT_CHARS ? value : undefined
  if (isJsonNumber(value)) return value
  if (isJsonBoolean(value)) return value
  const ref = decodeStepRef(value) ?? decodeItemRef(value) ?? decodeTemplateValue(value)
  if (ref) return ref
  if (isJsonArray(value)) return decodeScalarOrRefArray(value)
  if (!isJsonObject(value)) return undefined

  const outer: Record<
    string,
    | ProgramScalarOrRef
    | ProgramScalarOrRef[]
    | Record<string, ProgramScalarOrRef | ProgramScalarOrRef[] | JsonValue>
  > = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key.length < 1 || key.length > 64) return undefined
    const scalar = decodeScalarOrRef(entry)
    if (scalar !== undefined) {
      outer[key] = scalar
      continue
    }
    const arr = decodeScalarOrRefArray(entry)
    if (arr !== undefined) {
      outer[key] = arr
      continue
    }
    if (!isJsonObject(entry)) return undefined
    const inner: Record<string, ProgramScalarOrRef | ProgramScalarOrRef[] | JsonValue> = {}
    for (const [innerKey, innerVal] of Object.entries(entry)) {
      if (innerKey.length < 1 || innerKey.length > 64) return undefined
      inner[innerKey] = decodeScalarOrRef(innerVal) ?? decodeScalarOrRefArray(innerVal) ?? innerVal
    }
    outer[key] = inner
  }
  return outer
}

function decodeSelect(value: JsonValue | undefined): ToolProgramStep['select'] | null {
  if (!isJsonObject(value) || !hasOnlyKeys(value, SELECT_KEYS)) return null
  const select: NonNullable<ToolProgramStep['select']> = {}

  if (value.json_extract !== undefined) {
    const paths = readStringArray(value.json_extract, {
      trim: true,
      min: 1,
      max: 128,
      minItems: 1,
      maxItems: MAX_SELECT_JSON_PATHS
    })
    if (!paths) return null
    select.json_extract = paths
  }
  if (value.strip_header !== undefined) {
    const flag = readBoolean(value.strip_header)
    if (flag === undefined) return null
    select.strip_header = flag
  }
  if (value.contains !== undefined) {
    const text = readString(value.contains, { min: 1, max: 512 })
    if (text === undefined) return null
    select.contains = text
  }
  if (value.exclude !== undefined) {
    const text = readString(value.exclude, { min: 1, max: 512 })
    if (text === undefined) return null
    select.exclude = text
  }
  if (value.regex !== undefined) {
    const text = readString(value.regex, { min: 1, max: MAX_SELECT_REGEX_CHARS })
    if (text === undefined) return null
    select.regex = text
  }
  if (value.regex_group !== undefined) {
    const group = readInt(value.regex_group, { min: 0, max: 16 })
    if (group === undefined) return null
    select.regex_group = group
  }
  if (value.field !== undefined) {
    if (!isJsonObject(value.field) || !hasOnlyKeys(value.field, FIELD_KEYS)) return null
    const delimiter = readString(value.field.delimiter, { min: 1, max: 16 })
    const index = readInt(value.field.index, { min: 0, max: 64 })
    if (delimiter === undefined || index === undefined) return null
    select.field = { delimiter, index }
  }
  if (value.trim !== undefined) {
    const flag = readBoolean(value.trim)
    if (flag === undefined) return null
    select.trim = flag
  }
  if (value.unique !== undefined) {
    const flag = readBoolean(value.unique)
    if (flag === undefined) return null
    select.unique = flag
  }
  if (value.sort !== undefined) {
    const dir = readEnum(value.sort, SORT_DIRECTIONS)
    if (!dir) return null
    select.sort = dir
  }
  if (value.skip !== undefined) {
    const skip = readInt(value.skip, { min: 0 })
    if (skip === undefined) return null
    select.skip = skip
  }
  if (value.take !== undefined) {
    const take = readInt(value.take, { min: 1, max: MAX_SELECT_TAKE })
    if (take === undefined) return null
    select.take = take
  }
  if (value.tail !== undefined) {
    const tail = readInt(value.tail, { min: 1, max: MAX_SELECT_TAIL })
    if (tail === undefined) return null
    select.tail = tail
  }
  if (value.max_line_chars !== undefined) {
    const maxChars = readInt(value.max_line_chars, { min: 1, max: MAX_SELECT_LINE_CHARS })
    if (maxChars === undefined) return null
    select.max_line_chars = maxChars
  }
  if (value.count !== undefined) {
    const flag = readBoolean(value.count)
    if (flag === undefined) return null
    select.count = flag
  }
  return select
}

function decodeToolProgramStep(value: JsonValue | undefined): ToolProgramStep | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, STEP_KEYS)) return undefined
  const tool = readEnum(value.tool, TOOL_PROGRAM_TOOLS)
  if (!tool || !isJsonObject(value.input)) return undefined

  const input: Record<string, ToolProgramValue> = {}
  for (const [key, entry] of Object.entries(value.input)) {
    if (key.length < 1 || key.length > 64) return undefined
    const decoded = decodeToolProgramValue(entry)
    if (decoded === undefined) return undefined
    input[key] = decoded
  }

  const step: ToolProgramStep = { tool, input }

  if (value.select !== undefined) {
    const select = decodeSelect(value.select)
    if (select === null) return undefined
    step.select = select
  }

  if (value.for_each !== undefined) {
    if (!isJsonObject(value.for_each) || !hasOnlyKeys(value.for_each, FOR_EACH_KEYS)) {
      return undefined
    }
    const fromStep = readInt(value.for_each.from_step, { min: 1, max: MAX_PROGRAM_STEPS })
    if (fromStep === undefined) return undefined
    const forEach: NonNullable<ToolProgramStep['for_each']> = { from_step: fromStep }
    if (value.for_each.max_items !== undefined) {
      const maxItems = readInt(value.for_each.max_items, { min: 1, max: MAX_FOR_EACH_ITEMS })
      if (maxItems === undefined) return undefined
      forEach.max_items = maxItems
    }
    if (value.for_each.mode !== undefined) {
      const mode = readEnum(value.for_each.mode, FOR_EACH_MODES)
      if (!mode) return undefined
      forEach.mode = mode
    }
    step.for_each = forEach
  }

  if (value.when !== undefined) {
    if (!isJsonObject(value.when) || !hasOnlyKeys(value.when, WHEN_KEYS)) return undefined
    const fromStep = readInt(value.when.from_step, { min: 1, max: MAX_PROGRAM_STEPS })
    const condition = readEnum(value.when.condition, WHEN_CONDITIONS)
    if (fromStep === undefined || !condition) return undefined
    const when: NonNullable<ToolProgramStep['when']> = { from_step: fromStep, condition }
    if (value.when.contains !== undefined) {
      const contains = readString(value.when.contains, { min: 1, max: 512 })
      if (contains === undefined) return undefined
      when.contains = contains
    }
    step.when = when
  }

  if (value.continue_on_error !== undefined) {
    const flag = readBoolean(value.continue_on_error)
    if (flag === undefined) return undefined
    step.continue_on_error = flag
  }

  return step
}

function decodeToolProgramSteps<T>(rawInput: T): ToolProgramStep[] | undefined {
  const input = decodeJsonObject(rawInput)
  if (!input || !isJsonArray(input.steps)) return undefined
  if (input.steps.length < 1 || input.steps.length > MAX_PROGRAM_STEPS) return undefined
  const steps: ToolProgramStep[] = []
  for (const entry of input.steps) {
    const step = decodeToolProgramStep(entry)
    if (!step) return undefined
    steps.push(step)
  }
  if (programEncoder.encode(JSON.stringify(steps)).byteLength > MAX_STEPS_BYTES) return undefined
  return steps
}

export { decodeItemRef, decodeStepRef, decodeTemplateValue, decodeToolProgramSteps }
