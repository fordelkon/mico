import * as z from 'zod'
import {
  type ModelReasoningCapabilities,
  THINKING_SELECTIONS,
  type ThinkingSelection
} from './reasoning'

const ThinkingSelectionSchema = z.enum(THINKING_SELECTIONS) satisfies z.ZodType<ThinkingSelection>

const ModelReasoningCapabilitiesSchema = z.object({
  availability: z.enum(['supported', 'unknown']).optional(),
  selectableEfforts: z.array(ThinkingSelectionSchema).min(2),
  defaultEffort: ThinkingSelectionSchema
}) satisfies z.ZodType<ModelReasoningCapabilities>

export { ModelReasoningCapabilitiesSchema, ThinkingSelectionSchema }
