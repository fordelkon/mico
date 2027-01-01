import { isAbsolute, relative } from 'node:path'

import { type ToolCall, toolRequestKey } from '@mico/agent-core'
import type {
  ApprovalGrantMatcherKind,
  ApprovalGrantRequest,
  PermissionSessionRule
} from '@mico/protocol'
import * as z from 'zod'

import type {
  CreateApprovalGrantPortInput,
  FindApprovalGrantPortInput,
  StoredApprovalGrant
} from '../ports/approval-grants'
import type { ToolOperation } from '../../ports/tool-contract'
import { resolveWorkspacePath, type WorkspacePath } from '../../workspace/fs/path-policy'
import { workspaceBashBlockReason } from '../sandbox/sandbox-posture'
import { analyzeShellCommand } from '../shell'
import {
  buildAuditRecord,
  computeToolInputSha256,
  describeWriteScope,
  emitAuthorizationDecision,
  isApprovalGranted
} from './approval-format'
import {
  type CachedClassifierVerdict,
  type ClassifierVerdictCache,
  evaluatePermissionClassifier
} from './classifier-gate'
import {
  buildApprovalReason,
  canAutoApprove,
  requiresPerCallApproval,
  resolveApprovalMode,
  resolveEffectiveBashSandbox
} from './permission-policy'
import {
  isForbiddenGitBashPrefix,
  isReadOnlyGrantView,
  resolveCanonicalDirectory,
  suggestApprovalGrant,
  suggestSessionRule
} from './session-rules'
import {
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from './types'

const NonEmptyStringSchema = z.string().min(1)

type TurnDenialCache = {
  readonly userDenied: Map<string, ToolApprovalOutcome>
  readonly classifierDenied: Map<string, string>
  readonly classifierVerdicts: ClassifierVerdictCache
}

const TURN_DENIAL_CACHE_BY_APPROVER = new WeakMap<
  NonNullable<ToolPermissionOptions['requestApproval']>,
  TurnDenialCache
>()

/** Direct calls and Code Mode share the same approver within a worker and turn attempt. */
function getTurnDenials(
  approver: ToolPermissionOptions['requestApproval']
): TurnDenialCache | undefined {
  return approver ? TURN_DENIAL_CACHE_BY_APPROVER.get(approver) : undefined
}

/** One workspace tool set belongs to a single turn attempt, including its nested reads. */
function rememberDenials(
  request: ToolPermissionOptions['requestApproval']
): ToolPermissionOptions['requestApproval'] {
  if (!request) return undefined
  const cache: TurnDenialCache = {
    userDenied: new Map<string, ToolApprovalOutcome>(),
    classifierDenied: new Map<string, string>(),
    classifierVerdicts: new Map<string, CachedClassifierVerdict>()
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

function getMcpSchemaDigest(operation: ToolOperation): string | undefined {
  if (operation.kind !== 'mcp') return undefined
  return (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() || undefined
}

function toSessionRuleFromGrant(grant: StoredApprovalGrant): PermissionSessionRule | undefined {
  if (
    grant.matcherKind === 'bash_prefix' ||
    grant.matcherKind === 'file_dir' ||
    grant.matcherKind === 'mcp_tool'
  ) {
    return { scope: grant.matcherKind, value: grant.matcherValue }
  }
  return undefined
}

async function findMatchingDurableGrant(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: ToolPermissionOptions
): Promise<StoredApprovalGrant | null> {
  const store = options.approvalGrants
  if (!store) return null

  let matcherKind: ApprovalGrantMatcherKind
  let matcherValue: string
  let canonicalCwd: string | null = null
  let schemaDigest = ''

  if (operation.kind === 'command') {
    if (
      operation.intent === 'dangerous' ||
      operation.gitWriteScope === 'config' ||
      operation.gitRemote === true
    ) {
      return null
    }
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    if (!parsedCommand.success) return null
    const analyzed = analyzeShellCommand(parsedCommand.data)
    if (
      analyzed.intentResult.intent === 'dangerous' ||
      analyzed.isDestructive ||
      analyzed.gitAccess.writeScope === 'config' ||
      analyzed.gitAccess.isRemote
    ) {
      return null
    }
    const normalizedPrefix = analyzed.normalizedGrantPrefix
    if (!normalizedPrefix) return null
    matcherKind = 'bash_prefix'
    matcherValue = normalizedPrefix
    canonicalCwd = await resolveCanonicalDirectory(cwd)
  } else if (operation.kind === 'file-write') {
    if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
      return null
    }
    canonicalCwd = await resolveCanonicalDirectory(cwd)
    const relTarget = relative(canonicalCwd, target.canonical).replaceAll('\\', '/')
    if (!relTarget || relTarget.startsWith('..') || isAbsolute(relTarget)) return null
    matcherKind = 'file_dir'
    matcherValue = relTarget
  } else if (operation.kind === 'mcp') {
    const parsedTool = NonEmptyStringSchema.safeParse(call.input.tool)
    const mcpToolName = parsedTool.success ? parsedTool.data : call.toolName
    matcherKind = 'mcp_tool'
    matcherValue = `${operation.server.serverId}:${mcpToolName}`
    schemaDigest = getMcpSchemaDigest(operation) ?? ''
  } else {
    return null
  }

  const lookup: FindApprovalGrantPortInput = {
    sessionId: options.grantContext?.sessionId ?? null,
    branchId: options.grantContext?.branchId ?? null,
    projectId: options.grantContext?.projectId ?? null,
    matcherKind,
    matcherValue,
    canonicalCwd,
    schemaDigest
  }
  const matched = await store.findMatchingGrant(lookup)
  if (!matched) return null
  if (matcherKind === 'mcp_tool' && schemaDigest && matched.schemaDigest !== schemaDigest) {
    return null
  }
  return matched
}

async function persistApprovedGrant(
  grant: ApprovalGrantRequest,
  cwd: string,
  operation: ToolOperation,
  options: ToolPermissionOptions
): Promise<StoredApprovalGrant | undefined> {
  const store = options.approvalGrants
  if (!store || isReadOnlyGrantView(store)) return undefined

  if (
    operation.kind === 'command' &&
    (operation.gitWriteScope === 'config' || operation.gitRemote === true)
  ) {
    return undefined
  }

  if (grant.matcherKind === 'bash_prefix') {
    const analyzed = analyzeShellCommand(grant.matcherValue)
    if (
      analyzed.intentResult.intent === 'dangerous' ||
      analyzed.isDestructive ||
      isForbiddenGitBashPrefix(grant.matcherValue, analyzed.simpleTokens ?? undefined, analyzed) ||
      analyzed.gitAccess.writeScope === 'config' ||
      analyzed.gitAccess.isRemote ||
      analyzed.normalizedGrantPrefix === null
    ) {
      return undefined
    }
  }

  const context = options.grantContext
  const sessionId =
    grant.scope === 'turn' || grant.scope === 'session' ? (context?.sessionId ?? null) : null
  const branchId =
    grant.scope === 'turn' || grant.scope === 'session' ? (context?.branchId ?? null) : null
  const projectId = grant.scope === 'workspace' ? (context?.projectId ?? null) : null

  if ((grant.scope === 'turn' || grant.scope === 'session') && !sessionId) return undefined
  if (grant.scope === 'workspace' && !projectId) return undefined

  const canonicalCwd =
    grant.matcherKind === 'bash_prefix' || grant.matcherKind === 'file_dir'
      ? await resolveCanonicalDirectory(cwd)
      : null
  const schemaDigest =
    grant.schemaDigest?.trim() ??
    (grant.matcherKind === 'mcp_tool' ? getMcpSchemaDigest(operation) : undefined) ??
    ''

  const createInput: CreateApprovalGrantPortInput = {
    scope: grant.scope,
    sessionId,
    branchId,
    projectId,
    matcherKind: grant.matcherKind,
    matcherValue: grant.matcherValue,
    canonicalCwd,
    schemaDigest,
    createdBy: 'user',
    expiresAt: grant.expiresAt ?? null
  }
  return store.createGrant(createInput)
}

type ApprovalRequestInput = {
  call: ToolCall
  cwd: string
  operation: ToolOperation
  target: WorkspacePath | undefined
  options: ToolPermissionOptions
  reason: string
  classifierVerdict: ToolApprovalRequest['classifierVerdict']
  canReuse: boolean
}

/** Direct execution and Code Mode preflight must present the same decision and scope. */
function buildToolApprovalRequest({
  call,
  cwd,
  operation,
  target,
  options,
  reason,
  classifierVerdict,
  canReuse
}: ApprovalRequestInput): ToolApprovalRequest {
  const request: ToolApprovalRequest = {
    ...call,
    cwd,
    reason: describeWriteScope(operation, reason),
    approvalMode: resolveApprovalMode(options)
  }
  if (target) {
    request.isProtected = target.isProtected
    request.isSensitiveCredential = target.isSensitiveCredential
  }
  if (options.sandboxPosture) {
    request.sandboxMode = options.sandboxPosture.mode
    if (operation.kind === 'command') {
      const backend = resolveEffectiveBashSandbox(options) ?? 'none'
      request.containment = {
        backend,
        active: backend !== 'none',
        networkPolicy: backend === 'none' ? 'unrestricted' : options.sandboxPosture.networkPolicy
      }
    }
  }
  if (classifierVerdict) request.classifierVerdict = classifierVerdict
  if (operation.kind === 'mcp') {
    const digest = getMcpSchemaDigest(operation)
    request.mcp = digest ? { ...operation.server, schemaDigest: digest } : operation.server
  }
  if (operation.kind === 'command' && operation.intent) request.intent = operation.intent
  if (canReuse) {
    const rule = suggestSessionRule(call, cwd, operation, target)
    if (rule) request.suggestedSessionRule = rule
    if (options.allowGrantSuggestions !== false && !isReadOnlyGrantView(options.approvalGrants)) {
      const grant = suggestApprovalGrant(call, cwd, operation, target, undefined, rule ?? null)
      if (grant) request.suggestedGrant = grant
    }
  }
  if (operation.kind === 'command' || operation.kind === 'file-write' || operation.kind === 'mcp') {
    request.allowEditInput = true
  }
  return request
}

type ToolTarget = WorkspacePath & { readonly writeTargets?: readonly WorkspacePath[] }

/** Resolve every file once per review, including each file's own creation policy. */
async function resolveToolTarget(
  cwd: string,
  operation: ToolOperation,
  options: ToolPermissionOptions
): Promise<ToolTarget | undefined> {
  if (operation.kind === 'file-read') {
    return resolveWorkspacePath(cwd, operation.path, { deniedReadPaths: options.deniedReadPaths })
  }
  if (operation.kind !== 'file-write') return undefined
  const first = await resolveWorkspacePath(cwd, operation.path, {
    allowMissing: operation.allowMissing
  })
  if (!operation.additionalTargets?.length) return first
  const targets = [first]
  for (const { path, allowMissing } of operation.additionalTargets) {
    targets.push(await resolveWorkspacePath(cwd, path, { allowMissing }))
  }
  // Use the strictest restrictions for the whole call. Never reuse a single path's grant.
  const strictest = targets.reduce((a, b) => (a.protectionTier <= b.protectionTier ? a : b))
  return {
    ...strictest,
    writeTargets: targets,
    isSensitiveCredential: targets.some((target) => target.isSensitiveCredential),
    isDeniedRead: targets.some((target) => target.isDeniedRead),
    async revalidate() {
      for (const target of targets) await target.revalidate()
    }
  }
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
  let target: WorkspacePath | undefined
  try {
    target = await resolveToolTarget(cwd, operation, options)
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : `Blocked modified target path in ${call.toolName}.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, { decision: 'policy_blocked', reason })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  let effectiveOperation = operation
  if (operation.kind === 'command') {
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    const analyzed = parsedCommand.success ? analyzeShellCommand(parsedCommand.data) : undefined
    const reclassified = analyzed?.intentResult
    const gitAccess = analyzed?.gitAccess
    const gitWriteScope =
      operation.gitWriteScope ??
      (gitAccess && gitAccess.writeScope !== 'none' ? gitAccess.writeScope : undefined)
    const gitRemote = operation.gitRemote ?? (gitAccess?.isRemote ? true : undefined)
    const commandOp: Extract<ToolOperation, { kind: 'command' }> = {
      kind: 'command',
      intent: operation.intent ?? reclassified?.intent,
      riskNotice: operation.riskNotice ?? reclassified?.riskNotice
    }
    if (analyzed !== undefined) commandOp.analyzed = analyzed
    if (gitWriteScope !== undefined) commandOp.gitWriteScope = gitWriteScope
    if (gitRemote !== undefined) commandOp.gitRemote = gitRemote
    effectiveOperation = commandOp
  }
  const reason = toolPolicyBlockReason(call.toolName, effectiveOperation, target, options)
  if (reason) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, effectiveOperation, options, { decision: 'policy_blocked', reason })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  return target
}

/** Enforce non-overridable limits before direct or nested calls can reuse or request approval. */
function toolPolicyBlockReason(
  toolName: string,
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: ToolPermissionOptions
): string | undefined {
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    return `Blocked read of denied path in ${toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
  }
  if (operation.kind !== 'command') return undefined
  if (operation.intent === 'dangerous' && options.blockDangerousCommands) {
    const notice = operation.riskNotice ? ` Risk notice: ${operation.riskNotice}` : ''
    return `Blocked dangerous command in ${toolName}.${notice} The operation was not executed.`
  }
  return toolName === 'Bash' ? workspaceBashBlockReason(options.sandboxPosture) : undefined
}

type ToolPolicyMatch =
  | { kind: 'block'; reason: string }
  | { kind: 'allow'; authorization: ToolAuthorizationResult; reason: string }
  | { kind: 'review'; canReuse: boolean }

/** Both preflight and dispatch evaluate the current policy. Only dispatch consumes a grant. */
async function matchToolPolicy(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target: ToolTarget | undefined,
  options: ToolPermissionOptions,
  hookAskReason?: string
): Promise<ToolPolicyMatch> {
  const blocked = toolPolicyBlockReason(call.toolName, operation, target, options)
  if (blocked) return { kind: 'block', reason: blocked }
  if (canAutoApprove(operation, target, options, hookAskReason)) {
    return {
      kind: 'allow',
      authorization: { decision: 'auto_approved' },
      reason: `Auto-approved ${call.toolName} by active permission policy.`
    }
  }
  if (requiresPerCallApproval(operation, options, hookAskReason)) {
    return { kind: 'review', canReuse: false }
  }
  // One approval decision can consume only one rule or grant. It must cover every file.
  const targets = target?.writeTargets ?? [target]
  const rule = await options.sessionRules?.matches(call, cwd, operation, targets[0])
  if (rule && options.sessionRules) {
    for (const file of targets.slice(1)) {
      const other = await options.sessionRules.matches(call, cwd, operation, file)
      if (other?.scope !== rule.scope || other.value !== rule.value) {
        return { kind: 'review', canReuse: false }
      }
    }
    return {
      kind: 'allow',
      authorization: { decision: 'session_rule_approved', sessionRule: rule },
      reason: `Approved ${call.toolName} via session rule (${rule.scope}: ${rule.value}).`
    }
  }
  const grant = await findMatchingDurableGrant(call, cwd, operation, targets[0], options)
  if (!grant) return { kind: 'review', canReuse: targets.length === 1 }
  for (const file of targets.slice(1)) {
    const other = await findMatchingDurableGrant(call, cwd, operation, file, options)
    if (other?.id !== grant.id) return { kind: 'review', canReuse: false }
  }
  const authorization: ToolAuthorizationResult = {
    decision: 'session_rule_approved',
    grantId: grant.id
  }
  const sessionRule = toSessionRuleFromGrant(grant)
  if (sessionRule) authorization.sessionRule = sessionRule
  return {
    kind: 'allow',
    authorization,
    reason: `Approved ${call.toolName} via durable grant ${grant.id} (${grant.scope} ${grant.matcherKind}: ${grant.matcherValue}).`
  }
}

/** Apply the same reviewer, deadline and turn denials in RunCode and direct dispatch. */
function reviewToolPermission(
  input: Pick<ApprovalRequestInput, 'call' | 'cwd' | 'operation' | 'target' | 'options'> & {
    signal: AbortSignal
    hookAskReason?: string
    fallbackClassifierDenials?: Map<string, string>
    fallbackClassifierVerdicts?: ClassifierVerdictCache
    argsSha256?: string
  }
) {
  const { call, operation, target, options, hookAskReason } = input
  const denials = getTurnDenials(options.requestApproval)
  const requestKey = toolRequestKey(call.toolName, call.input)
  return evaluatePermissionClassifier({
    ...input,
    baseReason: buildApprovalReason(operation, target, hookAskReason, options),
    requestKey,
    classifierDenialCache: denials?.classifierDenied ?? input.fallbackClassifierDenials,
    classifierVerdictCache: denials?.classifierVerdicts ?? input.fallbackClassifierVerdicts,
    alreadyUserDeniedThisTurn: denials?.userDenied.has(requestKey) ?? false
  })
}

async function authorizeTool(
  call: ToolCall,
  cwd: string,
  signal: AbortSignal,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  hookAskReason?: string,
  fallbackClassifierDenials?: Map<string, string>,
  pauseTimer?: (reason: string) => () => void,
  fallbackClassifierVerdicts?: ClassifierVerdictCache,
  preResolvedTarget?: WorkspacePath
): Promise<ToolAuthorizationResult> {
  signal.throwIfAborted()
  const argsSha256 = computeToolInputSha256(call.input)
  const effectiveApprovalMode = resolveApprovalMode(options)
  const target = preResolvedTarget ?? (await resolveToolTarget(cwd, operation, options))
  let match = await matchToolPolicy(call, cwd, operation, target, options, hookAskReason)
  signal.throwIfAborted()
  if (match.kind === 'allow' && match.authorization.grantId !== undefined) {
    // A store can return void on success. Null means it lost the grant to revocation or expiry.
    const used = options.approvalGrants
      ? await options.approvalGrants.recordUse(match.authorization.grantId)
      : null
    if (used === null) {
      match = {
        kind: 'block',
        reason: `The approval grant for ${call.toolName} is no longer active. The operation was not executed.`
      }
    }
  }
  if (match.kind !== 'review') {
    const authorization = match.kind === 'allow' ? match.authorization : undefined
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: authorization?.decision ?? 'policy_blocked',
        reason: match.reason,
        argsSha256,
        approvalMode: effectiveApprovalMode,
        grantId: authorization?.grantId,
        ruleScope: authorization?.sessionRule
      })
    )
    if (!authorization) throw new ToolPermissionDeniedError(match.reason)
    return authorization
  }
  const { canReuse } = match

  const classifierOutcome = await reviewToolPermission({
    call,
    cwd,
    signal,
    operation,
    target,
    options,
    argsSha256,
    fallbackClassifierDenials,
    fallbackClassifierVerdicts,
    hookAskReason
  })
  if (classifierOutcome.kind === 'approved') {
    return { decision: 'auto_approved' }
  }
  const { reason, classifierVerdict } = classifierOutcome

  if (effectiveApprovalMode === 'dont-ask' || !options.requestApproval) {
    const deniedReason =
      effectiveApprovalMode === 'dont-ask'
        ? `Permission required for ${call.toolName}. Approval mode is dont-ask; the operation was not executed.`
        : `Permission required for ${call.toolName}. No approval interface is available; the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason: deniedReason,
        argsSha256,
        approvalMode: effectiveApprovalMode
      })
    )
    throw new ToolPermissionDeniedError(deniedReason)
  }

  const request = buildToolApprovalRequest({
    call,
    cwd,
    operation,
    target,
    options,
    reason,
    classifierVerdict,
    canReuse
  })
  const activePauseTimer = pauseTimer ?? options.pauseTimer
  let outcome: ToolApprovalOutcome
  const resumeTimer = activePauseTimer?.('approval')
  options.onApprovalWaitChange?.(true)
  try {
    outcome = await options.requestApproval(request, signal)
  } catch (error) {
    if (signal.aborted) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'approval_cancelled',
          reason: `Approval cancelled for ${call.toolName}.`,
          argsSha256,
          approvalMode: effectiveApprovalMode
        })
      )
    }
    throw error
  } finally {
    options.onApprovalWaitChange?.(false)
    resumeTimer?.()
  }
  if (signal.aborted) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'approval_cancelled',
        reason: `Approval cancelled for ${call.toolName}.`,
        argsSha256,
        approvalMode: effectiveApprovalMode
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
        approvalMode: effectiveApprovalMode,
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
    options.onHumanApprovalConfirmed?.()
    const modifiedArgsSha256 = computeToolInputSha256(normalized.modifiedInput)
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'user_modified',
        reason,
        argsSha256,
        approvalMode: effectiveApprovalMode,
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

  options.onHumanApprovalConfirmed?.()

  const eligibleForRuleOrGrant =
    canReuse &&
    !(
      operation.kind === 'command' &&
      (operation.intent === 'dangerous' || operation.gitRemote === true)
    ) &&
    !target?.isProtected &&
    !target?.isSensitiveCredential &&
    !target?.isDeniedRead

  const grantedRule = normalized.sessionRule
  let registeredRule: PermissionSessionRule | undefined
  if (grantedRule && eligibleForRuleOrGrant) {
    const mcpSchemaDigest = getMcpSchemaDigest(operation)
    const added = await options.sessionRules?.addRule(
      cwd,
      grantedRule,
      mcpSchemaDigest !== undefined ? { schemaDigest: mcpSchemaDigest } : undefined
    )
    if (added !== false) {
      registeredRule = grantedRule
    }
  }

  let createdGrantId: string | undefined
  if (normalized.grant && eligibleForRuleOrGrant) {
    const createdGrant = await persistApprovedGrant(normalized.grant, cwd, operation, options)
    if (createdGrant) {
      createdGrantId = createdGrant.id
    }
  }

  emitAuthorizationDecision(
    options,
    buildAuditRecord(call, operation, options, {
      decision: 'user_approved',
      reason,
      argsSha256,
      approvalMode: effectiveApprovalMode,
      grantId: createdGrantId,
      ruleScope: registeredRule
    })
  )
  const result: ToolAuthorizationResult = { decision: 'user_approved' }
  if (registeredRule !== undefined) result.sessionRule = registeredRule
  if (createdGrantId !== undefined) result.grantId = createdGrantId
  return result
}

export {
  authorizeTool,
  buildToolApprovalRequest,
  matchToolPolicy,
  rememberDenials,
  resolveToolTarget,
  reviewToolPermission,
  validateModifiedToolOperation
}
