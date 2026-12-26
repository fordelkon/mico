import { resolve } from 'node:path'
import { emptyAggregatedUsage } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { PermissionMode, SubagentProfile } from '@mico/protocol/schemas'
import { createBashTool } from '../../tools/bash-tool'
import { registerTool, ToolValidationError, type RegisteredAgentTool } from '../../tools/contract'
import type { ToolInterceptors } from '../../tools/execution/interceptors'
import { composeRegistryInterceptors, type ToolRegistry } from '../../tools/registry'
import { createFileLeaseInterceptor, type FileLeaseRegistry } from '../isolation/file-leases'
import {
  executePatchTransaction,
  type ExecutePatchTransactionInput,
  type PatchTransactionResult
} from '../isolation/patch-transaction'
import {
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  type WorktreeLease
} from '../isolation/worktree-pool'
import type {
  DelegateTaskToolOptions,
  WritableWorkerExecutionRequest,
  WritableWorkerLoopOutcome
} from './types'
import { SubagentWorkerError } from './worker-store'

interface ExecuteWritableWorkerConfig {
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly mainCwd: string
  readonly allowedTools: readonly string[]
  readonly effectivePermissionMode: PermissionMode
  readonly effectiveOwnedPaths?: readonly string[]
  readonly effectiveVerifyCommand?: string
  readonly delegationDepth: number
  readonly messages: readonly ChatProviderMessage[]
  readonly options: DelegateTaskToolOptions
  readonly fileLeases: FileLeaseRegistry
  readonly signal: AbortSignal
  readonly parentSignal: AbortSignal
  readonly timeoutController: AbortController
  readonly buildChildRegistry: (
    cwdOverride?: string,
    extraInterceptors?: ToolInterceptors,
    toolOverrides?: readonly RegisteredAgentTool[]
  ) => ToolRegistry
  readonly runWorkerLoop: (baseChildRegistry: ToolRegistry) => Promise<WritableWorkerLoopOutcome>
}

interface ExecutedWritableWorker {
  readonly outcome: WritableWorkerLoopOutcome
  readonly patchResult?: PatchTransactionResult
}

async function executeWritableWorker(
  config: ExecuteWritableWorkerConfig
): Promise<ExecutedWritableWorker> {
  const {
    workerId,
    profile,
    parentToolCallId,
    mainCwd,
    allowedTools,
    effectivePermissionMode,
    effectiveOwnedPaths,
    effectiveVerifyCommand,
    delegationDepth,
    messages,
    options,
    fileLeases,
    signal,
    parentSignal,
    timeoutController,
    buildChildRegistry,
    runWorkerLoop
  } = config

  if (options.runWritableWorker) {
    const writableRequest: WritableWorkerExecutionRequest = {
      workerId,
      role: profile.id,
      parentToolCallId,
      mainCwd,
      profile,
      allowedTools,
      permissionMode: effectivePermissionMode,
      ownedPaths: effectiveOwnedPaths ?? [],
      verifyCommand: effectiveVerifyCommand,
      delegationDepth,
      signal,
      runInWorktree: async ({ worktreePath, interceptors, childRegistry }) => {
        const trimmedWorktree = worktreePath.trim()
        if (!trimmedWorktree || resolve(trimmedWorktree) === resolve(mainCwd)) {
          throw new SubagentWorkerError(
            `Refusing to execute writable subagent "${profile.id}" against shared main workspace "${mainCwd}".`
          )
        }
        const baseChildRegistry = childRegistry ?? buildChildRegistry(trimmedWorktree, interceptors)
        if (resolve(baseChildRegistry.cwd) === resolve(mainCwd)) {
          throw new SubagentWorkerError(
            `Refusing to execute writable subagent "${profile.id}" because child registry cwd matches main workspace "${mainCwd}".`
          )
        }
        return runWorkerLoop(baseChildRegistry)
      }
    }
    try {
      const writableExecution = await options.runWritableWorker(writableRequest)
      return { outcome: writableExecution.outcome, patchResult: writableExecution.patchResult }
    } catch (error) {
      if (parentSignal.aborted) {
        parentSignal.throwIfAborted()
      }
      const reason =
        error instanceof Error
          ? error.message
          : `Writable subagent "${profile.id}" failed during isolated worktree execution.`
      return {
        outcome: {
          status: timeoutController.signal.aborted ? 'timeout' : 'failed',
          error: reason,
          latestWorkerHistory: messages,
          invocationSteps: 0,
          invocationUsage: emptyAggregatedUsage()
        }
      }
    }
  }

  if (!options.worktreePool) {
    throw new ToolValidationError(
      `Writable subagent role "${profile.id}" requires isolated worktree execution.`
    )
  }

  let acquiredFileLeases = false
  let worktreeLease: WorktreeLease | undefined
  let shouldCleanupWorktree = true

  try {
    const leaseResult = fileLeases.tryAcquire(workerId, effectiveOwnedPaths ?? [])
    if (!leaseResult.acquired) {
      return {
        outcome: {
          status: 'failed',
          error: leaseResult.reason,
          latestWorkerHistory: messages,
          invocationSteps: 0,
          invocationUsage: emptyAggregatedUsage()
        }
      }
    }
    acquiredFileLeases = true

    let acquireFailureReason: string | undefined
    try {
      worktreeLease = await options.worktreePool.acquire(workerId)
    } catch (error) {
      if (parentSignal.aborted) {
        parentSignal.throwIfAborted()
      }
      acquireFailureReason =
        error instanceof Error
          ? `Worktree isolation failed for writable subagent "${profile.id}": ${error.message}. Refusing to run against shared main workspace.`
          : `Worktree isolation failed for writable subagent "${profile.id}". Refusing to run against shared main workspace.`
    }

    if (!worktreeLease) {
      return {
        outcome: {
          status: 'failed',
          error:
            acquireFailureReason ??
            `Worktree isolation failed for writable subagent "${profile.id}". Refusing to run against shared main workspace.`,
          latestWorkerHistory: messages,
          invocationSteps: 0,
          invocationUsage: emptyAggregatedUsage()
        }
      }
    }

    if (resolve(worktreeLease.worktreePath) === resolve(worktreeLease.mainCwd)) {
      return {
        outcome: {
          status: 'failed',
          error: `Refusing to execute writable subagent "${profile.id}" because acquired worktree path matches main workspace.`,
          latestWorkerHistory: messages,
          invocationSteps: 0,
          invocationUsage: emptyAggregatedUsage()
        }
      }
    }

    signal.throwIfAborted()
    const writableGuards = composeRegistryInterceptors(
      createFileLeaseInterceptor(fileLeases, workerId, worktreeLease.worktreePath),
      createBulkheadGuardInterceptor()
    )
    const worktreeToolOverrides: RegisteredAgentTool[] = []
    if (allowedTools.includes('Bash')) {
      const workerBashOps = createWorktreeWorkerBashOperations(
        worktreeLease.worktreePath,
        options.worktreeBash
      )
      worktreeToolOverrides.push(registerTool(createBashTool({ operations: workerBashOps })))
    }
    const baseChildRegistry = buildChildRegistry(
      worktreeLease.worktreePath,
      writableGuards,
      worktreeToolOverrides.length > 0 ? worktreeToolOverrides : undefined
    )
    if (resolve(baseChildRegistry.cwd) === resolve(worktreeLease.mainCwd)) {
      return {
        outcome: {
          status: 'failed',
          error: `Refusing to execute writable subagent "${profile.id}" because child registry cwd matches main workspace.`,
          latestWorkerHistory: messages,
          invocationSteps: 0,
          invocationUsage: emptyAggregatedUsage()
        }
      }
    }

    let loopOutcome = await runWorkerLoop(baseChildRegistry)
    let patchResult: PatchTransactionResult | undefined
    if (loopOutcome.status === 'completed') {
      parentSignal.throwIfAborted()
      const patchInput: ExecutePatchTransactionInput = {
        mainCwd: worktreeLease.mainCwd,
        worktreePath: worktreeLease.worktreePath,
        baseFileHashes: worktreeLease.baseFileHashes,
        ownedPaths: effectiveOwnedPaths,
        verifyCommand: effectiveVerifyCommand,
        verifyTimeoutMs: options.patchTransaction?.verifyTimeoutMs,
        verifySandboxMode: options.patchTransaction?.verifySandboxMode,
        verifySandboxFailClosed: options.patchTransaction?.verifySandboxFailClosed,
        verifyDenyNetwork: options.patchTransaction?.verifyDenyNetwork,
        gitExecutable: options.patchTransaction?.gitExecutable,
        runVerifyCommand: options.patchTransaction?.runVerifyCommand,
        scenarioId: `delegate-task:${profile.id}:${workerId}`
      }
      patchResult = await executePatchTransaction(patchInput)
      if (parentSignal.aborted) {
        parentSignal.throwIfAborted()
      }
      if (!patchResult.committed) {
        if (options.patchTransaction?.preserveWorktreeOnPatchFailure === true) {
          shouldCleanupWorktree = false
        }
        loopOutcome = {
          status: 'failed',
          error: patchResult.reason,
          finalReport: patchResult.reason,
          latestWorkerHistory: loopOutcome.latestWorkerHistory,
          invocationSteps: loopOutcome.invocationSteps,
          invocationUsage: loopOutcome.invocationUsage
        }
      }
    }

    return { outcome: loopOutcome, patchResult }
  } finally {
    if (acquiredFileLeases) {
      fileLeases.release(workerId)
    }
    if (worktreeLease && (shouldCleanupWorktree || parentSignal.aborted)) {
      await options.worktreePool.cleanup(workerId).catch(() => {})
    }
  }
}

export { executeWritableWorker }
