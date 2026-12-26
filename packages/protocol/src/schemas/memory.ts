import * as z from 'zod'
import {
  MEMORY_CATEGORIES,
  MEMORY_DRIFT_STATES,
  MEMORY_ENFORCEMENTS,
  MEMORY_KNOWLEDGE_CLASSES,
  MEMORY_SCOPES,
  MEMORY_TAINT_LEVELS,
  MEMORY_TASK_PHASES,
  MEMORY_VERIFICATION_STATES
} from '../types/memory'

const MemoryScopeSchema = z.enum(MEMORY_SCOPES)
const MemoryCategorySchema = z.enum(MEMORY_CATEGORIES)
const MemoryVerificationStateSchema = z.enum(MEMORY_VERIFICATION_STATES)
const MemoryKnowledgeClassSchema = z.enum(MEMORY_KNOWLEDGE_CLASSES)
const MemoryEnforcementSchema = z.enum(MEMORY_ENFORCEMENTS)
const MemoryDriftStateSchema = z.enum(MEMORY_DRIFT_STATES)
const MemoryTaskPhaseSchema = z.enum(MEMORY_TASK_PHASES)
const MemoryTaintLevelSchema = z.enum(MEMORY_TAINT_LEVELS)

export {
  MemoryCategorySchema,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryKnowledgeClassSchema,
  MemoryScopeSchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryVerificationStateSchema
}
