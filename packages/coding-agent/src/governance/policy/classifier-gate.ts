import { createHash } from 'node:crypto'

import type { ToolCall } from '@mico/agent-core'
import {
  ToolPermissionClassifierVerdictSchema,
  type ToolPermissionClassifierVerdict
} from '@mico/protocol/schemas'
import * as z from 'zod'

import type { ToolInput, ToolOperation } from '../../ports/tool-contract'
import type { WorkspacePath } from '../../workspace/fs/path-policy'
import { analyzeShellCommand } from '../shell'
import {
  buildAuditRecord,
  canonicalizeJson,
  computeToolInputSha256,
  emitAuthorizationDecision
} from './approval-format'
import {
  attachPrefetchedClassifierContext,
  resolveClassifierWatermark,
  type ResolvedClassifierWatermark
} from './auto-classifier/classifier'
import { formatOperationSummary } from './auto-classifier/prompt-builder'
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

type CachedClassifierVerdict =
  | {
      readonly decision: 'allow'
      readonly rationale?: string
    }
  | {
      readonly decision: 'deny'
      readonly reason: string
      readonly rationale?: string
    }

type ClassifierVerdictCache = Map<string, CachedClassifierVerdict>

type ClassifierGateInput = {
  readonly call: ToolCall
  readonly cwd: string
  readonly signal: AbortSignal
  readonly operation: ToolOperation
  readonly target: WorkspacePath | undefined
  readonly options: ToolPermissionOptions
  readonly baseReason: string
  readonly argsSha256?: string
  readonly requestKey: string
  readonly classifierDenialCache: Map<string, string> | undefined
  readonly classifierVerdictCache?: ClassifierVerdictCache
  readonly alreadyUserDeniedThisTurn: boolean
  readonly hookAskReason?: string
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
  if (operation.analyzed !== undefined) {
    return (
      !operation.analyzed.isReadOnly &&
      analyzeShellCommand(operation.analyzed.raw).intentResult.intent === 'dangerous'
    )
  }
  const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
  return (
    parsedCommand.success &&
    analyzeShellCommand(parsedCommand.data).intentResult.intent === 'dangerous'
  )
}

function computeCanonicalArgsCacheDigest(
  call: ToolCall,
  operation: ToolOperation,
  argsSha256: string | undefined
): string {
  if (operation.kind === 'command') {
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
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
  effectiveApprovalMode: string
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
  cache: ClassifierVerdictCache | undefined,
  key: string | undefined
): CachedClassifierVerdict | undefined {
  if (!cache || !key) return undefined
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
    classifierVerdictCache,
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

  const classify = options.classifyPermission
  let verdictCacheKey: string | undefined
  let prefetchedContext:
    | Extract<ResolvedClassifierWatermark, { kind: 'ready' }>['prefetchedContext']
    | undefined

  if (classifierVerdictCache !== undefined) {
    const watermarkResult = await resolveClassifierWatermark(classify, signal)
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
    if (watermarkResult.kind === 'ready') {
      prefetchedContext = watermarkResult.prefetchedContext
      verdictCacheKey = buildClassifierVerdictCacheKey(
        watermarkResult.watermark,
        input,
        effectiveApprovalMode
      )
      const cachedVerdict = getCachedClassifierVerdict(classifierVerdictCache, verdictCacheKey)
      if (cachedVerdict !== undefined) {
        if (cachedVerdict.decision === 'allow') {
          try {
            await target?.revalidate()
          } catch (error) {
            throw new ToolPermissionDeniedError(
              error instanceof Error
                ? error.message
                : 'The file target changed while waiting for permission classification.'
            )
          }
          const rationale = cachedVerdict.rationale?.trim()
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
        const denyReason = cachedVerdict.reason.trim()
        const rationale = cachedVerdict.rationale?.trim()
        const auditReason = rationale
          ? `classifier: ${denyReason} (${rationale})`
          : `classifier: ${denyReason}`
        classifierDenialCache?.set(requestKey, denyReason)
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
    }
  }

  let rawVerdict: PermissionClassificationVerdict | null
  try {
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
        attachPrefetchedClassifierContext(classificationRequest, prefetchedContext)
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
      if (!signal.aborted) {
        storeCachedClassifierVerdict(
          classifierVerdictCache,
          verdictCacheKey,
          rationale !== undefined ? { decision: 'allow', rationale } : { decision: 'allow' }
        )
      }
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
        storeCachedClassifierVerdict(
          classifierVerdictCache,
          verdictCacheKey,
          rationale !== undefined
            ? { decision: 'deny', reason: denyReason, rationale }
            : { decision: 'deny', reason: denyReason }
        )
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

export {
  evaluatePermissionClassifier,
  MAX_CLASSIFIER_VERDICT_CACHE_ENTRIES,
  type CachedClassifierVerdict,
  type ClassifierVerdictCache
}
