import {
  type AgentPlugin,
  definePlugin,
  defineStateKey,
  type ToolOperation
} from '@mico/coding-agent'
import { redactSecrets } from '@mico/coding-agent/primitives'
import type { JsonObject } from '@mico/ai-providers'
import {
  createInitialScopedTaintState,
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  observeTaintAfterTool,
  type ScopedTaintState
} from './policy/taint-gate'
import { analyzeShellCommand } from './shell'

interface GovernancePluginOptions {
  /** Enable Lethal Trifecta cross-tool taint gating (default: `true`). */
  readonly enableTaintGate?: boolean
  /** Redact detected credentials/secrets from tool outputs (default: `true`). */
  readonly redactToolOutputs?: boolean
  /** Optional external persistence callback for session taint updates. */
  readonly onTaintChange?: (sessionId: string, taint: ScopedTaintState) => void
  /** Initial persisted taint state when resuming a session. */
  readonly initialTaint?: ScopedTaintState
}

/**
 * Typed session taint state slot — preserves taint across compaction (ADR-006)
 * and resets cleanly when the session is explicitly reset.
 */
const taintStateKey = defineStateKey<ScopedTaintState>({
  id: 'plugin:governance:taint',
  initial: createInitialScopedTaintState,
  // ADR-006 invariant: compaction must NEVER erase session taint.
  onCompact: (state) => state,
  onReset: createInitialScopedTaintState
})

function inferToolOperationForTaint(toolName: string, input: JsonObject): ToolOperation {
  if (toolName === 'Bash') {
    const rawCmd = input.command
    const boxed = rawCmd === null || rawCmd === undefined ? null : Object(rawCmd)
    const command = boxed instanceof String ? boxed.valueOf() : ''
    const analyzed = command ? analyzeShellCommand(command) : undefined
    return analyzed
      ? { kind: 'command', intent: analyzed.intentResult.intent, analyzed }
      : { kind: 'command' }
  }
  if (toolName === 'RememberMemory' || toolName === 'ForgetMemory') {
    return { kind: 'memory-write', scope: 'project' }
  }
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'ApplyEditPlan') {
    const rawPath = input.file_path
    const boxed = rawPath === null || rawPath === undefined ? null : Object(rawPath)
    const path = boxed instanceof String ? boxed.valueOf() : ''
    return { kind: 'file-write', path, allowMissing: toolName === 'Write' }
  }
  if (toolName === 'Read') {
    const rawPath = input.file_path
    const boxed = rawPath === null || rawPath === undefined ? null : Object(rawPath)
    const path = boxed instanceof String ? boxed.valueOf() : ''
    return { kind: 'file-read', path }
  }
  if (toolName === 'CallMcpTool') {
    const rawServerId = input.serverId
    const boxedServerId =
      rawServerId === null || rawServerId === undefined ? null : Object(rawServerId)
    const serverId = boxedServerId instanceof String ? boxedServerId.valueOf() : 'external'
    return {
      kind: 'mcp',
      server: { serverId, serverName: 'external', target: 'external' }
    }
  }
  return { kind: 'read-only' }
}

/**
 * Official Governance plugin (`@mico/plugin-governance`):
 * Lethal Trifecta cross-tool taint gating + secret redaction over a compaction-safe `StateKey`.
 */
function createGovernancePlugin(options: GovernancePluginOptions = {}): AgentPlugin {
  const enableTaint = options.enableTaintGate ?? true
  const enableRedaction = options.redactToolOutputs ?? true
  let turnCounter = 0

  return definePlugin({
    name: 'mico-governance',
    setup(api) {
      let seeded = false

      api.onBeforeTurn((event, ctx) => {
        turnCounter += 1
        if (!seeded && options.initialTaint !== undefined) {
          seeded = true
          ctx.setState(taintStateKey, options.initialTaint)
          return
        }
        if (enableTaint) {
          const current = ctx.getState(taintStateKey)
          const declassified = declassifyOnHumanBoundary(current)
          if (declassified !== current) {
            ctx.setState(taintStateKey, declassified)
            options.onTaintChange?.(event.sessionId, declassified)
          }
        }
      })

      if (enableTaint) {
        api.onBeforeToolCall((event, ctx) => {
          const taint = ctx.getState(taintStateKey)
          const operation = inferToolOperationForTaint(event.toolName, event.input)
          const isOutboundBash =
            operation.kind === 'command' &&
            (operation.analyzed?.networkDirection === 'outbound' ||
              operation.analyzed?.networkDirection === 'both')
          const rawEnforcement = event.input.enforcement
          const boxedEnforcement =
            rawEnforcement === null || rawEnforcement === undefined ? null : Object(rawEnforcement)
          const memoryEnforcement =
            boxedEnforcement instanceof String ? boxedEnforcement.valueOf() : undefined

          const decision = evaluateTaintSinkGate({
            taint,
            toolName: event.toolName,
            operation,
            isOutboundBash,
            memoryEnforcement,
            currentTurnId: `turn-${turnCounter}`
          })
          if (!decision) return { action: 'allow' }
          if (decision.action === 'block') {
            return { action: 'block', reason: decision.reason }
          }
          return { action: 'require_approval', reason: decision.reason }
        })
      }

      api.onAfterToolResult((event, ctx) => {
        let output = event.output
        let secretRedacted = false
        if (enableRedaction && output.length > 0) {
          const redacted = redactSecrets(output)
          if (redacted.redactedCount > 0) {
            output = redacted.text
            secretRedacted = true
          }
        }

        if (enableTaint) {
          const current = ctx.getState(taintStateKey)
          const operation = inferToolOperationForTaint(event.toolName, event.input)
          const isInboundUntrustedBash =
            operation.kind === 'command' &&
            (operation.analyzed?.networkDirection === 'inbound' ||
              operation.analyzed?.networkDirection === 'both')
          const isLocalReadBash =
            operation.kind === 'command' && operation.analyzed?.isZeroLocalRead === false
          const next = observeTaintAfterTool({
            taint: current,
            toolName: event.toolName,
            operation,
            secretRedacted,
            isOpenWorldMcp: event.toolName === 'CallMcpTool',
            isInboundUntrustedBash,
            isLocalReadBash,
            turnId: `turn-${turnCounter}`
          })
          if (next !== current) {
            ctx.setState(taintStateKey, next)
            options.onTaintChange?.(event.sessionId, next)
          }
        }

        return secretRedacted ? { output } : undefined
      })
    }
  })
}

export { createGovernancePlugin, taintStateKey, type GovernancePluginOptions }
