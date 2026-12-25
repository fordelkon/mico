import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

import type { JsonObject, JsonValue } from '@mico/ai-providers'
import { toolRequestKey, type ToolCall, type ToolErrorKind } from '@mico/agent-core'
import * as z from 'zod'

import type {
  CommandIntent,
  PermissionMode,
  PermissionSessionRule,
  SuggestedSessionRule,
  ToolPermissionData
} from '../contracts/permissions'
import { classifyBashCommandIntent } from './bash-intent'
import type { ToolInput, ToolOperation } from './contract'
import type { ActiveBashSandbox } from './operations/types'
import { buildApprovalReason, canAutoApprove, canDelegateToClassifier } from './permission-policy'
import {
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  resolveWorkspacePath,
  type WorkspacePath
} from './path-policy'

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

type ToolApprovalRequest = Readonly<ToolCall> &
  Pick<ToolPermissionData, 'mcp' | 'intent' | 'suggestedSessionRule' | 'allowEditInput'> & {
    cwd: string
    reason: string
  }

type ToolApprovalDecision =
  | {
      approved: true
      sessionRule?: PermissionSessionRule
      modifiedInput?: ToolInput
    }
  | {
      approved: false
      feedback?: string
    }

type ToolApprovalOutcome = boolean | ToolApprovalDecision

type AuthorizationDecisionKind =
  | 'auto_approved'
  | 'user_approved'
  | 'user_modified'
  | 'session_rule_approved'
  | 'user_denied'
  | 'policy_blocked'
  | 'approval_expired'
  | 'approval_cancelled'

type AuthorizationAuditRecord = {
  toolCallId: string
  toolName: string
  argsSha256: string
  decision: AuthorizationDecisionKind
  reason: string
  intent?: CommandIntent
  sandboxMode?: ActiveBashSandbox
  ruleScope?: PermissionSessionRule
  modifiedArgsSha256?: string
  feedback?: string
}

type ToolAuthorizationResult = {
  decision: AuthorizationDecisionKind
  modifiedInput?: ToolInput
  sessionRule?: PermissionSessionRule
}

type MutablePermissionClassificationRequest = ToolCall & {
  cwd: string
  operation: ToolOperation
  reason: string
  signal: AbortSignal
  targetPath?: string
  isProtected?: boolean
  isSensitiveCredential?: boolean
  intent?: CommandIntent
  activeSandbox?: ActiveBashSandbox
  mcp?: ToolPermissionData['mcp']
}

type PermissionClassificationRequest = Readonly<MutablePermissionClassificationRequest>

type PermissionClassificationVerdict =
  | { readonly decision: 'allow'; readonly rationale?: string }
  | { readonly decision: 'deny'; readonly reason: string; readonly rationale?: string }
  | { readonly decision: 'escalate'; readonly reason?: string; readonly rationale?: string }

type ClassifyPermissionFn = (
  request: PermissionClassificationRequest
) => Promise<PermissionClassificationVerdict | null>

type ToolPermissionOptions = {
  permissionMode?: PermissionMode
  requestApproval?: (
    request: ToolApprovalRequest,
    signal: AbortSignal
  ) => Promise<ToolApprovalOutcome>
  /**
   * Optional permission classifier evaluated strictly after `canAutoApprove()` and
   * `SessionApprovalRules.matches()`, and strictly before `requestApproval()`, subject
   * to the Hardline Floor invariants. Errors, timeouts, and malformed verdicts escalate
   * fail-closed to `requestApproval()`.
   */
  classifyPermission?: ClassifyPermissionFn
  /** Optional deadline in ms for `classifyPermission` (defaults to 15_000 ms). */
  classifyPermissionTimeoutMs?: number
  /**
   * When true, strictly validated `read_only` and `workspace_verify` Bash commands run
   * without prompting. Dangerous commands always require explicit approval (or block).
   */
  autoAllowSafeCommands?: boolean
  /**
   * When true, commands classified as `dangerous` are hard-blocked before requesting
   * approval, even when an auto-approving host callback is configured.
   */
  blockDangerousCommands?: boolean
  /**
   * When true, `file-read` calls targeting sensitive credential files (`.env`, `.env.*`,
   * `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`) require explicit approval.
   */
  protectSensitiveReads?: boolean
  /**
   * Active OS sandbox enforcing Bash execution (`'seatbelt'`, `'bwrap'`, or `'none'`).
   * Used to produce accurate command approval reasons.
   */
  activeSandbox?: ActiveBashSandbox
  /**
   * Files or directories denied for reading (`Read`, `Grep`, `Glob`). Matching paths are
   * hard-blocked before requesting approval.
   */
  deniedReadPaths?: readonly string[]
  /** Optional session-scoped approval rules (`bash_prefix`, `file_dir`, `mcp_tool`). */
  sessionRules?: SessionApprovalRules
  /** Optional audit callback invoked for every authorization decision. */
  onAuthorizationDecision?: (record: AuthorizationAuditRecord) => void
}

const NonEmptyStringSchema = z.string().min(1)
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DEFAULT_CLASSIFIER_TIMEOUT_MS = 15_000

const PermissionClassificationVerdictSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('allow'),
    rationale: z.string().optional()
  }),
  z.object({
    decision: z.literal('deny'),
    reason: z.string().trim().min(1),
    rationale: z.string().optional()
  }),
  z.object({
    decision: z.literal('escalate'),
    reason: z.string().optional(),
    rationale: z.string().optional()
  })
])

type TurnDenialCache = {
  readonly userDenied: Map<string, ToolApprovalOutcome>
  readonly classifierDenied: Map<string, string>
}

const TURN_DENIAL_CACHE_BY_APPROVER = new WeakMap<
  NonNullable<ToolPermissionOptions['requestApproval']>,
  TurnDenialCache
>()

function resolveClassifierTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs
  return DEFAULT_CLASSIFIER_TIMEOUT_MS
}

async function runClassifierWithTimeout(
  signal: AbortSignal,
  timeoutMs: number,
  run: (classifierSignal: AbortSignal) => Promise<PermissionClassificationVerdict | null>
): Promise<PermissionClassificationVerdict | null> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const abort = (): void => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
      once: true
    })
    timer = setTimeout(
      () => controller.abort(new Error('Permission classifier timed out.')),
      timeoutMs
    )
  })
  const task = Promise.resolve().then(() => run(controller.signal))
  // Prevent late rejections after timeout from becoming unhandled promise rejections.
  void task.catch(() => {})
  try {
    return await Promise.race([task, interrupted])
  } finally {
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

function isCommandDangerousByInput(call: ToolCall, operation: ToolOperation): boolean {
  if (operation.kind !== 'command') return false
  if (operation.intent === 'dangerous') return true
  const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
  return (
    parsedCommand.success && classifyBashCommandIntent(parsedCommand.data).intent === 'dangerous'
  )
}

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

function canonicalizeJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`
  if (Object.prototype.toString.call(value) === '[object Object]') {
    // SAFETY: JsonValue permits plain objects only through JsonObject.
    const object = value as JsonObject
    return `{${Object.entries(object)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function computeToolInputSha256(input: ToolInput): string {
  return createHash('sha256').update(canonicalizeJson(input)).digest('hex')
}

function isApprovalGranted(outcome: ToolApprovalOutcome): boolean {
  if (outcome === true) return true
  if (outcome === false) return false
  return outcome.approved
}

function normalizeRootProgram(token: string): string {
  return basename(token)
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

/**
 * Extracts argv tokens for a single simple shell command with no compound operators,
 * pipelines, redirections, subshells, substitutions, expansions, or leading env overrides.
 * Returns `null` for any complex or ambiguous shell construct (fail-closed).
 */
function extractSimpleBashTokens(command: string): readonly string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens: string[] = []
  let index = 0

  while (index < trimmed.length) {
    while (index < trimmed.length && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index += 1
    }
    if (index >= trimmed.length) break

    let word = ''
    let hadQuoted = false
    while (index < trimmed.length) {
      const ch = trimmed[index]
      if (ch === ' ' || ch === '\t') break
      if (
        ch === '|' ||
        ch === '&' ||
        ch === ';' ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '`' ||
        ch === '$'
      ) {
        return null
      }
      if (ch === '\\') {
        if (index + 1 >= trimmed.length || trimmed[index + 1] === '\n') return null
        word += trimmed[index + 1]
        index += 2
        continue
      }
      if (ch === "'") {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== "'") {
          word += trimmed[index]
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      if (ch === '"') {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== '"') {
          const inner = trimmed[index]
          if (inner === '`' || inner === '$') return null
          if (inner === '\\') {
            if (index + 1 >= trimmed.length) return null
            const next = trimmed[index + 1]
            if (next === '\n') return null
            if (next === '"' || next === '\\') {
              word += next
              index += 2
              continue
            }
            word += inner + next
            index += 2
            continue
          }
          word += inner
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      word += ch
      index += 1
    }

    if (tokens.length === 0 && !hadQuoted && ENV_ASSIGNMENT_RE.test(word)) {
      return null
    }
    tokens.push(word)
  }

  return tokens.length > 0 ? tokens : null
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
}

type StoredSessionRule = StoredBashPrefixRule | StoredFileDirRule | StoredMcpToolRule

/**
 * Narrow, session-scoped approval rules.
 * - `bash_prefix`: strictly bound to canonical `cwd`; never matches compound commands or `dangerous` intent.
 * - `file_dir`: strictly bound to canonical `cwd`; never auto-approves protected or sensitive paths.
 * - `mcp_tool`: matches exact `${serverId}:${toolName}`; never crosses servers.
 */
class SessionApprovalRules {
  readonly #rules: StoredSessionRule[] = []

  async addRule(cwd: string, rule: PermissionSessionRule): Promise<boolean> {
    const trimmedValue = rule.value.trim()
    if (!trimmedValue) return false

    if (rule.scope === 'bash_prefix') {
      const tokens = extractSimpleBashTokens(trimmedValue)
      if (!tokens || tokens.length === 0) return false
      if (FORBIDDEN_BASH_PREFIX_ROOTS.has(normalizeRootProgram(tokens[0]))) return false
      if (classifyBashCommandIntent(trimmedValue).intent === 'dangerous') return false
      const canonicalCwd = await resolveCanonicalDirectory(cwd)
      const normalizedValue = tokens.join(' ')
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

    const separator = trimmedValue.indexOf(':')
    if (separator <= 0 || separator >= trimmedValue.length - 1) return false
    const serverId = trimmedValue.slice(0, separator).trim()
    const toolName = trimmedValue.slice(separator + 1).trim()
    if (!serverId || !toolName) return false
    const canonicalValue = `${serverId}:${toolName}`
    const exists = this.#rules.some(
      (existing) =>
        existing.scope === 'mcp_tool' &&
        existing.serverId === serverId &&
        existing.toolName === toolName
    )
    if (!exists) {
      this.#rules.push({
        scope: 'mcp_tool',
        value: canonicalValue,
        serverId,
        toolName
      })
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
      for (const rule of this.#rules) {
        if (rule.scope !== 'mcp_tool') continue
        if (rule.serverId === operation.server.serverId && rule.toolName === mcpToolName) {
          return { scope: 'mcp_tool', value: rule.value }
        }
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

  const value = prefixTokens.join(' ')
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

function emitAuthorizationDecision(
  options: ToolPermissionOptions,
  record: AuthorizationAuditRecord
): void {
  options.onAuthorizationDecision?.(record)
}

function buildAuditRecord(
  call: ToolCall,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  input: {
    decision: AuthorizationDecisionKind
    reason: string
    argsSha256?: string
    ruleScope?: PermissionSessionRule
    modifiedArgsSha256?: string
    feedback?: string
  }
): AuthorizationAuditRecord {
  const record: AuthorizationAuditRecord = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    argsSha256: input.argsSha256 ?? computeToolInputSha256(call.input),
    decision: input.decision,
    reason: input.reason
  }
  if (operation.kind === 'command' && operation.intent !== undefined) {
    record.intent = operation.intent
  }
  if (options.activeSandbox !== undefined) {
    record.sandboxMode = options.activeSandbox
  }
  if (input.ruleScope !== undefined) {
    record.ruleScope = input.ruleScope
  }
  if (input.modifiedArgsSha256 !== undefined) {
    record.modifiedArgsSha256 = input.modifiedArgsSha256
  }
  if (input.feedback !== undefined) {
    record.feedback = input.feedback
  }
  return record
}

/** One workspace tool set belongs to a single turn attempt, including its nested reads. */
function rememberDenials(
  request: ToolPermissionOptions['requestApproval']
): ToolPermissionOptions['requestApproval'] {
  if (!request) return undefined
  const cache: TurnDenialCache = {
    userDenied: new Map<string, ToolApprovalOutcome>(),
    classifierDenied: new Map<string, string>()
  }
  const wrapped: NonNullable<ToolPermissionOptions['requestApproval']> = async (call, signal) => {
    const key = toolRequestKey(call.toolName, call.input)
    const cached = cache.userDenied.get(key)
    if (cached !== undefined) return cached
    const outcome = await request(call, signal)
    if (!isApprovalGranted(outcome) && !signal.aborted) {
      cache.userDenied.set(key, outcome)
    }
    return outcome
  }
  TURN_DENIAL_CACHE_BY_APPROVER.set(wrapped, cache)
  return wrapped
}

/**
 * Re-validates a user-modified tool call after `tool.prepare()` parses the new input.
 * Fails closed when modified paths escape workspace, hit `deniedReadPaths`, or turn
 * into a blocked dangerous command.
 */
async function validateModifiedToolOperation(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  options: ToolPermissionOptions
): Promise<WorkspacePath | undefined> {
  const fileOperation =
    operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
  const allowMissing = operation.kind === 'file-write' && operation.allowMissing
  let target: WorkspacePath | undefined
  if (fileOperation) {
    try {
      target = await resolveWorkspacePath(cwd, fileOperation.path, {
        allowMissing,
        deniedReadPaths: operation.kind === 'file-read' ? options.deniedReadPaths : undefined
      })
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : `Blocked modified target path in ${call.toolName}.`
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, { decision: 'policy_blocked', reason })
      )
      throw new ToolPermissionDeniedError(reason)
    }
  }
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    const reason = `Blocked read of denied path in ${call.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, { decision: 'policy_blocked', reason })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (operation.kind === 'command') {
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    const reclassified = parsedCommand.success
      ? classifyBashCommandIntent(parsedCommand.data)
      : undefined
    const effectiveIntent = operation.intent ?? reclassified?.intent
    const effectiveNotice = operation.riskNotice ?? reclassified?.riskNotice
    if (effectiveIntent === 'dangerous' && options.blockDangerousCommands) {
      const notice = effectiveNotice ? ` Risk notice: ${effectiveNotice}` : ''
      const reason = `Blocked dangerous command in ${call.toolName}.${notice} The operation was not executed.`
      emitAuthorizationDecision(
        options,
        buildAuditRecord(
          call,
          { kind: 'command', intent: 'dangerous', riskNotice: effectiveNotice },
          options,
          { decision: 'policy_blocked', reason }
        )
      )
      throw new ToolPermissionDeniedError(reason)
    }
  }
  return target
}

async function authorizeTool(
  call: ToolCall,
  cwd: string,
  signal: AbortSignal,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  hookAskReason?: string,
  fallbackClassifierDenials?: Map<string, string>
): Promise<ToolAuthorizationResult> {
  signal.throwIfAborted()
  const argsSha256 = computeToolInputSha256(call.input)
  const fileOperation =
    operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
  const allowMissing = operation.kind === 'file-write' && operation.allowMissing
  let target: WorkspacePath | undefined
  if (fileOperation) {
    target = await resolveWorkspacePath(cwd, fileOperation.path, {
      allowMissing,
      deniedReadPaths: operation.kind === 'file-read' ? options.deniedReadPaths : undefined
    })
  }
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    const reason = `Blocked read of denied path in ${call.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (
    operation.kind === 'command' &&
    operation.intent === 'dangerous' &&
    options.blockDangerousCommands
  ) {
    const notice = operation.riskNotice ? ` Risk notice: ${operation.riskNotice}` : ''
    const reason = `Blocked dangerous command in ${call.toolName}.${notice} The operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (canAutoApprove(operation, target, options, hookAskReason)) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'auto_approved',
        reason: `Auto-approved ${call.toolName} by active permission policy.`,
        argsSha256
      })
    )
    return { decision: 'auto_approved' }
  }
  if (hookAskReason === undefined && options.sessionRules) {
    const matchedRule = await options.sessionRules.matches(call, cwd, operation, target)
    if (matchedRule) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'session_rule_approved',
          reason: `Approved ${call.toolName} via session rule (${matchedRule.scope}: ${matchedRule.value}).`,
          argsSha256,
          ruleScope: matchedRule
        })
      )
      return { decision: 'session_rule_approved', sessionRule: matchedRule }
    }
  }

  const baseReason = buildApprovalReason(operation, target, hookAskReason, options)
  let reason = baseReason

  const approverCache = options.requestApproval
    ? TURN_DENIAL_CACHE_BY_APPROVER.get(options.requestApproval)
    : undefined
  const classifierDenialCache = approverCache?.classifierDenied ?? fallbackClassifierDenials
  const requestKey = toolRequestKey(call.toolName, call.input)

  const cachedClassifierDenial = classifierDenialCache?.get(requestKey)
  if (cachedClassifierDenial !== undefined) {
    const auditReason = `classifier: ${cachedClassifierDenial}`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason: auditReason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(
      `Permission denied by permission classifier for ${call.toolName}: ${cachedClassifierDenial} The operation was not executed. Do not repeat this operation during this turn.`
    )
  }

  const alreadyUserDeniedThisTurn = approverCache?.userDenied.has(requestKey) ?? false
  if (
    options.classifyPermission &&
    !alreadyUserDeniedThisTurn &&
    canDelegateToClassifier(operation, target, options, hookAskReason) &&
    !isCommandDangerousByInput(call, operation)
  ) {
    let rawVerdict: PermissionClassificationVerdict | null
    try {
      const classify = options.classifyPermission
      rawVerdict = await runClassifierWithTimeout(
        signal,
        resolveClassifierTimeoutMs(options.classifyPermissionTimeoutMs),
        (classifierSignal) => {
          const classificationRequest: MutablePermissionClassificationRequest = {
            ...call,
            cwd,
            operation,
            reason: baseReason,
            signal: classifierSignal
          }
          if (target) {
            classificationRequest.targetPath = target.canonical
            classificationRequest.isProtected = target.isProtected
            classificationRequest.isSensitiveCredential = target.isSensitiveCredential
          }
          if (operation.kind === 'command' && operation.intent !== undefined) {
            classificationRequest.intent = operation.intent
          }
          if (options.activeSandbox !== undefined) {
            classificationRequest.activeSandbox = options.activeSandbox
          }
          if (operation.kind === 'mcp') {
            classificationRequest.mcp = operation.server
          }
          return classify(classificationRequest)
        }
      )
    } catch (error) {
      if (signal.aborted) {
        emitAuthorizationDecision(
          options,
          buildAuditRecord(call, operation, options, {
            decision: 'approval_cancelled',
            reason: `Approval cancelled for ${call.toolName}.`,
            argsSha256
          })
        )
        throw error
      }
      // Fail closed: classifier errors and timeouts escalate to requestApproval.
      rawVerdict = null
    }
    if (signal.aborted) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'approval_cancelled',
          reason: `Approval cancelled for ${call.toolName}.`,
          argsSha256
        })
      )
      signal.throwIfAborted()
    }

    const parsedVerdict =
      rawVerdict !== null && rawVerdict !== undefined
        ? PermissionClassificationVerdictSchema.safeParse(rawVerdict)
        : undefined
    if (parsedVerdict?.success) {
      const verdict = parsedVerdict.data
      if (verdict.decision === 'allow') {
        try {
          await target?.revalidate()
        } catch (error) {
          throw new ToolPermissionDeniedError(
            error instanceof Error
              ? error.message
              : 'The file target changed while waiting for permission classification.'
          )
        }
        const rationale = verdict.rationale?.trim()
        const auditReason = rationale
          ? `classifier: ${rationale}`
          : `classifier: Approved ${call.toolName} by permission classifier.`
        emitAuthorizationDecision(
          options,
          buildAuditRecord(call, operation, options, {
            decision: 'auto_approved',
            reason: auditReason,
            argsSha256
          })
        )
        return { decision: 'auto_approved' }
      }
      if (verdict.decision === 'deny') {
        const denyReason = verdict.reason.trim()
        const rationale = verdict.rationale?.trim()
        const auditReason = rationale
          ? `classifier: ${denyReason} (${rationale})`
          : `classifier: ${denyReason}`
        if (!signal.aborted) {
          classifierDenialCache?.set(requestKey, denyReason)
        }
        emitAuthorizationDecision(
          options,
          buildAuditRecord(call, operation, options, {
            decision: 'policy_blocked',
            reason: auditReason,
            argsSha256
          })
        )
        throw new ToolPermissionDeniedError(
          `Permission denied by permission classifier for ${call.toolName}: ${denyReason} The operation was not executed. Do not repeat this operation during this turn.`
        )
      }
      const escalateNote = verdict.reason?.trim()
      if (escalateNote) {
        reason = `${baseReason} Classifier note: ${escalateNote}`
      }
    }
  }

  if (!options.requestApproval) {
    const deniedReason = `Permission required for ${call.toolName}. No approval interface is available; the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason: deniedReason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(deniedReason)
  }

  const request: ToolApprovalRequest = {
    ...call,
    cwd,
    reason
  }
  if (operation.kind === 'mcp') request.mcp = operation.server
  if (operation.kind === 'command' && operation.intent !== undefined) {
    request.intent = operation.intent
  }
  const suggestedRule = suggestSessionRule(call, cwd, operation, target, hookAskReason)
  if (suggestedRule !== undefined) {
    request.suggestedSessionRule = suggestedRule
  }
  if (operation.kind === 'command' || operation.kind === 'file-write' || operation.kind === 'mcp') {
    request.allowEditInput = true
  }

  let outcome: ToolApprovalOutcome
  try {
    outcome = await options.requestApproval(request, signal)
  } catch (error) {
    if (signal.aborted) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'approval_cancelled',
          reason: `Approval cancelled for ${call.toolName}.`,
          argsSha256
        })
      )
    }
    throw error
  }
  if (signal.aborted) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'approval_cancelled',
        reason: `Approval cancelled for ${call.toolName}.`,
        argsSha256
      })
    )
    signal.throwIfAborted()
  }

  const normalized: ToolApprovalDecision =
    outcome === true ? { approved: true } : outcome === false ? { approved: false } : outcome

  if (!normalized.approved) {
    const feedback = normalized.feedback?.trim() || undefined
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'user_denied',
        reason,
        argsSha256,
        feedback
      })
    )
    const feedbackClause = feedback ? ` User feedback: ${feedback}` : ''
    if (operation.kind === 'mcp') {
      // Keep the pre-dispatch decision and reply guidance within a 128-byte observation preview.
      throw new ToolPermissionDeniedError(
        `Permission denied. Not run. Do not retry. Reply exactly as the user or their chosen procedure specifies, else report denial.${feedbackClause}`
      )
    }
    throw new ToolPermissionDeniedError(
      `Permission denied by the user for ${call.toolName}.${feedbackClause} The operation was not executed. Do not repeat this operation during this turn.`
    )
  }

  if (normalized.modifiedInput !== undefined) {
    const modifiedArgsSha256 = computeToolInputSha256(normalized.modifiedInput)
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'user_modified',
        reason,
        argsSha256,
        modifiedArgsSha256
      })
    )
    return { decision: 'user_modified', modifiedInput: normalized.modifiedInput }
  }

  try {
    await target?.revalidate()
  } catch (error) {
    throw new ToolPermissionDeniedError(
      error instanceof Error ? error.message : 'The file target changed while waiting for approval.'
    )
  }

  const grantedRule = normalized.sessionRule
  let registeredRule: PermissionSessionRule | undefined
  if (
    grantedRule &&
    hookAskReason === undefined &&
    !(operation.kind === 'command' && operation.intent === 'dangerous') &&
    !target?.isProtected &&
    !target?.isSensitiveCredential &&
    !target?.isDeniedRead
  ) {
    const added = await options.sessionRules?.addRule(cwd, grantedRule)
    if (added !== false) {
      registeredRule = grantedRule
    }
  }

  emitAuthorizationDecision(
    options,
    buildAuditRecord(call, operation, options, {
      decision: 'user_approved',
      reason,
      argsSha256,
      ruleScope: registeredRule
    })
  )
  return registeredRule
    ? { decision: 'user_approved', sessionRule: registeredRule }
    : { decision: 'user_approved' }
}

export {
  authorizeTool,
  computeToolInputSha256,
  extractSimpleBashTokens,
  isApprovalGranted,
  rememberDenials,
  SessionApprovalRules,
  suggestSessionRule,
  ToolPermissionDeniedError,
  validateModifiedToolOperation,
  type AuthorizationAuditRecord,
  type AuthorizationDecisionKind,
  type ClassifyPermissionFn,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  type ToolPermissionOptions
}
