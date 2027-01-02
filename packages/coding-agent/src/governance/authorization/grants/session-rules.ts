import type { ToolCall } from '@mico/agent-core'
import type { PermissionSessionRule } from '@mico/protocol'

import type { ToolOperation } from '../../../ports/tool-contract'
import { resolveWorkspacePath, type WorkspacePath } from '../../path-policy'
import { isContainedWithinPath } from '../../../workspace/paths'
import { analyzeShellCommand, formatBashGrantToken } from '../../shell'
import { createGrantConstraints, type ReadOnlyGrantViewOptions } from './attenuation'
import {
  isAllowedSessionPrefix,
  parseMcpToolKey,
  resolveCanonicalDirectory,
  resolveGrantCandidate
} from './matcher'

type StoredBashPrefixRule = { value: string; tokens: readonly string[] }
type StoredFileDirRule = { value: string; canonicalDir: string }
type AddSessionRuleOptions = { readonly schemaDigest?: string }

function bucketFor<T>(index: Map<string, T[]>, key: string): T[] {
  let bucket = index.get(key)
  if (!bucket) {
    bucket = []
    index.set(key, bucket)
  }
  return bucket
}

/**
 * Narrow, session-scoped approval rules indexed by scope (`bash_prefix`, `file_dir`, `mcp_tool`):
 * - `bash_prefix`: indexed by `(canonicalCwd, headToken)`; never matches compound commands,
 *   destructive commands, or `dangerous` intent.
 * - `file_dir`: indexed by `canonicalCwd`; never auto-approves protected or sensitive paths.
 * - `mcp_tool`: indexed by exact `${serverId}:${toolName}` and `schemaDigest` when provided.
 * - Returns `undefined` in `O(1)` with zero `realpath` syscalls and zero shell parses when
 *   the target operation scope has no registered rules.
 */
class SessionApprovalRules {
  readonly #orderedRules: PermissionSessionRule[] = []
  readonly #bashByCwdAndHead = new Map<string, Map<string, StoredBashPrefixRule[]>>()
  readonly #fileDirByCwd = new Map<string, StoredFileDirRule[]>()
  readonly #mcpByKey = new Map<string, (string | undefined)[]>()

  hasRulesForOperation(kind: ToolOperation['kind']): boolean {
    if (kind === 'command') return this.#bashByCwdAndHead.size > 0
    if (kind === 'file-write') return this.#fileDirByCwd.size > 0
    if (kind === 'mcp') return this.#mcpByKey.size > 0
    return false
  }

  async addRule(
    cwd: string,
    rule: PermissionSessionRule,
    options?: AddSessionRuleOptions
  ): Promise<boolean> {
    const trimmedValue = rule.value.trim()
    if (!trimmedValue) return false

    if (rule.scope === 'bash_prefix') {
      const analyzed = analyzeShellCommand(trimmedValue)
      const tokens = analyzed.strictSimpleTokens
      if (!tokens || !isAllowedSessionPrefix(analyzed, tokens)) return false
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      let byHead = this.#bashByCwdAndHead.get(canonicalCwd)
      if (!byHead) {
        byHead = new Map<string, StoredBashPrefixRule[]>()
        this.#bashByCwdAndHead.set(canonicalCwd, byHead)
      }
      const bucket = bucketFor(byHead, tokens[0])
      const exists = bucket.some(
        (existing) =>
          existing.tokens.length === tokens.length &&
          existing.tokens.every((token, index) => token === tokens[index])
      )
      if (!exists) {
        const value = tokens.map(formatBashGrantToken).join(' ')
        bucket.push({ value, tokens })
        this.#orderedRules.push({ scope: rule.scope, value })
      }
      return true
    }

    if (rule.scope === 'file_dir') {
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      let resolved: WorkspacePath
      try {
        resolved = await resolveWorkspacePath(cwd, trimmedValue, { allowMissing: true })
      } catch {
        return false
      }
      if (resolved.isProtected || resolved.isSensitiveCredential) return false
      const bucket = bucketFor(this.#fileDirByCwd, canonicalCwd)
      if (!bucket.some((existing) => existing.canonicalDir === resolved.canonical)) {
        bucket.push({ value: trimmedValue, canonicalDir: resolved.canonical })
        this.#orderedRules.push({ scope: rule.scope, value: trimmedValue })
      }
      return true
    }

    const parsedMcp = parseMcpToolKey(trimmedValue)
    if (!parsedMcp) return false
    const { serverId, toolName } = parsedMcp
    const canonicalValue = `${serverId}:${toolName}`
    const normalizedDigest = options?.schemaDigest?.trim() || undefined
    const digests = bucketFor(this.#mcpByKey, canonicalValue)
    if (!digests.includes(normalizedDigest)) {
      digests.push(normalizedDigest)
      this.#orderedRules.push({ scope: rule.scope, value: canonicalValue })
    }
    return true
  }

  async matches(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation,
    target?: WorkspacePath
  ): Promise<PermissionSessionRule | undefined> {
    if (!this.hasRulesForOperation(operation.kind)) return undefined

    const candidate = resolveGrantCandidate(call, operation, target)
    if (!candidate) return undefined
    const scope = candidate.kind
    if (scope === 'mcp_tool') {
      return this.#mcpByKey.get(candidate.key)?.includes(candidate.schemaDigest)
        ? { scope, value: candidate.key }
        : undefined
    }
    const canonicalCwd = await resolveCanonicalDirectory(cwd)
    if (scope === 'bash_prefix') {
      const { tokens } = candidate
      const matched = this.#bashByCwdAndHead
        .get(canonicalCwd)
        ?.get(tokens[0])
        ?.find(
          (rule) =>
            rule.tokens.length <= tokens.length &&
            rule.tokens.every((token, index) => tokens[index] === token)
        )
      return matched && { scope, value: matched.value }
    }
    const matched = this.#fileDirByCwd
      .get(canonicalCwd)
      ?.find((rule) => isContainedWithinPath(rule.canonicalDir, candidate.target.canonical))
    return matched && { scope, value: matched.value }
  }

  list(): readonly PermissionSessionRule[] {
    return this.#orderedRules.map(({ scope, value }) => ({ scope, value }))
  }

  clear(): void {
    this.#orderedRules.length = 0
    this.#bashByCwdAndHead.clear()
    this.#fileDirByCwd.clear()
    this.#mcpByKey.clear()
  }
}

class AttenuatedSessionApprovalRules extends SessionApprovalRules {
  readonly #parentRules: SessionApprovalRules
  readonly #constraints: ReturnType<typeof createGrantConstraints>

  constructor(parentRules: SessionApprovalRules, options: ReadOnlyGrantViewOptions = {}) {
    super()
    this.#parentRules = parentRules
    this.#constraints = createGrantConstraints(options)
  }

  override hasRulesForOperation(kind: ToolOperation['kind']): boolean {
    return super.hasRulesForOperation(kind) || this.#parentRules.hasRulesForOperation(kind)
  }

  override async matches(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation,
    target?: WorkspacePath
  ): Promise<PermissionSessionRule | undefined> {
    if (super.hasRulesForOperation(operation.kind)) {
      const localMatch = await super.matches(call, cwd, operation, target)
      if (localMatch) return localMatch
    }

    if (!this.#parentRules.hasRulesForOperation(operation.kind)) {
      return undefined
    }
    if (!(await this.#constraints.allowsOperation(call, cwd, operation))) return undefined
    return this.#parentRules.matches(call, cwd, operation, target)
  }
}

/**
 * Creates a child-isolated `SessionApprovalRules` view that inherits matching parent
 * session rules read-only (gated by `allowedTools`, `cwdConstraint`, and `mcpGate`),
 * while keeping any newly granted child rules strictly local to the child worker.
 */
function createAttenuatedSessionRules(
  parentRules: SessionApprovalRules,
  options: ReadOnlyGrantViewOptions = {}
): SessionApprovalRules {
  return new AttenuatedSessionApprovalRules(parentRules, options)
}

export { createAttenuatedSessionRules, SessionApprovalRules }
