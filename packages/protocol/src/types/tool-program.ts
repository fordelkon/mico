import type { JsonValue } from './json'

const MAX_PROGRAM_STEPS = 12
const MAX_STEPS = MAX_PROGRAM_STEPS
const MAX_FOR_EACH_ITEMS = 16
const DEFAULT_FOR_EACH_ITEMS = 8
const MAX_PROGRAM_CONCURRENCY = 6
const MAX_TOTAL_SUBCALLS = 24
const MAX_ARGUMENT_CHARS = 4_096
const MAX_SELECT_JSON_PATHS = 16
const MAX_SELECT_REGEX_CHARS = 256
const MAX_SELECT_TAKE = 2_000
const MAX_SELECT_TAIL = 2_000
const MAX_SELECT_LINE_CHARS = 4_096
const MAX_TEMPLATE_REFS = 16

const PROGRAM_TAINT_LABELS = ['clean', 'private_local', 'untrusted_external'] as const

const TOOL_PROGRAM_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'SearchMemory',
  'SearchSkills',
  'ReadSkillResource',
  'SearchMcpTools',
  'CallMcpTool'
] as const

type ProgramTaintLabel = (typeof PROGRAM_TAINT_LABELS)[number]
type ToolProgramTool = (typeof TOOL_PROGRAM_TOOLS)[number]

type StepRef = {
  from_step: number
  as?: 'string' | 'number'
}

type ItemRef = {
  item: true
  as?: 'string' | 'number'
}

type TemplateRef = { from_step: number } | { item: true }

type TemplateValue = {
  template: string
  refs?: Record<string, TemplateRef>
}

type ToolProgramScalarOrRef = string | number | boolean | null | StepRef | ItemRef | TemplateValue

type ToolProgramNestedValue =
  | ToolProgramScalarOrRef
  | ToolProgramScalarOrRef[]
  | Record<string, ToolProgramScalarOrRef | ToolProgramScalarOrRef[] | JsonValue>

type ToolProgramValue =
  | string
  | number
  | boolean
  | StepRef
  | ItemRef
  | TemplateValue
  | ToolProgramScalarOrRef[]
  | Record<string, ToolProgramNestedValue>

type ToolProgramFieldSelect = {
  delimiter: string
  index: number
}

type ToolProgramSelect = {
  json_extract?: string[]
  strip_header?: boolean
  contains?: string
  exclude?: string
  regex?: string
  regex_group?: number
  field?: ToolProgramFieldSelect
  trim?: boolean
  unique?: boolean
  sort?: 'asc' | 'desc'
  skip?: number
  take?: number
  tail?: number
  max_line_chars?: number
  count?: boolean
}

type ToolProgramForEach = {
  from_step: number
  max_items?: number
  mode?: 'lines' | 'json_array'
}

type ToolProgramWhen = {
  from_step: number
  condition: 'non_empty' | 'empty' | 'succeeded' | 'failed'
  contains?: string
}

type ToolProgramStep = {
  tool: ToolProgramTool
  input: Record<string, ToolProgramValue>
  select?: ToolProgramSelect
  for_each?: ToolProgramForEach
  when?: ToolProgramWhen
  continue_on_error?: boolean
}

type ToolProgramInput = {
  steps: ToolProgramStep[]
  return_steps?: number[]
}

function formatProgramProgress(step: number): string {
  return `Started step ${step}.\n`
}

export type {
  ItemRef,
  ProgramTaintLabel,
  StepRef,
  TemplateRef,
  TemplateValue,
  ToolProgramFieldSelect,
  ToolProgramForEach,
  ToolProgramInput,
  ToolProgramNestedValue,
  ToolProgramScalarOrRef,
  ToolProgramSelect,
  ToolProgramStep,
  ToolProgramTool,
  ToolProgramValue,
  ToolProgramWhen
}
export {
  DEFAULT_FOR_EACH_ITEMS,
  formatProgramProgress,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_CONCURRENCY,
  MAX_PROGRAM_STEPS,
  MAX_SELECT_JSON_PATHS,
  MAX_SELECT_LINE_CHARS,
  MAX_SELECT_REGEX_CHARS,
  MAX_SELECT_TAIL,
  MAX_SELECT_TAKE,
  MAX_STEPS,
  MAX_TEMPLATE_REFS,
  MAX_TOTAL_SUBCALLS,
  PROGRAM_TAINT_LABELS,
  TOOL_PROGRAM_TOOLS
}
