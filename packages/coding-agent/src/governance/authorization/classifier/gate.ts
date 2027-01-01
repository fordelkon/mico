import type { ToolCall } from '@mico/agent-core'
import type { ApprovalMode } from '@mico/protocol'
import {
  ToolPermissionClassifierVerdictSchema,
  type ToolPermissionClassifierVerdict
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { ToolOperation } from '../../../ports/tool-contract'
import { analyzeShellCommand } from '../../shell'
import { buildAuditRecord, emitAuthorizationDecision } from '../approval-format'
import {
  canDelegateToClassifier,
  resolveApprovalMode,
  resolveEffectiveBashSandbox
} from '../permission-policy'
import {
  type AuthorizationDecisionKind,
  type MutablePermissionClassificationRequest,
  type PermissionClassificationVerdict,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from '../types'
import {
  attachPrefetchedClassifierContext,
  resolveClassifierTimeoutMs,
  resolveClassifierWatermark
} from './classifier'
import {
  type AutoClassifierContext,
  type CachedClassifierVerdict,
  ClassifierCommandSchema,
  type ClassifierGateInput
} from './types'
import {
  buildClassifierVerdictCacheKey,
  getCachedClassifierVerdict,
  storeCachedClassifierVerdict
} from './verdict-cache'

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
  if (operation.analyzed !== undefined) {
    return (
      !operation.analyzed.isReadOnly &&
      analyzeShellCommand(operation.analyzed.raw).intentResult.intent === 'dangerous'
    )
  }
  const parsedCommand = ClassifierCommandSchema.safeParse(call.input.command)
  return (
    parsedCommand.success &&
    analyzeShellCommand(parsedCommand.data).intentResult.intent === 'dangerous'
  )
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

  const classify = options.classifyPermission
  if (
    !classify ||
    alreadyUserDeniedThisTurn ||
    !canDelegateToClassifier(operation, target, options, hookAskReason) ||
    isCommandDangerousByInput(call, operation)
  ) {
    return { kind: 'proceed', reason: baseReason }
  }

  let verdictCacheKey: string | undefined
  let prefetchedContext: AutoClassifierContext | undefined
  let cached: CachedClassifierVerdict | undefined
  if (classifierVerdictCache !== undefined) {
    const watermark = await resolveClassifierWatermark(classify, signal)
    checkCancellation()
    if (watermark.kind === 'ready') {
      prefetchedContext = watermark.prefetchedContext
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
      raw = await runClassifierWithTimeout(
        signal,
        resolveClassifierTimeoutMs(options.classifyPermissionTimeoutMs),
        (classifierSignal) => {
          const request = buildClassifierRequest(input, classifierSignal, approvalMode)
          attachPrefetchedClassifierContext(request, prefetchedContext)
          return classify(request)
        }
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
