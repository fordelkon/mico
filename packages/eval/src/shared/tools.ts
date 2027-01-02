import type { TelemetrySpanEnd } from '@mico/agent-core'
import type { EvalSemanticOpCategory } from '../contracts'

const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(['Edit', 'Write', 'ApplyEditPlan'])

const READ_EXPLORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'List',
  'ListDir',
  'Outline',
  'Search',
  'RunCode',
  'PlanEdits',
  'SpawnAgent',
  'SendAgent',
  'WaitAgents',
  'StopAgent',
  'ReadToolResult',
  'LoadSkill',
  'ReadSkillResource',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory',
  'ReadTaskProgress',
  'ReadTaskGraph'
])

const WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'RunCode',
  'PlanEdits',
  'Edit',
  'Write',
  'ApplyEditPlan',
  'Bash'
])

function classifyModelSpan(
  span: Pick<TelemetrySpanEnd, 'name'>
): Extract<EvalSemanticOpCategory, 'model_primary' | 'model_compaction' | 'model_critic'> {
  if (span.name === 'compaction') return 'model_compaction'
  if (span.name === 'spec-critic') return 'model_critic'
  return 'model_primary'
}

function isCompactionSpan(span: Pick<TelemetrySpanEnd, 'kind' | 'name'>): boolean {
  return span.kind === 'model_step' && classifyModelSpan(span) === 'model_compaction'
}

function isPrimaryModelStepSpan(span: Pick<TelemetrySpanEnd, 'kind' | 'name'>): boolean {
  return span.kind === 'model_step' && classifyModelSpan(span) === 'model_primary'
}

export {
  classifyModelSpan,
  EDIT_TOOL_NAMES,
  isCompactionSpan,
  isPrimaryModelStepSpan,
  READ_EXPLORE_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES
}
