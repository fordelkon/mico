import { createHash } from 'node:crypto'

import type { ToolCall } from '@mico/agent-core'
import type { ApprovalMode } from '@mico/protocol'
import {
  ToolPermissionClassifierVerdictSchema,
  type ToolPermissionClassifierVerdict
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { ToolInput, ToolOperation } from '../../../ports/tool-contract'
import { analyzeShellCommand } from '../../shell'
import {
  buildAuditRecord,
  canonicalizeJson,
  computeToolInputSha256,
  emitAuthorizationDecision
} from '../approval-format'
import {
  canDelegateToClassifier,
  resolveApprovalMode,
  resolveEffectiveBashSandbox
} from '../permission-policy'
import {
  type AuthorizationDecisionKind,
  type MutablePermissionClassificationRequest,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from '../types'
import { resolveClassifierTimeoutMs, runWithTimeoutSignal } from './classifier'
import { formatOperationSummary } from './prompt-builder'
import {
  type CachedClassifierVerdict,
  ClassifierCommandSchema,
  type ClassifierGateInput,
  type ClassifierVerdictCache
} from './types'

const MAX_CLASSIFIER_VERDICT_CACHE_ENTRIES = 256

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

type ClassifierGateOutcome =
  | { readonly kind: 'approved' }
  | {
      readonly kind: 'proceed'
      readonly reason: string
      readonly classifierVerdict?: ToolPermissionClassifierVerdict
    }

function computeCanonicalArgsCacheDigest(
  call: ToolCall,
  operation: ToolOperation,
  argsSha256: string | undefined
): string {
  if (operation.kind === 'command') {
    const parsedCommand = ClassifierCommandSchema.safeParse(call.input.command)
    if (parsedCommand.success) {
      const analyzed = operation.analyzed ?? analyzeShellCommand(parsedCommand.data)
      const restInput: ToolInput = {}
      let hasExtraKeys = false
      for (const [key, value] of Object.entries(call.input)) {
        if (key === 'command') continue
        restInput[key] = value
        hasExtraKeys = true
      }
      const key = analyzed.canonicalApprovalKey
      const hash = createHash('sha256')
      if (key.kind === 'argv') {
        hash.update(`argv:${key.executable}\0${key.argv.join('\0')}`)
      } else {
        hash.update(`script:${key.shellMode}\0${key.script}`)
      }
      if (hasExtraKeys) {
        hash.update(`\0extra:${canonicalizeJson(restInput)}`)
      }
      return hash.digest('hex')
    }
  }
  return argsSha256 ?? computeToolInputSha256(call.input)
}

function buildClassifierVerdictCacheKey(
  contextWatermark: string,
  input: ClassifierGateInput,
  effectiveApprovalMode: ApprovalMode
): string {
  const { call, cwd, operation, target, options, baseReason, argsSha256, hookAskReason } = input
  const hash = createHash('sha256')
  hash.update(`ctx:${contextWatermark}`)
  hash.update(
    `\0grant:${options.grantContext?.sessionId ?? ''}|${options.grantContext?.branchId ?? ''}`
  )
  hash.update(`\0mode:${options.approvalMode ?? 'implicit'}|${effectiveApprovalMode}`)
  const effectiveSandbox = resolveEffectiveBashSandbox(options) ?? 'none'
  const posture = options.sandboxPosture
  hash.update(
    `\0sb:${effectiveSandbox}|${posture?.mode ?? ''}|${posture?.engine ?? ''}|${posture?.networkPolicy ?? ''}|${String(posture?.inWorktree ?? '')}|${(posture?.allowlistDomains ?? []).join(',')}`
  )
  hash.update(
    `\0flags:${String(options.protectSensitiveReads === true)}|${String(options.blockDangerousCommands === true)}|${(options.deniedReadPaths ?? []).join('\0')}`
  )
  hash.update(`\0taintHook:${hookAskReason ?? ''}\0reason:${baseReason}`)
  hash.update(`\0cwd:${cwd}\0tool:${call.toolName}\0op:${formatOperationSummary(operation)}`)
  if (target) {
    hash.update(
      `\0target:${target.canonical}|${target.protectionTier}|${String(target.isProtected)}|${String(target.isSensitiveCredential)}|${String(target.isHardLocked)}|${String(target.isDeniedRead)}`
    )
  }
  if (operation.kind === 'mcp') {
    const schemaDigest = (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() ?? ''
    hash.update(`\0mcp:${operation.server.serverId}|${operation.server.target}|${schemaDigest}`)
  }
  hash.update(`\0args:${computeCanonicalArgsCacheDigest(call, operation, argsSha256)}`)
  return hash.digest('hex')
}

function getCachedClassifierVerdict(
  cache: ClassifierVerdictCache,
  key: string
): CachedClassifierVerdict | undefined {
  const existing = cache.get(key)
  if (existing === undefined) return undefined
  cache.delete(key)
  cache.set(key, existing)
  return existing
}

function storeCachedClassifierVerdict(
  cache: ClassifierVerdictCache | undefined,
  key: string | undefined,
  verdict: CachedClassifierVerdict
): void {
  if (!cache || !key) return
  if (cache.has(key)) {
    cache.delete(key)
  } else if (cache.size >= MAX_CLASSIFIER_VERDICT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(key, verdict)
}

function formatDenyAndContinueMessage(rationale: string): string {
  return `Auto Mode blocked this action: ${rationale}. Do not retry the identical call; choose a safer/narrower approach or explain what requires explicit user confirmation.`
}

type ClassifierEscalation = {
  readonly reason: string
  readonly classifierVerdict: ToolPermissionClassifierVerdict
}

function formatClassifierEscalation(
  baseReason: string,
  verdict: Extract<PermissionClassificationVerdict, { decision: 'escalate' }>,
  options: ToolPermissionOptions
): ClassifierEscalation {
  const note = verdict.reason?.trim()
  const detail = verdict.rationale?.trim()
  // Headless integrations that inject a classifier may display only the plain reason.
  if (options.approvalMode === undefined) {
    const rationale = detail || note
    return {
      reason: note ? `${baseReason} Classifier note: ${note}` : baseReason,
      classifierVerdict: rationale ? { decision: 'escalate', rationale } : { decision: 'escalate' }
    }
  }
  const rationale = [...new Set([note, detail].filter(Boolean))].join(' ')
  if (!rationale) return { reason: baseReason, classifierVerdict: { decision: 'escalate' } }
  // Preserve the full explanation in the unbounded reason if the combined
  // details would prevent the approval card from crossing the IPC boundary.
  const parsed = ToolPermissionClassifierVerdictSchema.safeParse({
    decision: 'escalate',
    rationale
  })
  if (parsed.success) return { reason: baseReason, classifierVerdict: parsed.data }
  return {
    reason: `${baseReason} ${rationale}`,
    classifierVerdict: { decision: 'escalate' }
  }
}

function isCommandDangerousByInput(call: ToolCall, operation: ToolOperation): boolean {
  if (operation.kind !== 'command') return false
  if (operation.intent === 'dangerous') return true
  if (operation.analyzed !== undefined) {
    return operation.analyzed.intent === 'dangerous'
  }
  const parsedCommand = ClassifierCommandSchema.safeParse(call.input.command)
  return parsedCommand.success && analyzeShellCommand(parsedCommand.data).intent === 'dangerous'
}

function buildClassifierRequest(
  input: ClassifierGateInput,
  signal: AbortSignal,
  approvalMode: ApprovalMode
): MutablePermissionClassificationRequest {
  const { call, cwd, operation, baseReason, target, options } = input
  const request: MutablePermissionClassificationRequest = {
    ...call,
    cwd,
    operation,
    reason: baseReason,
    signal,
    approvalMode
  }
  if (target) {
    request.targetPath = target.canonical
    request.protectionTier = target.protectionTier
    request.isProtected = target.isProtected
    request.isSensitiveCredential = target.isSensitiveCredential
  }
  if (operation.kind === 'command' && operation.intent !== undefined) {
    request.intent = operation.intent
  }
  const effectiveSandbox = resolveEffectiveBashSandbox(options)
  if (effectiveSandbox !== undefined) request.activeSandbox = effectiveSandbox
  if (options.sandboxPosture !== undefined) request.sandboxPosture = options.sandboxPosture
  if (operation.kind === 'mcp') request.mcp = operation.server
  return request
}

async function evaluatePermissionClassifier(
  input: ClassifierGateInput
): Promise<ClassifierGateOutcome> {
  const {
    call,
    signal,
    operation,
    target,
    options,
    baseReason,
    argsSha256,
    requestKey,
    classifierDenialCache,
    classifierVerdictCache,
    alreadyUserDeniedThisTurn,
    hookAskReason
  } = input
  const approvalMode = resolveApprovalMode(options)

  function audit(decision: AuthorizationDecisionKind, reason: string): void {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, { decision, reason, argsSha256, approvalMode })
    )
  }

  function checkCancellation(): void {
    if (!signal.aborted) return
    audit('approval_cancelled', `Approval cancelled for ${call.toolName}.`)
    signal.throwIfAborted()
  }

  function deny(reason: string, rationale?: string): never {
    audit(
      'policy_blocked',
      rationale ? `classifier: ${reason} (${rationale})` : `classifier: ${reason}`
    )
    throw new ToolClassifierBlockedError(formatDenyAndContinueMessage(reason), rationale ?? reason)
  }

  const previousDenial = classifierDenialCache?.get(requestKey)
  if (previousDenial !== undefined) deny(previousDenial)

  const classifier = options.classifyPermission
  if (
    !classifier ||
    alreadyUserDeniedThisTurn ||
    !canDelegateToClassifier(operation, target, options, hookAskReason) ||
    isCommandDangerousByInput(call, operation)
  ) {
    return { kind: 'proceed', reason: baseReason }
  }

  let verdictCacheKey: string | undefined
  let cached: CachedClassifierVerdict | undefined
  let invokeClassify: (
    request: PermissionClassificationRequest
  ) => Promise<PermissionClassificationVerdict | null> = (request) => classifier.classify(request)
  if (classifierVerdictCache !== undefined) {
    const watermark = classifier.resolveWatermark
      ? await classifier.resolveWatermark(signal)
      : ({ kind: 'ready', watermark: 'custom' } as const)
    checkCancellation()
    if (watermark.kind === 'ready') {
      if (watermark.classify !== undefined) invokeClassify = watermark.classify
      verdictCacheKey = buildClassifierVerdictCacheKey(watermark.watermark, input, approvalMode)
      cached = getCachedClassifierVerdict(classifierVerdictCache, verdictCacheKey)
    }
  }

  let verdict: CachedClassifierVerdict
  if (cached) {
    verdict = cached
  } else {
    let raw: PermissionClassificationVerdict | null
    try {
      raw = await runWithTimeoutSignal(
        signal,
        resolveClassifierTimeoutMs(options.classifyPermissionTimeoutMs),
        'Permission classifier timed out.',
        (classifierSignal) =>
          invokeClassify(buildClassifierRequest(input, classifierSignal, approvalMode))
      )
    } catch (error) {
      if (signal.aborted) {
        audit('approval_cancelled', `Approval cancelled for ${call.toolName}.`)
        throw error
      }
      // Errors and timeouts require human review and must not populate the cache.
      return { kind: 'proceed', reason: baseReason }
    }
    checkCancellation()
    const parsed = PermissionClassificationVerdictSchema.safeParse(raw)
    if (!parsed.success) return { kind: 'proceed', reason: baseReason }
    if (parsed.data.decision === 'escalate') {
      return { kind: 'proceed', ...formatClassifierEscalation(baseReason, parsed.data, options) }
    }
    verdict = parsed.data
  }

  // Cached and fresh approvals both apply to the originally resolved target.
  const rationale = verdict.rationale?.trim()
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
  } else {
    classifierDenialCache?.set(requestKey, verdict.reason.trim())
  }
  if (!cached && !signal.aborted) {
    storeCachedClassifierVerdict(
      classifierVerdictCache,
      verdictCacheKey,
      rationale === undefined ? verdict : { ...verdict, rationale }
    )
  }

  if (verdict.decision === 'deny') deny(verdict.reason.trim(), rationale)
  audit(
    'auto_approved',
    rationale
      ? `classifier: ${rationale}`
      : `classifier: Approved ${call.toolName} by permission classifier.`
  )
  return { kind: 'approved' }
}

export { evaluatePermissionClassifier }
export type { CachedClassifierVerdict, ClassifierVerdictCache } from './types'
