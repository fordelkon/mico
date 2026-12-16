import * as z from 'zod'

const WorkspaceProjectIdSchema = z.string().trim().min(1)
const WorkspaceProjectSchema = z.object({
  id: WorkspaceProjectIdSchema,
  name: z.string().trim().min(1),
  rootPath: z.string().trim().min(1),
  isDefault: z.boolean()
})

type WorkspaceProject = z.infer<typeof WorkspaceProjectSchema>

export { WorkspaceProjectIdSchema, WorkspaceProjectSchema }
export type { WorkspaceProject }
