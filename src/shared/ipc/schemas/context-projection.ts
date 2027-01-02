import type {
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionAuxiliaryStep
} from '@mico/protocol'
import {
  ContextProjectionArtifactPreviewSchema,
  ContextProjectionArtifactRequestSchema,
  ContextProjectionAuxiliaryStepSchema,
  ContextProjectionDetailRequestSchema,
  ContextProjectionSnapshotSchema,
  ContextProjectionStepSummarySchema,
  SessionIdSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { SessionDiagnosticsSchema } from './diagnostics'

const RECENT_PROJECTION_STEPS_LIMIT = 60

const SessionContextProjectionsSchema = z.object({
  sessionId: SessionIdSchema,
  diagnostics: SessionDiagnosticsSchema,
  steps: z.array(ContextProjectionStepSummarySchema),
  auxiliarySteps: z.array(ContextProjectionAuxiliaryStepSchema).optional()
})

type SessionContextProjections = z.infer<typeof SessionContextProjectionsSchema>

export {
  ContextProjectionArtifactPreviewSchema,
  ContextProjectionArtifactRequestSchema,
  ContextProjectionAuxiliaryStepSchema,
  ContextProjectionDetailRequestSchema,
  ContextProjectionSnapshotSchema,
  ContextProjectionStepSummarySchema,
  RECENT_PROJECTION_STEPS_LIMIT,
  SessionContextProjectionsSchema
}
export type {
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionAuxiliaryStep,
  SessionContextProjections
}
