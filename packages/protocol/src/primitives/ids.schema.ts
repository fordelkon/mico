import * as z from 'zod'

const ModelEntryIdSchema = z.string().trim().min(1)
const SessionIdSchema = z.string().trim().min(1)
const TurnRequestIdSchema = z.string().trim().min(1)
const ProjectIdSchema = z.string().trim().min(1)
const SessionTitleSchema = z.string().trim().min(1).max(200)
const FollowUpIdSchema = z.string().trim().min(1).max(64)
const TaskNodeIdSchema = z.string().trim().min(1).max(64)
const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/)
const ArtifactHandleSchema = z.string().regex(/^[a-f0-9]{24}$/)

export {
  ArtifactHandleSchema,
  FollowUpIdSchema,
  ModelEntryIdSchema,
  ProjectIdSchema,
  SessionIdSchema,
  SessionTitleSchema,
  Sha256HexSchema,
  TaskNodeIdSchema,
  TurnRequestIdSchema
}
