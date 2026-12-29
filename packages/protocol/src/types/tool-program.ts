import type { JsonValue } from './json'

/** Historical steps retained in saved chat tool traces. */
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

export type {
  ItemRef,
  StepRef,
  TemplateValue,
  ToolProgramForEach,
  ToolProgramSelect,
  ToolProgramStep,
  ToolProgramValue,
  ToolProgramWhen
}
export { TOOL_PROGRAM_TOOLS }
