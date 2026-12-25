import { ProjectIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const WorkspaceFilesFilterSchema = z.strictObject({
  projectId: ProjectIdSchema,
  query: z.string().trim().max(1024).optional(),
  paths: z.array(z.string().min(1).max(4096)).max(4096).optional()
})

const WorkspaceFilesRequestSchema = z.union([
  WorkspaceFilesFilterSchema,
  ProjectIdSchema.transform(
    (projectId): z.output<typeof WorkspaceFilesFilterSchema> => ({ projectId })
  )
])

const WorkspaceFileEntrySchema = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(['file', 'directory']),
  depth: z.number().int().nonnegative(),
  size: z.number().int().nonnegative().optional()
})

const WorkspaceFileTreeSchema = z.object({
  projectId: ProjectIdSchema,
  entries: z.array(WorkspaceFileEntrySchema),
  truncated: z.boolean()
})

const WorkspaceFilePreviewRequestSchema = z.object({
  projectId: ProjectIdSchema,
  relativePath: z.string().trim().min(1).max(1024)
})

const WorkspaceFilePreviewSchema = z.object({
  path: z.string(),
  text: z.string(),
  rawBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  isBinary: z.boolean(),
  redactedSecretsCount: z.number().int().nonnegative(),
  language: z.string().optional()
})

const WorkspaceGitFileStatusSchema = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
  'conflicted'
])

const WorkspaceGitChangeSchema = z.object({
  path: z.string(),
  status: WorkspaceGitFileStatusSchema,
  staged: z.boolean(),
  unstaged: z.boolean(),
  originalPath: z.string().optional()
})

const WorkspaceGitChangesSchema = z.object({
  projectId: ProjectIdSchema,
  isGitRepo: z.boolean(),
  branch: z.string().nullable(),
  files: z.array(WorkspaceGitChangeSchema),
  truncated: z.boolean()
})

const WorkspaceGitFileDiffRequestSchema = z.object({
  projectId: ProjectIdSchema,
  relativePath: z.string().trim().min(1).max(1024)
})

const WorkspaceGitFileDiffSchema = z.object({
  path: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
  isBinary: z.boolean(),
  redactedSecretsCount: z.number().int().nonnegative()
})

type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntrySchema>
type WorkspaceFileTree = z.infer<typeof WorkspaceFileTreeSchema>
type WorkspaceFilePreviewRequest = z.infer<typeof WorkspaceFilePreviewRequestSchema>
type WorkspaceFilePreview = z.infer<typeof WorkspaceFilePreviewSchema>
type WorkspaceGitFileStatus = z.infer<typeof WorkspaceGitFileStatusSchema>
type WorkspaceGitChange = z.infer<typeof WorkspaceGitChangeSchema>
type WorkspaceGitChanges = z.infer<typeof WorkspaceGitChangesSchema>
type WorkspaceGitFileDiffRequest = z.infer<typeof WorkspaceGitFileDiffRequestSchema>
type WorkspaceGitFileDiff = z.infer<typeof WorkspaceGitFileDiffSchema>

export type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFilePreviewRequest,
  WorkspaceFileTree,
  WorkspaceGitChange,
  WorkspaceGitChanges,
  WorkspaceGitFileDiff,
  WorkspaceGitFileDiffRequest,
  WorkspaceGitFileStatus
}
export {
  WorkspaceFilesRequestSchema,
  WorkspaceFileEntrySchema,
  WorkspaceFilePreviewRequestSchema,
  WorkspaceFilePreviewSchema,
  WorkspaceFileTreeSchema,
  WorkspaceGitChangeSchema,
  WorkspaceGitChangesSchema,
  WorkspaceGitFileDiffRequestSchema,
  WorkspaceGitFileDiffSchema,
  WorkspaceGitFileStatusSchema
}
