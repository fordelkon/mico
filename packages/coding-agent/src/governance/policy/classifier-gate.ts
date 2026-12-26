import type { ToolCall } from '@mico/agent-core'
import {
  ToolPermissionClassifierVerdictSchema,
  type ToolPermissionClassifierVerdict
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { ToolOperation } from '../../ports/tool-contract'
import type { WorkspacePath } from '../../workspace/fs/path-policy'
import { classifyBashCommandIntent } from '../shell'
import { buildAuditRecord, emitAuthorizationDecision } from './approval-format'
import {
  canDelegateToClassifier,
  resolveApprovalMode,
  resolveEffectiveBashSandbox
} from './permission-policy'
import {
  type MutablePermissionClassificationRequest,
  type PermissionClassificationVerdict,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from './types'

const NonEmptyStringSchema = z.string().min(1)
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

type ClassifierGateInput = {
  readonly call: ToolCall
  readonly cwd: string
  readonly signal: AbortSignal
  readonly operation: ToolOperation
  readonly target: WorkspacePath | undefined
  readonly options: ToolPermissionOptions
  readonly baseReason: string
  readonly argsSha256: string
  readonly requestKey: string
  readonly classifierDenialCache: Map<string, string> | undefined
  readonly alreadyUserDeniedThisTurn: boolean
  readonly hookAskReason: string | undefined
}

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

async function evaluatePermissionClassifier(
  input: ClassifierGateInput
): Promise<ClassifierGateOutcome> {
  const {
    call,
    cwd,
    signal,
    operation,
    target,
    options,
    baseReason,
    argsSha256,
    requestKey,
    classifierDenialCache,
    alreadyUserDeniedThisTurn,
    hookAskReason
  } = input

  const effectiveApprovalMode = resolveApprovalMode(options)
  const cachedClassifierDenial = classifierDenialCache?.get(requestKey)
  if (cachedClassifierDenial !== undefined) {
    const auditReason = `classifier: ${cachedClassifierDenial}`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason: auditReason,
        argsSha256,
        approvalMode: effectiveApprovalMode
      })
    )
    throw new ToolClassifierBlockedError(
      formatDenyAndContinueMessage(cachedClassifierDenial),
      cachedClassifierDenial
    )
  }

  if (
    !options.classifyPermission ||
    alreadyUserDeniedThisTurn ||
    !canDelegateToClassifier(operation, target, options, hookAskReason) ||
    isCommandDangerousByInput(call, operation)
  ) {
    return { kind: 'proceed', reason: baseReason }
  }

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
          signal: classifierSignal,
          approvalMode: effectiveApprovalMode
        }
        if (target) {
          classificationRequest.targetPath = target.canonical
          classificationRequest.protectionTier = target.protectionTier
          classificationRequest.isProtected = target.isProtected
          classificationRequest.isSensitiveCredential = target.isSensitiveCredential
        }
        if (operation.kind === 'command' && operation.intent !== undefined) {
          classificationRequest.intent = operation.intent
        }
        const effectiveSandbox = resolveEffectiveBashSandbox(options)
        if (effectiveSandbox !== undefined) {
          classificationRequest.activeSandbox = effectiveSandbox
        }
        if (options.sandboxPosture !== undefined) {
          classificationRequest.sandboxPosture = options.sandboxPosture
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
          argsSha256,
          approvalMode: effectiveApprovalMode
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
        argsSha256,
        approvalMode: effectiveApprovalMode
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
          argsSha256,
          approvalMode: effectiveApprovalMode
        })
      )
      return { kind: 'approved' }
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
          argsSha256,
          approvalMode: effectiveApprovalMode
        })
      )
      throw new ToolClassifierBlockedError(
        formatDenyAndContinueMessage(denyReason),
        rationale ?? denyReason
      )
    }
    return { kind: 'proceed', ...formatClassifierEscalation(baseReason, verdict, options) }
  }

  return { kind: 'proceed', reason: baseReason }
}

export { evaluatePermissionClassifier, formatClassifierEscalation }
