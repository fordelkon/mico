import * as z from 'zod'

const MemoryScopeSchema = z.enum(['user', 'project'])
const MemoryCategorySchema = z.enum(['user', 'feedback', 'project', 'reference'])
const MemoryVerificationStateSchema = z.enum(['verified', 'unverified', 'rejected'])
const MemoryKnowledgeClassSchema = z.enum([
  'constraint',
  'procedural',
  'belief',
  'preference',
  'episodic'
])
const MemoryEnforcementSchema = z.enum(['hard_guardrail', 'default_policy', 'soft_style'])
const MemoryDriftStateSchema = z.enum([
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
])
const MemoryTaskPhaseSchema = z.enum(['focused_execution', 'planning_or_qa', 'verification'])
const MemoryTaintLevelSchema = z.enum(['clean', 'untrusted_context'])

type MemoryScope = z.infer<typeof MemoryScopeSchema>
type MemoryCategory = z.infer<typeof MemoryCategorySchema>
type MemoryVerificationState = z.infer<typeof MemoryVerificationStateSchema>
type MemoryKnowledgeClass = z.infer<typeof MemoryKnowledgeClassSchema>
type MemoryEnforcement = z.infer<typeof MemoryEnforcementSchema>
type MemoryDriftState = z.infer<typeof MemoryDriftStateSchema>
type MemoryTaskPhase = z.infer<typeof MemoryTaskPhaseSchema>
type MemoryTaintLevel = z.infer<typeof MemoryTaintLevelSchema>

export {
  MemoryCategorySchema,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryKnowledgeClassSchema,
  MemoryScopeSchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryVerificationStateSchema,
  type MemoryCategory,
  type MemoryDriftState,
  type MemoryEnforcement,
  type MemoryKnowledgeClass,
  type MemoryScope,
  type MemoryTaintLevel,
  type MemoryTaskPhase,
  type MemoryVerificationState
}
