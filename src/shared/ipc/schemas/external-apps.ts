import { ProjectIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const ExternalAppCategorySchema = z.enum(['terminal', 'editor', 'file-manager'])

const ExternalAppIdSchema = z.enum([
  'terminal',
  'iterm',
  'ghostty',
  'warp',
  'wezterm',
  'kitty',
  'windows-terminal',
  'powershell',
  'cursor',
  'vscode',
  'vscode-insiders',
  'zed',
  'windsurf',
  'file-manager'
])

const ExternalAppDescriptorSchema = z.strictObject({
  id: ExternalAppIdSchema,
  name: z.string().min(1),
  category: ExternalAppCategorySchema
})

const WorkspaceExternalAppsSchema = z.strictObject({
  apps: z.array(ExternalAppDescriptorSchema)
})

const WorkspaceOpenExternalRequestSchema = z.strictObject({
  projectId: ProjectIdSchema,
  appId: ExternalAppIdSchema,
  relativePath: z.string().trim().min(1).max(1024).optional()
})

type ExternalAppCategory = z.infer<typeof ExternalAppCategorySchema>
type ExternalAppId = z.infer<typeof ExternalAppIdSchema>
type ExternalAppDescriptor = z.infer<typeof ExternalAppDescriptorSchema>
type WorkspaceExternalApps = z.infer<typeof WorkspaceExternalAppsSchema>
type WorkspaceOpenExternalRequest = z.infer<typeof WorkspaceOpenExternalRequestSchema>

export type {
  ExternalAppCategory,
  ExternalAppDescriptor,
  ExternalAppId,
  WorkspaceExternalApps,
  WorkspaceOpenExternalRequest
}
export {
  ExternalAppCategorySchema,
  ExternalAppDescriptorSchema,
  ExternalAppIdSchema,
  WorkspaceExternalAppsSchema,
  WorkspaceOpenExternalRequestSchema
}
