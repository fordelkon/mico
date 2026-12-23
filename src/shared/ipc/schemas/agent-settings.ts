import * as z from 'zod'

const toolGroups = {
  read: ['Read', 'Grep', 'Glob'],
  change: ['Write', 'Edit'],
  shell: ['Bash'],
  mcp: ['CallMcpTool'],
  memory: ['RememberMemory', 'ForgetMemory']
} as const

const behavior = z.enum(['default', 'ask', 'block']).default('default')
const permissionSchema = z.strictObject({
  read: behavior,
  change: behavior,
  shell: behavior,
  mcp: behavior,
  memory: behavior,
  protectSensitiveReads: z.boolean().default(false),
  blockDangerousCommands: z.boolean().default(false)
})

const HookRuleSchema = z
  .strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
    tool: z
      .string()
      .trim()
      .regex(/^(?:\*|[a-zA-Z][a-zA-Z0-9_.-]{0,127})$/),
    projectId: z.string().min(1).max(512).nullable(),
    field: z.enum(['always', 'file_path', 'command']),
    contains: z.string().max(256),
    action: z.enum(['ask', 'block']),
    reason: z.string().trim().max(256)
  })
  .refine((rule) => rule.field === 'always' || rule.contains.trim().length > 0, {
    message: 'Enter text to match or select Any input.'
  })

const role = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(1).max(2000)
})
const AgentSettingsSchema = z
  .strictObject({
    toolAccess: z.enum(['default', 'read-only', 'none']).default('default'),
    permissions: permissionSchema.prefault({}),
    hooks: z.array(HookRuleSchema).max(100).default([]),
    maxSteps: z.int().min(0).max(500).default(0),
    maxMinutes: z.int().min(0).max(1440).default(0),
    maxTools: z.int().min(0).max(1000).default(0),
    research: z
      .strictObject({
        enabled: z.boolean().default(true),
        tasks: z.int().min(1).max(6).default(6),
        steps: z.int().min(2).max(5).default(5),
        timeout: z.int().min(5).max(120).default(120),
        allowFork: z.boolean().default(true),
        roles: z.array(role).max(20).default([]),
        selected: z.uuid().nullable().default(null)
      })
      .prefault({})
  })
  .refine(
    ({ hooks, research }) =>
      new Set(hooks.map((hook) => hook.id)).size === hooks.length &&
      new Set(research.roles.map((item) => item.id)).size === research.roles.length &&
      (research.selected === null || research.roles.some((item) => item.id === research.selected)),
    { message: 'Check for duplicate rules or a missing research profile.' }
  )

type AgentSettings = z.output<typeof AgentSettingsSchema>
type HookRule = z.output<typeof HookRuleSchema>
type ResearchRole = z.output<typeof role>

const HookInputFieldsSchema = z.object({
  file_path: z.string().optional().catch(undefined),
  command: z.string().optional().catch(undefined)
})

type HookMatchInput = z.output<typeof HookInputFieldsSchema>

/** Match the supplied tool arguments literally. Rules do not resolve paths or parse shell syntax. */
function matchesHook(
  rule: HookRule,
  tool: string,
  input: HookMatchInput,
  projectId: string | null
): boolean {
  if (rule.projectId !== null && rule.projectId !== projectId) return false
  if (rule.tool !== '*' && rule.tool !== tool) return false
  if (rule.field === 'always') return true
  const value = input[rule.field]
  return value !== undefined && value.includes(rule.contains)
}

export { AgentSettingsSchema, HookInputFieldsSchema, HookRuleSchema, matchesHook, toolGroups }
export type { AgentSettings, HookMatchInput, HookRule, ResearchRole }
