import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

import type { ToolCall } from '@mico/agent-core'
import type {
  ApprovalGrantMatcherKind,
  CommandIntent,
  PermissionSessionRule,
  SuggestedApprovalGrant,
  SuggestedSessionRule
} from '@mico/protocol'
import * as z from 'zod'

import type { ApprovalGrantStorePort } from '../../ports/governance-store'
import type { ToolOperation } from '../../ports/tool-contract'
import {
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  resolveWorkspacePath,
  type WorkspacePath
} from '../../workspace/fs/path-policy'
import {
  analyzeShellCommand,
  formatBashGrantToken,
  normalizeRootProgram,
  type AnalyzedShellCommand
} from '../shell'

const NonEmptyStringSchema = z.string().min(1)
const MAX_CANONICAL_DIR_CACHE_ENTRIES = 256
const CANONICAL_DIR_CACHE_TTL_MS = 2_000

const FORBIDDEN_BASH_PREFIX_ROOTS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'eval',
  'exec',
  'source',
  '.',
  'sudo',
  'su',
  'doas',
  'rm',
  'dd',
  'mkfs',
  'chmod',
  'chown',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'powershell',
  'pwsh',
  'cmd'
])

const SUBCOMMAND_CLI_ROOTS = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'make',
  'python',
  'python3',
  'node',
  'deno',
  'uv',
  'pip',
  'pip3',
  'gh'
])

const FORBIDDEN_GIT_PREFIX_SUBCOMMANDS = new Set([
  'config',
  'remote',
  'worktree',
  'submodule',
  'init'
])

type CanonicalDirCacheEntry = {
  readonly value: string
  readonly expiresAt: number
}

const canonicalDirCache = new Map<string, CanonicalDirCacheEntry>()
const canonicalDirInFlight = new Map<string, Promise<string>>()

function isForbiddenGitBashPrefix(
  command: string,
  tokens?: readonly string[],
  preAnalyzed?: AnalyzedShellCommand
): boolean {
  const analyzed = preAnalyzed ?? analyzeShellCommand(command)
  const effectiveTokens = tokens ?? analyzed.simpleTokens
  if (
    effectiveTokens &&
    effectiveTokens.length >= 2 &&
    normalizeRootProgram(effectiveTokens[0]) === 'git'
  ) {
    if (FORBIDDEN_GIT_PREFIX_SUBCOMMANDS.has(effectiveTokens[1].toLowerCase())) return true
  }
  const { gitAccess } = analyzed
  if (gitAccess.writeScope === 'config' || gitAccess.isRemote) return true
  return gitAccess.subcommands.some((sub) => FORBIDDEN_GIT_PREFIX_SUBCOMMANDS.has(sub))
}

function extractStrictSimpleBashTokens(trimmed: string): readonly string[] | null {
  return analyzeShellCommand(trimmed).strictSimpleTokens
}

/**
 * Extracts argv tokens for a single simple, non-destructive shell command using the
 * unified single-pass shell analyzer (`analyzeShellCommand`):
 * - Permits harmless stdout/stderr redirections (`2>&1`, `>/dev/null`) via `isHarmlessRedirection`.
 * - Permits literal benign env overrides (`CI=1`, `NODE_ENV=test`) via `isSafeEnvAssignment`.
 * - Permits validated literal single-quoted `$(cat <<'TAG'\n...\nTAG\n)` message words ONLY inside
 *   pure non-remote metadata-writing `git` commands (e.g. multi-line `git commit -m "$(cat <<'EOF'...)"`).
 * - Rejects compound operators, pipelines, subshells, general expansions, substitutions, unsafe
 *   redirections/env assignments, unclosed quotes, and all destructive commands.
 */
function extractSimpleBashTokens(command: string): readonly string[] | null {
  return analyzeShellCommand(command).simpleTokens
}

function normalizeBashPrefixGrantValue(command: string): string | null {
  return analyzeShellCommand(command).normalizedGrantPrefix
}

function storeCanonicalDirectory(lexical: string, canonical: string): void {
  if (canonicalDirCache.size >= MAX_CANONICAL_DIR_CACHE_ENTRIES) {
    const oldest = canonicalDirCache.keys().next().value
    if (oldest !== undefined) {
      canonicalDirCache.delete(oldest)
    }
  }
  canonicalDirCache.set(lexical, {
    value: canonical,
    expiresAt: performance.now() + CANONICAL_DIR_CACHE_TTL_MS
  })
}

async function resolveCanonicalDirectory(cwd: string): Promise<string> {
  const lexical = resolve(cwd)
  const now = performance.now()
  const cached = canonicalDirCache.get(lexical)
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      canonicalDirCache.delete(lexical)
      canonicalDirCache.set(lexical, cached)
      return cached.value
    }
    canonicalDirCache.delete(lexical)
  }

  const existing = canonicalDirInFlight.get(lexical)
  if (existing !== undefined) return existing

  const pending = (async (): Promise<string> => {
    try {
      const resolved = await realpath(lexical)
      storeCanonicalDirectory(lexical, resolved)
      return resolved
    } catch {
      return lexical
    } finally {
      canonicalDirInFlight.delete(lexical)
    }
  })()
  canonicalDirInFlight.set(lexical, pending)
  return pending
}

function resetCanonicalDirectoryCache(): void {
  canonicalDirCache.clear()
  canonicalDirInFlight.clear()
}

function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

function extractMcpToolName(call: ToolCall): string {
  const parsed = NonEmptyStringSchema.safeParse(call.input.tool)
  return parsed.success ? parsed.data : call.toolName
}

function parseMcpToolKey(value: string): { serverId: string; toolName: string } | null {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator >= value.length - 1) return null
  const serverId = value.slice(0, separator).trim()
  const toolName = value.slice(separator + 1).trim()
  if (!serverId || !toolName) return null
  return { serverId, toolName }
}

type StoredBashPrefixRule = {
  readonly scope: 'bash_prefix'
  readonly value: string
  readonly tokens: readonly string[]
  readonly canonicalCwd: string
}

type StoredFileDirRule = {
  readonly scope: 'file_dir'
  readonly value: string
  readonly canonicalCwd: string
  readonly canonicalDir: string
}

type StoredMcpToolRule = {
  readonly scope: 'mcp_tool'
  readonly value: string
  readonly serverId: string
  readonly toolName: string
  readonly schemaDigest?: string
}

type StoredSessionRule = StoredBashPrefixRule | StoredFileDirRule | StoredMcpToolRule

type AddSessionRuleOptions = {
  readonly schemaDigest?: string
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
  readonly #orderedRules: StoredSessionRule[] = []
  readonly #bashByCwdAndHead = new Map<string, Map<string, StoredBashPrefixRule[]>>()
  readonly #fileDirByCwd = new Map<string, StoredFileDirRule[]>()
  readonly #mcpByKey = new Map<string, StoredMcpToolRule[]>()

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
      const tokens = extractStrictSimpleBashTokens(trimmedValue)
      if (!tokens || tokens.length === 0) return false
      if (FORBIDDEN_BASH_PREFIX_ROOTS.has(normalizeRootProgram(tokens[0]))) return false
      if (analyzed.intentResult.intent === 'dangerous') return false
      if (isForbiddenGitBashPrefix(trimmedValue, tokens, analyzed)) return false
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const normalizedValue = tokens.map(formatBashGrantToken).join(' ')
      let byHead = this.#bashByCwdAndHead.get(canonicalCwd)
      if (!byHead) {
        byHead = new Map<string, StoredBashPrefixRule[]>()
        this.#bashByCwdAndHead.set(canonicalCwd, byHead)
      }
      const head = tokens[0]
      let bucket = byHead.get(head)
      if (!bucket) {
        bucket = []
        byHead.set(head, bucket)
      }
      const exists = bucket.some(
        (existing) =>
          existing.tokens.length === tokens.length &&
          existing.tokens.every((token, index) => token === tokens[index])
      )
      if (!exists) {
        const storedRule: StoredBashPrefixRule = {
          scope: 'bash_prefix',
          value: normalizedValue,
          tokens,
          canonicalCwd
        }
        bucket.push(storedRule)
        this.#orderedRules.push(storedRule)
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
      let bucket = this.#fileDirByCwd.get(canonicalCwd)
      if (!bucket) {
        bucket = []
        this.#fileDirByCwd.set(canonicalCwd, bucket)
      }
      const exists = bucket.some((existing) => existing.canonicalDir === resolved.canonical)
      if (!exists) {
        const storedRule: StoredFileDirRule = {
          scope: 'file_dir',
          value: trimmedValue,
          canonicalCwd,
          canonicalDir: resolved.canonical
        }
        bucket.push(storedRule)
        this.#orderedRules.push(storedRule)
      }
      return true
    }

    const parsedMcp = parseMcpToolKey(trimmedValue)
    if (!parsedMcp) return false
    const { serverId, toolName } = parsedMcp
    const canonicalValue = `${serverId}:${toolName}`
    const normalizedDigest = options?.schemaDigest?.trim() || undefined
    let bucket = this.#mcpByKey.get(canonicalValue)
    if (!bucket) {
      bucket = []
      this.#mcpByKey.set(canonicalValue, bucket)
    }
    const exists = bucket.some((existing) => existing.schemaDigest === normalizedDigest)
    if (!exists) {
      const storedRule: StoredMcpToolRule =
        normalizedDigest !== undefined
          ? {
              scope: 'mcp_tool',
              value: canonicalValue,
              serverId,
              toolName,
              schemaDigest: normalizedDigest
            }
          : {
              scope: 'mcp_tool',
              value: canonicalValue,
              serverId,
              toolName
            }
      bucket.push(storedRule)
      this.#orderedRules.push(storedRule)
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

    if (operation.kind === 'command') {
      if (
        operation.intent === 'dangerous' ||
        operation.gitWriteScope === 'config' ||
        operation.gitRemote === true
      ) {
        return undefined
      }
      const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
      if (!parsedCommand.success) return undefined
      const analyzed = analyzeShellCommand(parsedCommand.data)
      if (analyzed.intentResult.intent === 'dangerous') return undefined
      if (analyzed.gitAccess.writeScope === 'config' || analyzed.gitAccess.isRemote) {
        return undefined
      }
      const commandTokens = analyzed.simpleTokens
      if (!commandTokens || commandTokens.length === 0) return undefined
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const bucket = this.#bashByCwdAndHead.get(canonicalCwd)?.get(commandTokens[0])
      if (!bucket) return undefined
      for (const rule of bucket) {
        if (commandTokens.length < rule.tokens.length) continue
        if (rule.tokens.every((token, index) => commandTokens[index] === token)) {
          return { scope: 'bash_prefix', value: rule.value }
        }
      }
      return undefined
    }

    if (operation.kind === 'file-write') {
      if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
        return undefined
      }
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const bucket = this.#fileDirByCwd.get(canonicalCwd)
      if (!bucket) return undefined
      for (const rule of bucket) {
        if (isWithinDirectory(rule.canonicalDir, target.canonical)) {
          return { scope: 'file_dir', value: rule.value }
        }
      }
      return undefined
    }

    if (operation.kind === 'mcp') {
      const mcpToolName = extractMcpToolName(call)
      const key = `${operation.server.serverId}:${mcpToolName}`
      const bucket = this.#mcpByKey.get(key)
      if (!bucket) return undefined
      const currentDigest =
        (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() || undefined
      for (const rule of bucket) {
        if (rule.schemaDigest !== undefined || currentDigest !== undefined) {
          if (rule.schemaDigest !== currentDigest) continue
        }
        return { scope: 'mcp_tool', value: rule.value }
      }
      return undefined
    }

    return undefined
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

function isOperationAllowedByTools(
  call: ToolCall,
  operation: ToolOperation,
  allowedTools: ReadonlySet<string> | undefined
): boolean {
  if (allowedTools === undefined) return true
  if (allowedTools.has(call.toolName)) return true
  if (operation.kind === 'command') return allowedTools.has('Bash')
  if (operation.kind === 'file-write') return allowedTools.has('Write') || allowedTools.has('Edit')
  if (operation.kind === 'mcp') return allowedTools.has('CallMcpTool')
  return false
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
  const allowedTools = toAllowedToolSet(options.allowedTools)
  const { cwdConstraint, mcpGate } = options
  let cachedConstraintPromise: Promise<string> | undefined
  const getCanonicalConstraint = (): Promise<string> | undefined => {
    if (cwdConstraint === undefined) return undefined
    cachedConstraintPromise ??= resolveCanonicalDirectory(cwdConstraint)
    return cachedConstraintPromise
  }

  const view: ApprovalGrantStorePort = {
    async findMatchingGrant(input) {
      if (!isMatcherKindAllowedByTools(input.matcherKind, allowedTools)) {
        return null
      }
      if (input.matcherKind === 'mcp_tool' && mcpGate) {
        const parsed = parseMcpToolKey(input.matcherValue)
        if (!parsed || !mcpGate(parsed.serverId, parsed.toolName)) {
          return null
        }
      }
      let effectiveCwd = input.canonicalCwd
      const constraintPromise = getCanonicalConstraint()
      if (constraintPromise !== undefined) {
        const canonicalConstraint = await constraintPromise
        if (input.canonicalCwd) {
          const canonicalCandidate = await resolveCanonicalDirectory(input.canonicalCwd)
          if (!isWithinDirectory(canonicalConstraint, canonicalCandidate)) {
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
        getCanonicalConstraint()
      ])
      return grants.filter((grant) => {
        if (!isMatcherKindAllowedByTools(grant.matcherKind, allowedTools)) return false
        if (grant.matcherKind === 'mcp_tool' && mcpGate) {
          const parsed = parseMcpToolKey(grant.matcherValue)
          if (!parsed || !mcpGate(parsed.serverId, parsed.toolName)) return false
        }
        if (
          canonicalConstraint !== undefined &&
          grant.canonicalCwd !== undefined &&
          grant.canonicalCwd !== null &&
          !isWithinDirectory(grant.canonicalCwd, canonicalConstraint) &&
          !isWithinDirectory(canonicalConstraint, grant.canonicalCwd)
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

class AttenuatedSessionApprovalRules extends SessionApprovalRules {
  readonly #parentRules: SessionApprovalRules
  readonly #allowedTools: ReadonlySet<string> | undefined
  readonly #cwdConstraint: string | undefined
  readonly #mcpGate: ((serverId: string, toolName: string) => boolean) | undefined
  #canonicalConstraintPromise: Promise<string> | undefined

  constructor(parentRules: SessionApprovalRules, options: ReadOnlyGrantViewOptions = {}) {
    super()
    this.#parentRules = parentRules
    this.#allowedTools = toAllowedToolSet(options.allowedTools)
    this.#cwdConstraint = options.cwdConstraint
    this.#mcpGate = options.mcpGate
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
    if (!isOperationAllowedByTools(call, operation, this.#allowedTools)) {
      return undefined
    }
    if (this.#cwdConstraint !== undefined) {
      this.#canonicalConstraintPromise ??= resolveCanonicalDirectory(this.#cwdConstraint)
      const [canonicalConstraint, canonicalCandidate] = await Promise.all([
        this.#canonicalConstraintPromise,
        resolveCanonicalDirectory(cwd)
      ])
      if (!isWithinDirectory(canonicalConstraint, canonicalCandidate)) {
        return undefined
      }
    }
    if (operation.kind === 'mcp' && this.#mcpGate) {
      const mcpToolName = extractMcpToolName(call)
      if (!this.#mcpGate(operation.server.serverId, mcpToolName)) {
        return undefined
      }
    }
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

function suggestBashPrefixRule(
  command: string,
  intent: CommandIntent | undefined
): SuggestedSessionRule | undefined {
  if (intent === 'dangerous') return undefined
  const analyzed = analyzeShellCommand(command)
  if (analyzed.intentResult.intent === 'dangerous') return undefined
  const tokens = analyzed.simpleTokens
  if (!tokens || tokens.length === 0) return undefined
  const root = normalizeRootProgram(tokens[0])
  if (FORBIDDEN_BASH_PREFIX_ROOTS.has(root)) return undefined
  if (isForbiddenGitBashPrefix(command, tokens, analyzed)) return undefined

  let prefixTokens: readonly string[]
  if (SUBCOMMAND_CLI_ROOTS.has(root)) {
    if (tokens.length < 2 || tokens[1].startsWith('-')) return undefined
    if (tokens[1] === 'run' && tokens.length >= 3 && !tokens[2].startsWith('-')) {
      prefixTokens = tokens.slice(0, 3)
    } else {
      prefixTokens = tokens.slice(0, 2)
    }
  } else {
    prefixTokens = [tokens[0]]
  }

  const value = prefixTokens.map(formatBashGrantToken).join(' ')
  if (value.length > 512) return undefined
  return {
    scope: 'bash_prefix',
    value,
    label: `Allow "${value}" commands in this workspace`
  }
}

function suggestSessionRule(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target?: WorkspacePath,
  hookAskReason?: string
): SuggestedSessionRule | undefined {
  if (hookAskReason !== undefined) return undefined

  if (operation.kind === 'command') {
    if (operation.gitWriteScope === 'config' || operation.gitRemote === true) return undefined
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    if (!parsedCommand.success) return undefined
    return suggestBashPrefixRule(parsedCommand.data, operation.intent)
  }

  if (operation.kind === 'file-write') {
    if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
      return undefined
    }
    const relFile = relative(resolve(cwd), target.path)
    if (!relFile || relFile.startsWith('..') || isAbsolute(relFile)) return undefined
    const relDir = dirname(relFile).replaceAll('\\', '/')
    const normalizedDir = relDir === '' || relDir === '.' ? '.' : relDir
    if (
      normalizedDir !== '.' &&
      (isProtectedWorkspaceFileName(basename(normalizedDir)) ||
        isSensitiveCredentialPath(normalizedDir))
    ) {
      return undefined
    }
    return {
      scope: 'file_dir',
      value: normalizedDir,
      label:
        normalizedDir === '.'
          ? 'Allow file edits in this workspace'
          : `Allow file edits in ${normalizedDir}/`
    }
  }

  if (operation.kind === 'mcp') {
    const mcpToolName = extractMcpToolName(call)
    const value = `${operation.server.serverId}:${mcpToolName}`
    if (value.length > 512) return undefined
    return {
      scope: 'mcp_tool',
      value,
      label: `Allow calls to ${operation.server.serverName}:${mcpToolName}`
    }
  }

  return undefined
}

function suggestApprovalGrant(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target?: WorkspacePath,
  hookAskReason?: string,
  precomputedRule?: SuggestedSessionRule | null
): SuggestedApprovalGrant | undefined {
  if (hookAskReason !== undefined) return undefined
  const suggested =
    precomputedRule !== undefined
      ? precomputedRule
      : suggestSessionRule(call, cwd, operation, target, hookAskReason)
  if (!suggested) return undefined
  const grant: SuggestedApprovalGrant = {
    scope: 'session',
    matcherKind: suggested.scope,
    matcherValue: suggested.value,
    label: suggested.label
  }
  if (operation.kind === 'mcp') {
    const digest = (operation.schemaDigest ?? operation.server.schemaDigest)?.trim()
    if (digest) grant.schemaDigest = digest
  }
  return grant
}

export {
  type AddSessionRuleOptions,
  createAttenuatedSessionRules,
  createReadOnlyGrantView,
  extractSimpleBashTokens,
  isForbiddenGitBashPrefix,
  isReadOnlyGrantView,
  normalizeBashPrefixGrantValue,
  type ReadOnlyGrantViewOptions,
  resetCanonicalDirectoryCache,
  resolveCanonicalDirectory,
  SessionApprovalRules,
  suggestApprovalGrant,
  suggestSessionRule
}
