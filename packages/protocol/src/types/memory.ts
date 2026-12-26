const MEMORY_SCOPES = ['user', 'project'] as const
const MEMORY_CATEGORIES = ['user', 'feedback', 'project', 'reference'] as const
const MEMORY_VERIFICATION_STATES = ['verified', 'unverified', 'rejected'] as const
const MEMORY_KNOWLEDGE_CLASSES = [
  'constraint',
  'procedural',
  'belief',
  'preference',
  'episodic'
] as const
const MEMORY_ENFORCEMENTS = ['hard_guardrail', 'default_policy', 'soft_style'] as const
const MEMORY_DRIFT_STATES = [
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
] as const
const MEMORY_TASK_PHASES = ['focused_execution', 'planning_or_qa', 'verification'] as const
const MEMORY_TAINT_LEVELS = ['clean', 'untrusted_context'] as const

type MemoryScope = (typeof MEMORY_SCOPES)[number]
type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]
type MemoryVerificationState = (typeof MEMORY_VERIFICATION_STATES)[number]
type MemoryKnowledgeClass = (typeof MEMORY_KNOWLEDGE_CLASSES)[number]
type MemoryEnforcement = (typeof MEMORY_ENFORCEMENTS)[number]
type MemoryDriftState = (typeof MEMORY_DRIFT_STATES)[number]
type MemoryTaskPhase = (typeof MEMORY_TASK_PHASES)[number]
type MemoryTaintLevel = (typeof MEMORY_TAINT_LEVELS)[number]

export type {
  MemoryCategory,
  MemoryDriftState,
  MemoryEnforcement,
  MemoryKnowledgeClass,
  MemoryScope,
  MemoryTaintLevel,
  MemoryTaskPhase,
  MemoryVerificationState
}
export {
  MEMORY_CATEGORIES,
  MEMORY_DRIFT_STATES,
  MEMORY_ENFORCEMENTS,
  MEMORY_KNOWLEDGE_CLASSES,
  MEMORY_SCOPES,
  MEMORY_TAINT_LEVELS,
  MEMORY_TASK_PHASES,
  MEMORY_VERIFICATION_STATES
}
