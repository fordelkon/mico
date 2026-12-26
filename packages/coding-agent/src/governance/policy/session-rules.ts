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
  classifyBashCommandIntent,
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment,
  parseShellProgram
} from '../shell'

const NonEmptyStringSchema = z.string().min(1)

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

function normalizeRootProgram(token: string): string {
  return basename(token)
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

function formatBashGrantToken(token: string): string {
  if (!/[\s"'\\|&;()<>$`]/.test(token)) return token
  if (!token.includes("'")) return `'${token}'`
  return `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * Extracts argv tokens for a single simple, non-destructive shell command using the
 * unified shell AST parser (`parseShellProgram`):
 * - Permits harmless stdout/stderr redirections (`2>&1`, `>/dev/null`) via `isHarmlessRedirection`.
 * - Permits literal benign env overrides (`CI=1`, `NODE_ENV=test`) via `isSafeEnvAssignment`.
 * - Rejects compound operators, pipelines, subshells, expansions, substitutions, unsafe
 *   redirections/env assignments, unclosed quotes, and all destructive commands
 *   (`isDestructiveBashProgram` carve-out).
 */
function extractSimpleBashTokens(command: string): readonly string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null

  const program = parseShellProgram(trimmed)
  if (
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator ||
    program.listOperators.length > 0 ||
    program.pipelines.length !== 1
  ) {
    return null
  }

  const pipeline = program.pipelines[0]
  if (!pipeline || pipeline.negated || pipeline.background || pipeline.commands.length !== 1) {
    return null
  }

  const cmd = pipeline.commands[0]
  if (!cmd || cmd.words.length === 0 || cmd.substitutions.length > 0) {
    return null
  }

  if (cmd.assignments.some((assignment) => !isSafeEnvAssignment(assignment))) {
    return null
  }
  if (cmd.redirections.some((redir) => !isHarmlessRedirection(redir))) {
    return null
  }
  if (cmd.words.some((word) => word.hasExpansion || word.substitutions.length > 0)) {
    return null
  }
  if (isDestructiveBashProgram(program)) {
    return null
  }

  return cmd.words.map((word) => word.value)
}

function normalizeBashPrefixGrantValue(command: string): string | null {
  const tokens = extractSimpleBashTokens(command)
  if (!tokens || tokens.length === 0) return null
  return tokens.map(formatBashGrantToken).join(' ')
}

async function resolveCanonicalDirectory(cwd: string): Promise<string> {
  const lexical = resolve(cwd)
  try {
    return await realpath(lexical)
  } catch {
    return lexical
  }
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
 * Narrow, session-scoped approval rules.
 * - `bash_prefix`: strictly bound to canonical `cwd`; never matches compound commands,
 *   destructive commands, or `dangerous` intent.
 * - `file_dir`: strictly bound to canonical `cwd`; never auto-approves protected or sensitive paths.
 * - `mcp_tool`: matches exact `${serverId}:${toolName}` and `schemaDigest` when provided; never crosses servers.
 */
class SessionApprovalRules {
  readonly #rules: StoredSessionRule[] = []

  async addRule(
    cwd: string,
    rule: PermissionSessionRule,
    options?: AddSessionRuleOptions
  ): Promise<boolean> {
    const trimmedValue = rule.value.trim()
    if (!trimmedValue) return false

    if (rule.scope === 'bash_prefix') {
      const tokens = extractSimpleBashTokens(trimmedValue)
      if (!tokens || tokens.length === 0) return false
      if (FORBIDDEN_BASH_PREFIX_ROOTS.has(normalizeRootProgram(tokens[0]))) return false
      if (classifyBashCommandIntent(trimmedValue).intent === 'dangerous') return false
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const normalizedValue = tokens.map(formatBashGrantToken).join(' ')
      const exists = this.#rules.some(
        (existing) =>
          existing.scope === 'bash_prefix' &&
          existing.canonicalCwd === canonicalCwd &&
          existing.tokens.length === tokens.length &&
          existing.tokens.every((token, index) => token === tokens[index])
      )
      if (!exists) {
        this.#rules.push({
          scope: 'bash_prefix',
          value: normalizedValue,
          tokens,
          canonicalCwd
        })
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
      const exists = this.#rules.some(
        (existing) =>
          existing.scope === 'file_dir' &&
          existing.canonicalCwd === canonicalCwd &&
          existing.canonicalDir === resolved.canonical
      )
      if (!exists) {
        this.#rules.push({
          scope: 'file_dir',
          value: trimmedValue,
          canonicalCwd,
          canonicalDir: resolved.canonical
        })
      }
      return true
    }

    const parsedMcp = parseMcpToolKey(trimmedValue)
    if (!parsedMcp) return false
    const { serverId, toolName } = parsedMcp
    const canonicalValue = `${serverId}:${toolName}`
    const normalizedDigest = options?.schemaDigest?.trim() || undefined
    const exists = this.#rules.some(
      (existing) =>
        existing.scope === 'mcp_tool' &&
        existing.serverId === serverId &&
        existing.toolName === toolName &&
        existing.schemaDigest === normalizedDigest
    )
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
      this.#rules.push(storedRule)
    }
    return true
  }

  async matches(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation,
    target?: WorkspacePath
  ): Promise<PermissionSessionRule | undefined> {
    if (this.#rules.length === 0) return undefined

    if (operation.kind === 'command') {
      if (operation.intent === 'dangerous') return undefined
      const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
      if (!parsedCommand.success) return undefined
      if (classifyBashCommandIntent(parsedCommand.data).intent === 'dangerous') return undefined
      const commandTokens = extractSimpleBashTokens(parsedCommand.data)
      if (!commandTokens) return undefined
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      for (const rule of this.#rules) {
        if (rule.scope !== 'bash_prefix') continue
        if (rule.canonicalCwd !== canonicalCwd) continue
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
      for (const rule of this.#rules) {
        if (rule.scope !== 'file_dir') continue
        if (rule.canonicalCwd !== canonicalCwd) continue
        if (isWithinDirectory(rule.canonicalDir, target.canonical)) {
          return { scope: 'file_dir', value: rule.value }
        }
      }
      return undefined
    }

    if (operation.kind === 'mcp') {
      const mcpToolName = extractMcpToolName(call)
      const currentDigest =
        (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() || undefined
      for (const rule of this.#rules) {
        if (rule.scope !== 'mcp_tool') continue
        if (rule.serverId !== operation.server.serverId || rule.toolName !== mcpToolName) continue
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
    return this.#rules.map(({ scope, value }) => ({ scope, value }))
  }

  clear(): void {
    this.#rules.length = 0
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

async function isCwdWithinConstraint(cwd: string, constraint: string): Promise<boolean> {
  const canonicalConstraint = await resolveCanonicalDirectory(constraint)
  const canonicalCandidate = await resolveCanonicalDirectory(cwd)
  return isWithinDirectory(canonicalConstraint, canonicalCandidate)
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
      if (cwdConstraint !== undefined) {
        if (input.canonicalCwd) {
          if (!(await isCwdWithinConstraint(input.canonicalCwd, cwdConstraint))) {
            return null
          }
        } else {
          effectiveCwd = await resolveCanonicalDirectory(cwdConstraint)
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
      const grants = await parentStore.listGrants(listOptions)
      const canonicalConstraint =
        cwdConstraint !== undefined ? await resolveCanonicalDirectory(cwdConstraint) : undefined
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

  constructor(parentRules: SessionApprovalRules, options: ReadOnlyGrantViewOptions = {}) {
    super()
    this.#parentRules = parentRules
    this.#allowedTools = toAllowedToolSet(options.allowedTools)
    this.#cwdConstraint = options.cwdConstraint
    this.#mcpGate = options.mcpGate
  }

  override async matches(
    call: ToolCall,
    cwd: string,
    operation: ToolOperation,
    target?: WorkspacePath
  ): Promise<PermissionSessionRule | undefined> {
    const localMatch = await super.matches(call, cwd, operation, target)
    if (localMatch) return localMatch

    if (!isOperationAllowedByTools(call, operation, this.#allowedTools)) {
      return undefined
    }
    if (this.#cwdConstraint !== undefined) {
      if (!(await isCwdWithinConstraint(cwd, this.#cwdConstraint))) {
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
  if (classifyBashCommandIntent(command).intent === 'dangerous') return undefined
  const tokens = extractSimpleBashTokens(command)
  if (!tokens || tokens.length === 0) return undefined
  const root = normalizeRootProgram(tokens[0])
  if (FORBIDDEN_BASH_PREFIX_ROOTS.has(root)) return undefined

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
      label: `Allow ${operation.server.serverName}:${mcpToolName} in this session`
    }
  }

  return undefined
}

function suggestApprovalGrant(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target?: WorkspacePath,
  hookAskReason?: string
): SuggestedApprovalGrant | undefined {
  const suggested = suggestSessionRule(call, cwd, operation, target, hookAskReason)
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
  createAttenuatedSessionRules,
  createReadOnlyGrantView,
  extractSimpleBashTokens,
  isReadOnlyGrantView,
  normalizeBashPrefixGrantValue,
  resolveCanonicalDirectory,
  SessionApprovalRules,
  suggestApprovalGrant,
  suggestSessionRule,
  type AddSessionRuleOptions,
  type ReadOnlyGrantViewOptions
}
