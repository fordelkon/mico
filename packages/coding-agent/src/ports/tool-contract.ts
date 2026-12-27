import type { JsonObject } from '@mico/ai-providers'
import type { OsSandboxBackend, ToolPermissionData } from '@mico/protocol'

type ActiveBashSandbox = OsSandboxBackend

type BashCommandIntent = 'read_only' | 'workspace_verify' | 'standard' | 'dangerous'

type BashCommandClassification = {
  intent: BashCommandIntent
  riskNotice?: string
  matchedRule?: string
}

type ToolInput = JsonObject

/** Effects derived from schema-validated input, independent of provider tool names. */
type ToolOperation =
  | { kind: 'read-only' }
  | { kind: 'file-read'; path: string }
  | { kind: 'file-write'; path: string; allowMissing: boolean }
  | {
      kind: 'command'
      intent?: BashCommandIntent
      riskNotice?: string
      requiresSandboxForAutoApproval?: boolean
    }
  | { kind: 'mcp'; server: NonNullable<ToolPermissionData['mcp']>; schemaDigest?: string }
  | { kind: 'memory-write'; scope: 'user' | 'project' }
  | { kind: 'delegate-writable'; role: string; ownedPaths: readonly string[] }
  | { kind: 'unknown' }

export type {
  ActiveBashSandbox,
  BashCommandClassification,
  BashCommandIntent,
  ToolInput,
  ToolOperation
}
