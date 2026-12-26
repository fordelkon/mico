import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import {
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_SPILL_BYTES,
  type DelegateTaskResult,
  type SubagentContextMode,
  type SubagentForkFallbackReason
} from '@mico/protocol/schemas'
import type { TurnObservations } from '../../context/observations'
import type { PatchTransactionResult } from '../isolation/patch-transaction'
import { mergeAggregatedUsage, toSubagentUsage, truncateUtf16Safe } from './fork-context'
import type {
  DelegateTaskToolOptions,
  MutableResumableWorkerSnapshot,
  ResumableWorkerSnapshot,
  WritableWorkerLoopOutcome
} from './types'
import { HANDLE_RE, type SubagentWorkerStore } from './worker-store'

interface FinalizeWorkerResultConfig {
  readonly workerId: string
  readonly roleId: string
  readonly parentToolCallId: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly effectiveOwnedPaths?: readonly string[]
  readonly effectiveVerifyCommand?: string
  readonly existingSnapshot?: ResumableWorkerSnapshot
  readonly workerObservations: TurnObservations
  readonly workerStore: SubagentWorkerStore
  readonly options: DelegateTaskToolOptions
  readonly loopOutcome: WritableWorkerLoopOutcome
  readonly patchResult?: PatchTransactionResult
}

interface FinalizedWorkerResult {
  readonly result: DelegateTaskResult
  readonly rawReportForHook?: string
}

function finalizeWorkerResult(config: FinalizeWorkerResultConfig): FinalizedWorkerResult {
  const {
    workerId,
    roleId,
    parentToolCallId,
    isResume,
    delegationDepth,
    effectiveContextMode,
    forkFallbackReason,
    forkPrefix,
    forkTools,
    forkSessionId,
    forkInputBudgetTokens,
    effectiveOwnedPaths,
    effectiveVerifyCommand,
    existingSnapshot,
    workerObservations,
    workerStore,
    options,
    loopOutcome,
    patchResult
  } = config

  const cumulativeUsage = existingSnapshot
    ? mergeAggregatedUsage(existingSnapshot.usage, loopOutcome.invocationUsage)
    : loopOutcome.invocationUsage
  const cumulativeSteps = (existingSnapshot?.stepsUsed ?? 0) + loopOutcome.invocationSteps

  if (loopOutcome.status === 'completed') {
    const finalReport = loopOutcome.finalReport ?? ''

    // Persist updated worker state into bounded session LRU for future resumption.
    const nowTs = Date.now()
    const snapshotToSave: MutableResumableWorkerSnapshot = {
      workerId,
      role: roleId,
      effectiveContextMode,
      forkPrefix,
      messages: structuredClone([...loopOutcome.latestWorkerHistory]),
      observations: workerObservations,
      usage: cumulativeUsage,
      stepsUsed: cumulativeSteps,
      delegationDepth,
      createdAt: existingSnapshot?.createdAt ?? nowTs,
      updatedAt: nowTs
    }
    if (forkTools !== undefined) snapshotToSave.forkTools = forkTools
    if (forkSessionId !== undefined) snapshotToSave.forkSessionId = forkSessionId
    if (forkInputBudgetTokens !== undefined) {
      snapshotToSave.forkInputBudgetTokens = forkInputBudgetTokens
    }
    if (effectiveOwnedPaths !== undefined) {
      snapshotToSave.ownedPaths = [...effectiveOwnedPaths]
    }
    if (effectiveVerifyCommand !== undefined) {
      snapshotToSave.verifyCommand = effectiveVerifyCommand
    }
    workerStore.set(snapshotToSave)

    // Waggle CAS artifactHandle spillover when output > 8 KiB.
    const reportBytes = Buffer.byteLength(finalReport, 'utf8')
    let summary = finalReport
    let artifactHandle: string | undefined

    if (reportBytes > SUBAGENT_SPILL_BYTES) {
      const candidateHandle =
        options.onSpillArtifact?.(finalReport, {
          workerId,
          role: roleId,
          byteLength: reportBytes
        }) ??
        options.parentObservations?.storeExternal(finalReport, {
          toolName: 'DelegateTask',
          toolCallId: parentToolCallId,
          kind: 'subagent_report'
        })
      if (candidateHandle !== undefined && HANDLE_RE.test(candidateHandle)) {
        artifactHandle = candidateHandle
        const preview = truncateUtf16Safe(finalReport, SUBAGENT_PREVIEW_CHARS).trimEnd()
        summary = `${preview}\n\n[Full subagent report (${reportBytes} bytes) spilled to CAS; call ReadToolResult with handle "${artifactHandle}" to inspect.]`
      } else {
        const preview = truncateUtf16Safe(finalReport, SUBAGENT_PREVIEW_CHARS).trimEnd()
        summary = `${preview}\n\n[Subagent report truncated from ${reportBytes} bytes.]`
      }
    }

    const result: DelegateTaskResult = {
      workerId,
      role: roleId,
      status: 'completed',
      summary,
      usage: toSubagentUsage(cumulativeUsage),
      stepsUsed: cumulativeSteps,
      delegationDepth,
      effectiveContextMode,
      resumed: isResume
    }
    if (artifactHandle !== undefined) result.artifactHandle = artifactHandle
    if (loopOutcome.structuredOutput !== undefined) {
      result.structuredOutput = loopOutcome.structuredOutput
    }
    if (forkFallbackReason !== undefined) result.forkFallbackReason = forkFallbackReason
    if (patchResult?.committed) {
      result.appliedFiles = [...patchResult.appliedFiles]
      result.patchCommitted = true
      result.patchRolledBack = false
    }
    return { result, rawReportForHook: finalReport }
  }

  const reason = loopOutcome.error ?? 'The subagent failed unexpectedly.'
  const result: DelegateTaskResult = {
    workerId,
    role: roleId,
    status: loopOutcome.status,
    summary: loopOutcome.finalReport ?? reason,
    usage: toSubagentUsage(cumulativeUsage),
    stepsUsed: cumulativeSteps,
    delegationDepth,
    effectiveContextMode,
    resumed: isResume,
    error: reason
  }
  if (forkFallbackReason !== undefined) result.forkFallbackReason = forkFallbackReason
  if (patchResult && !patchResult.committed) {
    result.patchCommitted = false
    result.patchRolledBack = patchResult.rolledBack
  }
  return { result }
}

export { finalizeWorkerResult }
