import type { ThinkingSelection } from './chat'
import type { CodeModeLoadout } from './code-mode'
import type {
  ApprovalMode,
  OsSandboxBackend,
  SandboxMode,
  SandboxNetworkPolicy
} from './permissions'

const EXCLUDABLE_TOOL_NAMES = [
  'Read',
  'Glob',
  'Grep',
  'Edit',
  'Write',
  'Bash',
  'RunToolProgram',
  'RunCodeProgram',
  'RunCode',
  'ReadToolResult',
  'DelegateResearch',
  'DelegateTask',
  'SpawnAgent',
  'SendAgent',
  'WaitAgents',
  'StopAgent',
  'ReadTaskProgress',
  'RecordTaskProgress',
  'ReadTaskGraph',
  'UpdateTaskGraph',
  'FoldContext',
  'SearchSkills',
  'LoadSkill',
  'ReadSkillResource',
  'SaveSkill',
  'SearchMemory',
  'RememberMemory',
  'ForgetMemory',
  'SearchMcpTools',
  'CallMcpTool'
] as const

type ExcludableToolName = (typeof EXCLUDABLE_TOOL_NAMES)[number]

type AgentPermissionBehavior = 'default' | 'ask' | 'block'
type AgentPromptPreset = 'standard' | 'frontier' | 'minimal'
type AgentBashSandboxMode = 'auto' | OsSandboxBackend
type AgentToolAccessMode = 'default' | 'read-only' | 'none'

type AgentAutoClassifyRulesDefaults = {
  environment: string[]
  allow: string[]
  softDeny: string[]
  hardDeny: string[]
}

type AgentAutoClassifyDefaults = {
  model?: string
  stage1Model?: string
  timeoutMs: number
  maxConsecutiveDenials: number
  maxWindowDenials: number
  rules: AgentAutoClassifyRulesDefaults
}

type AgentPermissionsDefaults = {
  read: AgentPermissionBehavior
  change: AgentPermissionBehavior
  shell: AgentPermissionBehavior
  mcp: AgentPermissionBehavior
  memory: AgentPermissionBehavior
  autoAllowSafeCommands: boolean
  protectSensitiveReads: boolean
  blockDangerousCommands: boolean
  autoClassify: AgentAutoClassifyDefaults
}

type AgentSandboxDefaults = {
  mode: AgentBashSandboxMode
  failClosed: boolean
  denyNetwork: boolean
  networkPolicy: SandboxNetworkPolicy
  allowedDomains: string[]
  deniedReadPaths: string[]
}

type AgentVerificationGateDefaults = {
  enabled: boolean
  maxUnverifiedNudges: number
  detectAntiCheat: boolean
  maxAntiCheatBlocks: number
  verifyCitations: boolean
  requireSpecAudit: boolean
  stallRepeatThreshold: number
  detectOscillation: boolean
  readDriftThreshold: number
}

type AgentReasoningSandwichDefaults = {
  enabled: boolean
  planningEffort: ThinkingSelection
  implementationEffort: ThinkingSelection
  verificationEffort: ThinkingSelection
  planningSteps: number
  escalationEffort: ThinkingSelection
  escalateAfterVerifyFailures: number
  allowBudgetMode: boolean
}

type AgentSpecCriticDefaults = {
  enabled: boolean
  model: string | null
  thinkingEffort: ThinkingSelection
  preferDiff: boolean
  criticTimeoutSeconds: number
}

type AgentHarnessDefaults = {
  localContextSnapshot: boolean
  editFeedback: boolean
  verificationGate: AgentVerificationGateDefaults
  reasoningSandwich: AgentReasoningSandwichDefaults
  specCritic: AgentSpecCriticDefaults
}

type AgentMcpPolicyDefaults = {
  includeOnline: boolean
  defaultTimeoutSeconds: number
  catalogTtlSeconds: number
}

type AgentHookRuleDefaults = {
  id: string
  name: string
  enabled: boolean
  tool: string
  projectId: string | null
  field: 'always' | 'file_path' | 'command'
  contains: string
  action: 'ask' | 'block'
  reason: string
}

type AgentResearchRoleDefaults = {
  id: string
  model?: string | null
  name: string
  instructions: string
}

type AgentResearchDefaults = {
  workerTokens: number
  consecutiveFailures: number
  enabled: boolean
  /** Apply the saved tasks limit to worker starts and resumes in a turn. */
  limitWorkerStarts: boolean
  tasks: number
  /** Apply the saved count limits independently by role. */
  limitCoderSteps: boolean
  limitReaderSteps: boolean
  steps: number
  limitWorkerTime: boolean
  timeout: number
  allowFork: boolean
  roles: AgentResearchRoleDefaults[]
  selected: string | null
}

type AgentSettingsDefaults = {
  defaultSandboxMode: SandboxMode
  defaultApprovalMode: ApprovalMode
  toolAccess: AgentToolAccessMode
  codeMode: CodeModeLoadout
  delegateTask: boolean
  permissions: AgentPermissionsDefaults
  sandbox: AgentSandboxDefaults
  harness: AgentHarnessDefaults
  mcp: AgentMcpPolicyDefaults
  promptPreset: AgentPromptPreset
  appendSystemPrompt: string
  bashTimeoutSeconds: number
  excludeTools: ExcludableToolName[]
  hooks: AgentHookRuleDefaults[]
  maxSteps: number
  maxMinutes: number
  maxTools: number
  research: AgentResearchDefaults
}

/**
 * Pure zero-Zod agent settings defaults kept synchronized with `AgentSettingsSchema.parse({})`.
 * Safe to import from renderer and preload bundles without pulling in Zod.
 */
const DEFAULT_AGENT_SETTINGS: AgentSettingsDefaults = {
  defaultSandboxMode: 'workspace-write',
  defaultApprovalMode: 'ask',
  toolAccess: 'default',
  codeMode: 'hybrid',
  delegateTask: true,
  permissions: {
    read: 'default',
    change: 'default',
    shell: 'default',
    mcp: 'default',
    memory: 'default',
    autoAllowSafeCommands: true,
    protectSensitiveReads: true,
    blockDangerousCommands: true,
    autoClassify: {
      timeoutMs: 15_000,
      maxConsecutiveDenials: 3,
      maxWindowDenials: 10,
      rules: {
        environment: [],
        allow: [],
        softDeny: [],
        hardDeny: []
      }
    }
  },
  sandbox: {
    mode: 'auto',
    failClosed: false,
    denyNetwork: false,
    networkPolicy: 'deny',
    allowedDomains: [],
    deniedReadPaths: []
  },
  harness: {
    localContextSnapshot: true,
    editFeedback: true,
    verificationGate: {
      enabled: true,
      maxUnverifiedNudges: 2,
      detectAntiCheat: true,
      maxAntiCheatBlocks: 2,
      verifyCitations: false,
      requireSpecAudit: false,
      stallRepeatThreshold: 2,
      detectOscillation: true,
      readDriftThreshold: 7
    },
    reasoningSandwich: {
      enabled: false,
      planningEffort: 'high',
      implementationEffort: 'low',
      verificationEffort: 'high',
      planningSteps: 1,
      escalationEffort: 'medium',
      escalateAfterVerifyFailures: 2,
      allowBudgetMode: false
    },
    specCritic: {
      enabled: false,
      model: null,
      thinkingEffort: 'low',
      preferDiff: true,
      criticTimeoutSeconds: 25
    }
  },
  mcp: {
    includeOnline: true,
    defaultTimeoutSeconds: 30,
    catalogTtlSeconds: 60
  },
  promptPreset: 'standard',
  appendSystemPrompt: '',
  bashTimeoutSeconds: 120,
  excludeTools: [],
  hooks: [],
  maxSteps: 0,
  maxMinutes: 0,
  maxTools: 0,
  research: {
    workerTokens: 0,
    consecutiveFailures: 0,
    enabled: true,
    limitWorkerStarts: false,
    tasks: 6,
    limitCoderSteps: false,
    limitReaderSteps: false,
    steps: 24,
    limitWorkerTime: false,
    timeout: 600,
    allowFork: true,
    roles: [],
    selected: null
  }
}

export type {
  AgentAutoClassifyDefaults,
  AgentAutoClassifyRulesDefaults,
  AgentBashSandboxMode,
  AgentHarnessDefaults,
  AgentHookRuleDefaults,
  AgentMcpPolicyDefaults,
  AgentPermissionBehavior,
  AgentPermissionsDefaults,
  AgentPromptPreset,
  AgentReasoningSandwichDefaults,
  AgentResearchDefaults,
  AgentResearchRoleDefaults,
  AgentSandboxDefaults,
  AgentSettingsDefaults,
  AgentSpecCriticDefaults,
  AgentToolAccessMode,
  AgentVerificationGateDefaults,
  ExcludableToolName
}
export { DEFAULT_AGENT_SETTINGS, EXCLUDABLE_TOOL_NAMES }
