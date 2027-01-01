import { createHash } from 'node:crypto'

import type { ToolCall } from '@mico/agent-core'
import type { ApprovalMode } from '@mico/protocol'

import type { ToolInput, ToolOperation } from '../../../ports/tool-contract'
import { analyzeShellCommand } from '../../shell'
import { canonicalizeJson, computeToolInputSha256 } from '../approval-format'
import { resolveEffectiveBashSandbox } from '../permission-policy'
import { formatOperationSummary } from './prompt-builder'
import {
  type CachedClassifierVerdict,
  ClassifierCommandSchema,
  type ClassifierGateInput,
  type ClassifierVerdictCache
} from './types'

const MAX_CLASSIFIER_VERDICT_CACHE_ENTRIES = 256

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

export { buildClassifierVerdictCacheKey, getCachedClassifierVerdict, storeCachedClassifierVerdict }
