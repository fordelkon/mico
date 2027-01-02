import type { ToolCall } from '@mico/agent-core'
import type { ApprovalGrantMatcherKind } from '@mico/protocol'

import type { ApprovalGrantStorePort } from '../../../ports/session-store'
import type { ToolOperation } from '../../../ports/tool-contract'
import { isContainedWithinPath } from '../../../workspace/paths'
import { extractMcpToolName, parseMcpToolKey, resolveCanonicalDirectory } from './matcher'

type ReadOnlyGrantViewOptions = {
  readonly allowedTools?: ReadonlySet<string> | readonly string[]
  readonly cwdConstraint?: string
  readonly mcpGate?: (serverId: string, toolName: string) => boolean
}

const READ_ONLY_GRANT_VIEWS = new WeakSet<ApprovalGrantStorePort>()

function toAllowedToolSet(
  allowedTools: ReadonlySet<string> | readonly string[] | undefined
): ReadonlySet<string> | undefined {
  if (allowedTools === undefined) return undefined
  return allowedTools instanceof Set ? allowedTools : new Set(allowedTools)
}

function isMatcherKindAllowedByTools(
  matcherKind: ApprovalGrantMatcherKind,
  allowedTools: ReadonlySet<string> | undefined
): boolean {
  if (allowedTools === undefined) return true
  if (matcherKind === 'bash_prefix') return allowedTools.has('Bash')
  if (matcherKind === 'file_dir') return allowedTools.has('Write') || allowedTools.has('Edit')
  if (matcherKind === 'mcp_tool') return allowedTools.has('CallMcpTool')
  if (matcherKind === 'code_mode_edit_plan') {
    return allowedTools.has('RunCodeProgram') || allowedTools.has('RunCode')
  }
  return allowedTools.has('Bash') || allowedTools.has('CallMcpTool')
}

function createGrantConstraints(options: ReadOnlyGrantViewOptions) {
  const allowedTools = toAllowedToolSet(options.allowedTools)
  const { cwdConstraint, mcpGate } = options
  let constraint: Promise<string> | undefined

  function canonicalCwd(): Promise<string> | undefined {
    if (cwdConstraint === undefined) return undefined
    constraint ??= resolveCanonicalDirectory(cwdConstraint)
    return constraint
  }

  function allowsMatcher(kind: ApprovalGrantMatcherKind, value: string): boolean {
    if (!isMatcherKindAllowedByTools(kind, allowedTools)) return false
    if (kind !== 'mcp_tool' || !mcpGate) return true
    const parsed = parseMcpToolKey(value)
    return parsed !== null && mcpGate(parsed.serverId, parsed.toolName)
  }

  async function allowsOperation(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation
  ): Promise<boolean> {
    if (allowedTools && !allowedTools.has(call.toolName)) {
      const kind =
        operation.kind === 'command'
          ? 'bash_prefix'
          : operation.kind === 'file-write'
            ? 'file_dir'
            : operation.kind === 'mcp'
              ? 'mcp_tool'
              : undefined
      if (!kind || !isMatcherKindAllowedByTools(kind, allowedTools)) return false
    }
    const root = canonicalCwd()
    if (root && !isContainedWithinPath(await root, await resolveCanonicalDirectory(cwd))) {
      return false
    }
    return (
      operation.kind !== 'mcp' ||
      !mcpGate ||
      mcpGate(operation.server.serverId, extractMcpToolName(call))
    )
  }

  return { canonicalCwd, allowsMatcher, allowsOperation }
}

function isReadOnlyGrantView(store: ApprovalGrantStorePort | undefined): boolean {
  return store !== undefined && READ_ONLY_GRANT_VIEWS.has(store)
}

/**
 * Wraps a parent `ApprovalGrantStorePort` in a strictly read-only, attenuated view so
 * child subagents can reuse parent grants within their allowed toolset, working directory,
 * and MCP gate without being able to create, widen, or revoke parent grants.
 */
function createReadOnlyGrantView(
  parentStore: ApprovalGrantStorePort,
  options: ReadOnlyGrantViewOptions = {}
): ApprovalGrantStorePort {
  const constraints = createGrantConstraints(options)
  const view: ApprovalGrantStorePort = {
    async findMatchingGrant(input) {
      if (!constraints.allowsMatcher(input.matcherKind, input.matcherValue)) return null
      let effectiveCwd = input.canonicalCwd
      const constraintPromise = constraints.canonicalCwd()
      if (constraintPromise !== undefined) {
        const canonicalConstraint = await constraintPromise
        if (input.canonicalCwd) {
          const canonicalCandidate = await resolveCanonicalDirectory(input.canonicalCwd)
          if (!isContainedWithinPath(canonicalConstraint, canonicalCandidate)) {
            return null
          }
        } else {
          effectiveCwd = canonicalConstraint
        }
      }
      return parentStore.findMatchingGrant({
        ...input,
        canonicalCwd: effectiveCwd
      })
    },
    createGrant() {
      throw new Error('Read-only approval grant view cannot create or widen parent grants.')
    },
    async recordUse(grantId, now) {
      return parentStore.recordUse(grantId, now)
    },
    async listGrants(listOptions) {
      const [grants, canonicalConstraint] = await Promise.all([
        parentStore.listGrants(listOptions),
        constraints.canonicalCwd()
      ])
      return grants.filter((grant) => {
        if (!constraints.allowsMatcher(grant.matcherKind, grant.matcherValue)) return false
        if (
          canonicalConstraint !== undefined &&
          grant.canonicalCwd !== undefined &&
          grant.canonicalCwd !== null &&
          !isContainedWithinPath(grant.canonicalCwd, canonicalConstraint) &&
          !isContainedWithinPath(canonicalConstraint, grant.canonicalCwd)
        ) {
          return false
        }
        return true
      })
    },
    revokeGrant() {
      return false
    },
    revokeAllGrants() {
      return 0
    },
    revokeBySchemaDrift() {
      return 0
    }
  }

  READ_ONLY_GRANT_VIEWS.add(view)
  return view
}

export {
  createGrantConstraints,
  createReadOnlyGrantView,
  isReadOnlyGrantView,
  type ReadOnlyGrantViewOptions
}
