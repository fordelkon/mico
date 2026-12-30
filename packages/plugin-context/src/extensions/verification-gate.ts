import { resolve } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import {
  isTier0ProtectedRelativePath,
  resolveWorkspacePath,
  defineExtension,
  type Extension
} from '@mico/coding-agent/primitives'
import {
  computeAntiCheatIssueSignature,
  formatAntiCheatContinuationPrompt,
  scanAddedAntiCheatViolations,
  scanModifiedFilesForAntiCheat,
  type AntiCheatRule,
  type AntiCheatViolation
} from '../verification/anti-cheat'
import { findBrokenFileLineCitations } from '../verification/citation-check'
import {
  buildPassedVerificationReceipt,
  findMatchingExpectedChecks,
  hasSkippedTestsInOutput,
  hasTrailingNonVerificationSegment,
  listMissingExpectedCheckNames,
  recordExpectedChecksPass,
  type ExpectedVerificationCheck
} from '../verification/expected-checks'
import {
  captureLockedTestBaselineIfMatched,
  captureLockedTestBaselines,
  captureLockedTestHashes,
  findTamperedLockedTestFiles,
  refreshLockedTestBaselinesAfterIdle,
  type LockedTestBaseline
} from '../verification/locked-tests'
import {
  buildBudgetUrgencyNotice,
  clearReadDriftTracker,
  createReadDriftTrackerState,
  READ_ONLY_TOOLS,
  recordReadOnlyExploration,
  recordVerificationFailureStall,
  recordWorkingTreeOscillation,
  resetReadDriftTracker,
  type BudgetUrgencyMode,
  type ReadDriftTrackerState
} from '../verification/oscillation-detector'
import type { RuntimeVerdictReceipt, VerdictReceiptCheck } from '../verification/receipt'
import {
  captureModifiedFileHashes,
  capturePreEditBaselineIfAbsent,
  captureWorkspaceSnapshot,
  hashModifiedFilesState,
  hashTextContent,
  readBoundedTextFile,
  reconcileWorkspaceSnapshot,
  refreshBetweenTurnBaselines,
  resolveVerificationTreeSha,
  syncWorkspaceSnapshotEntry,
  type WorkspaceSnapshotState
} from '../verification/workspace-hash'
import { resolveSessionKey } from './session-key'
import { FilePathInputSchema, formatDisplayPath } from './tracked-path'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isReadOnlyVerificationCommand,
  isVerificationSuiteCommand,
  type VerificationShellAnalyzer
} from './verification-command'

const MAX_PERSISTED_SESSIONS = 64

const ApplyEditPlanFilesDetailsSchema = z.object({
  files: z.array(z.object({ filePath: z.string().min(1) }))
})

export {
  findBrokenFileLineCitations,
  scanAddedAntiCheatViolations,
  type AntiCheatRule,
  type AntiCheatViolation,
  type BudgetUrgencyMode,
  type ExpectedVerificationCheck,
  type RuntimeVerdictReceipt
}

export interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
  readonly verifyCitations?: boolean
  readonly detectAntiCheat?: boolean
  readonly maxAntiCheatBlocks?: number
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  /**
   * Controls how the one-shot time-budget wrap-up notice is phrased (`arXiv:2601.13206`):
   * `'numeric'` (default) reports approximate seconds remaining; `'qualitative'` emits a
   * qualitative urgency cue without exposing a raw countdown.
   */
  readonly urgencyMode?: BudgetUrgencyMode
  readonly stallRepeatThreshold?: number
  readonly detectOscillation?: boolean
  readonly readDriftThreshold?: number
  /** Reviewer-owned verification checks that must all pass on the same file tree. */
  readonly expectedChecks?: readonly ExpectedVerificationCheck[]
  /** Explicit paths or glob patterns of test files locked against modification. */
  readonly lockedTestPaths?: readonly string[]
  /** Glob patterns of test files locked against modification (alias of `lockedTestPaths`). */
  readonly lockedTestGlobs?: readonly string[]
  /** Maximum completion blocks emitted for locked-test tampering before fail-open handoff. */
  readonly maxLockedTestBlocks?: number
  /** Invoked with a SHA-256 sealed runtime receipt when verified completion succeeds. */
  readonly onReceipt?: (receipt: RuntimeVerdictReceipt) => void
  /** When true, clears session-scoped verification baselines at turn end (defaults to false). */
  readonly resetSessionStateOnTurnEnd?: boolean
  /**
   * Optional OS sandbox containment mode for `Bash`. When `'read-only'` and a `Bash` command
   * is statically classified read-only by `shellAnalyzer`, skips pre/post-command workspace
   * snapshot scans.
   */
  readonly sandboxMode?: 'read-only' | 'workspace-write' | 'full-access'
  /**
   * Optional shell analyzer (`@mico/coding-agent/primitives` `BashCommandAnalyzer` or
   * extended `VerificationShellAnalyzer`) for exact AST read-only, verification-suite, and
   * exit-code-masking analysis.
   */
  readonly shellAnalyzer?: VerificationShellAnalyzer
}

interface VerifyTurnState {
  cwd: string | null
  workspaceGeneration: number | undefined
  workspaceSnapshot: WorkspaceSnapshotState | null
  preEditBaselines: Map<string, string | null>
  modifiedFilePaths: Map<string, string>
  lastTurnEndHashes: Map<string, string | null>
  lastTurnEndLockedHashes: Map<string, string | null>
  dirtySinceLastVerify: boolean
  verifiedTreeSha: string | null
  lastPassingVerifyCommand: string | null
  passedExpectedChecks: Map<string, VerdictReceiptCheck>
  passedExpectedChecksTreeSha: string | null
  lockedTestBaselines: Map<string, LockedTestBaseline>
  lockedTestBlocks: number
  lastEmittedReceiptTreeSha: string | null
  unverifiedNudges: number
  antiCheatBlocks: number
  lastAntiCheatSignature: string | null
  specAuditSent: boolean
  citationAuditSent: boolean
  startedAtMs: number
  budgetWarned: boolean
  failureSignatureCounts: Map<string, number>
  failedTreeHashes: string[]
  oscillationWarned: boolean
  readDrift: ReadDriftTrackerState
}

function createInitialVerifyState(
  cwd: string | null = null,
  workspaceGeneration?: number
): VerifyTurnState {
  return {
    cwd,
    workspaceGeneration,
    workspaceSnapshot: null,
    preEditBaselines: new Map<string, string | null>(),
    modifiedFilePaths: new Map<string, string>(),
    lastTurnEndHashes: new Map<string, string | null>(),
    lastTurnEndLockedHashes: new Map<string, string | null>(),
    dirtySinceLastVerify: false,
    verifiedTreeSha: null,
    lastPassingVerifyCommand: null,
    passedExpectedChecks: new Map<string, VerdictReceiptCheck>(),
    passedExpectedChecksTreeSha: null,
    lockedTestBaselines: new Map<string, LockedTestBaseline>(),
    lockedTestBlocks: 0,
    lastEmittedReceiptTreeSha: null,
    unverifiedNudges: 0,
    antiCheatBlocks: 0,
    lastAntiCheatSignature: null,
    specAuditSent: false,
    citationAuditSent: false,
    startedAtMs: performance.now(),
    budgetWarned: false,
    failureSignatureCounts: new Map<string, number>(),
    failedTreeHashes: [],
    oscillationWarned: false,
    readDrift: createReadDriftTrackerState()
  }
}

function resetTurnLocalCounters(state: VerifyTurnState): void {
  state.unverifiedNudges = 0
  state.antiCheatBlocks = 0
  state.lockedTestBlocks = 0
  state.lastAntiCheatSignature = null
  state.specAuditSent = false
  state.citationAuditSent = false
  state.startedAtMs = performance.now()
  state.budgetWarned = false
  state.failureSignatureCounts.clear()
  state.failedTreeHashes = []
  state.oscillationWarned = false
  clearReadDriftTracker(state.readDrift)
}

function invalidateVerificationProgress(state: VerifyTurnState): void {
  state.dirtySinceLastVerify = true
  state.verifiedTreeSha = null
  state.passedExpectedChecks.clear()
  state.passedExpectedChecksTreeSha = null
}

function markVerificationPassed(
  state: VerifyTurnState,
  verifiedTreeSha: string | null,
  command: string
): void {
  state.dirtySinceLastVerify = false
  state.verifiedTreeSha = verifiedTreeSha
  state.lastPassingVerifyCommand = command
  state.failureSignatureCounts.clear()
  state.failedTreeHashes = []
  state.oscillationWarned = false
}

/**
 * Enforces SemaPLC's edit-voids-verdicts invariant per session with cross-turn persistence
 * (bounded LRU of 64 sessions), captures session-scoped pre-edit baselines (`redhand`) to gate
 * newly added multi-language anti-cheat and secret-leak regressions with `@shadcn/lint`-style
 * self-healing JSON errors, enforces optional reviewer-owned `expectedChecks` and
 * `lockedTestPaths`/`lockedTestGlobs` with SHA-256 sealed `RuntimeVerdictReceipt` emission,
 * rejects exit-code-masking piped commands, detects identical verification failure stalls,
 * cross-file working-tree oscillation cycles, low-novelty read-only exploration drift, and stale
 * `BriefCheck` file:line citations, and emits a single tail-appended time-budget wrap-up notice
 * when `budgetMs` nears exhaustion.
 */
export function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const verifyCitations = options.verifyCitations ?? false
  const detectAntiCheat = options.detectAntiCheat ?? true
  const maxAntiCheatBlocks = options.maxAntiCheatBlocks ?? 2
  const maxLockedTestBlocks = options.maxLockedTestBlocks ?? Math.max(maxAntiCheatBlocks, 2)
  const budgetMs = options.budgetMs
  const budgetWarnFraction = options.budgetWarnFraction ?? 0.72
  const urgencyMode: BudgetUrgencyMode = options.urgencyMode ?? 'numeric'
  const stallRepeatThreshold = options.stallRepeatThreshold ?? 2
  const detectOscillation = options.detectOscillation ?? true
  const readDriftThreshold = options.readDriftThreshold ?? 7
  const expectedChecks = options.expectedChecks ?? []
  const hasExpectedChecks = expectedChecks.length > 0
  const lockedTestPatterns = [
    ...(options.lockedTestPaths ?? []),
    ...(options.lockedTestGlobs ?? [])
  ]
  const onReceipt = options.onReceipt
  const resetSessionStateOnTurnEnd = options.resetSessionStateOnTurnEnd ?? false
  const sandboxMode = options.sandboxMode
  const shellAnalyzer = options.shellAnalyzer
  const retainBaselineContent = detectAntiCheat || verifyCitations

  const isKernelReadOnlyBashInput = (rawInput: JsonObject): boolean => {
    if (sandboxMode !== 'read-only') return false
    const parsed = BashCommandInputSchema.safeParse(rawInput)
    return parsed.success && isReadOnlyVerificationCommand(parsed.data.command, shellAnalyzer)
  }

  const stateBySession = new Map<string, VerifyTurnState>()

  const touchSessionState = (key: string, state: VerifyTurnState): void => {
    stateBySession.delete(key)
    stateBySession.set(key, state)
    while (stateBySession.size > MAX_PERSISTED_SESSIONS) {
      const oldestKey = stateBySession.keys().next().value
      if (oldestKey === undefined) break
      stateBySession.delete(oldestKey)
    }
  }

  const getState = (sessionId?: string): VerifyTurnState => {
    const key = resolveSessionKey(sessionId)
    let state = stateBySession.get(key)
    if (!state) state = createInitialVerifyState()
    touchSessionState(key, state)
    return state
  }

  return defineExtension({
    name: 'pre-completion-verification-gate',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        const existing = stateBySession.get(key)
        const sameWorkspace = existing !== undefined && existing.cwd === event.cwd
        const sameGeneration =
          existing !== undefined &&
          (event.workspaceGeneration === undefined ||
            existing.workspaceGeneration === undefined ||
            event.workspaceGeneration === existing.workspaceGeneration)

        if (resetSessionStateOnTurnEnd || !sameWorkspace || !sameGeneration) {
          const state = createInitialVerifyState(event.cwd, event.workspaceGeneration)
          touchSessionState(key, state)
          if (event.cwd && lockedTestPatterns.length > 0) {
            await captureLockedTestBaselines(
              event.cwd,
              lockedTestPatterns,
              state.lockedTestBaselines,
              resolveWorkspacePath
            )
          }
          return
        }

        resetTurnLocalCounters(existing)
        if (event.workspaceGeneration !== undefined) {
          existing.workspaceGeneration = event.workspaceGeneration
        }
        touchSessionState(key, existing)

        if (!event.cwd) return
        if (existing.workspaceSnapshot !== null) {
          const { freshSnapshot, releasedVerifiedPaths } = await refreshBetweenTurnBaselines({
            cwd: event.cwd,
            priorSnapshot: existing.workspaceSnapshot,
            preEditBaselines: existing.preEditBaselines,
            modifiedFilePaths: existing.modifiedFilePaths,
            lastTurnEndHashes: existing.lastTurnEndHashes,
            dirtySinceLastVerify: existing.dirtySinceLastVerify,
            resolvePath: resolveWorkspacePath,
            retainBaselineContent
          })
          if (releasedVerifiedPaths.length > 0) {
            for (const displayPath of releasedVerifiedPaths) {
              existing.modifiedFilePaths.delete(displayPath)
            }
            existing.verifiedTreeSha =
              existing.modifiedFilePaths.size > 0
                ? await resolveVerificationTreeSha(existing.modifiedFilePaths)
                : null
          }
          existing.workspaceSnapshot = freshSnapshot
        } else if (existing.modifiedFilePaths.size > 0) {
          const releasedVerifiedPaths: string[] = []
          for (const [displayPath, fullPath] of existing.modifiedFilePaths.entries()) {
            const currentText = await readBoundedTextFile(fullPath)
            const currentHash = currentText !== null ? hashTextContent(currentText) : null
            const priorHash = existing.lastTurnEndHashes.get(displayPath) ?? null
            if (currentHash !== priorHash) {
              if (currentText !== null) {
                existing.preEditBaselines.set(displayPath, currentText)
              } else {
                existing.preEditBaselines.delete(displayPath)
              }
              if (!existing.dirtySinceLastVerify) {
                releasedVerifiedPaths.push(displayPath)
              }
            }
          }
          if (releasedVerifiedPaths.length > 0) {
            for (const displayPath of releasedVerifiedPaths) {
              existing.modifiedFilePaths.delete(displayPath)
            }
            existing.verifiedTreeSha =
              existing.modifiedFilePaths.size > 0
                ? await resolveVerificationTreeSha(existing.modifiedFilePaths)
                : null
          }
        }
        if (lockedTestPatterns.length > 0) {
          await refreshLockedTestBaselinesAfterIdle(
            existing.lockedTestBaselines,
            existing.lastTurnEndLockedHashes
          )
          await captureLockedTestBaselines(
            event.cwd,
            lockedTestPatterns,
            existing.lockedTestBaselines,
            resolveWorkspacePath
          )
        }
      })

      api.onAfterTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        if (resetSessionStateOnTurnEnd) {
          stateBySession.delete(key)
          return
        }
        const state = stateBySession.get(key)
        if (!state) return
        await captureModifiedFileHashes(state.modifiedFilePaths, state.lastTurnEndHashes)
        await captureLockedTestHashes(state.lockedTestBaselines, state.lastTurnEndLockedHashes)
      })

      api.onToolCall(async (event) => {
        const state = getState(event.sessionId)
        if (
          event.toolName === 'Bash' ||
          event.toolName === 'ApplyEditPlan' ||
          event.toolName === 'RunCode'
        ) {
          if (event.toolName === 'Bash' && isKernelReadOnlyBashInput(event.input)) {
            return { action: 'allow' }
          }
          if (state.workspaceSnapshot === null) {
            state.workspaceSnapshot = await captureWorkspaceSnapshot(
              event.cwd,
              resolveWorkspacePath,
              {
                preEditBaselines: state.preEditBaselines,
                retainBaselineContent
              }
            )
          }
          if (lockedTestPatterns.length > 0 && state.lockedTestBaselines.size === 0) {
            await captureLockedTestBaselines(
              event.cwd,
              lockedTestPatterns,
              state.lockedTestBaselines,
              resolveWorkspacePath
            )
          }
          return { action: 'allow' }
        }
        if (event.toolName !== 'Edit' && event.toolName !== 'Write') return { action: 'allow' }
        const parsed = FilePathInputSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        let resolvedTarget
        try {
          resolvedTarget = await resolveWorkspacePath(event.cwd, parsed.data.file_path, {
            allowMissing: true
          })
        } catch {
          return { action: 'allow' }
        }
        const displayPath = formatDisplayPath(event.cwd, resolvedTarget.path)
        if (
          resolvedTarget.isHardLocked ||
          resolvedTarget.isSensitiveCredential ||
          isTier0ProtectedRelativePath(displayPath)
        ) {
          return { action: 'allow' }
        }
        await capturePreEditBaselineIfAbsent(
          resolvedTarget.path,
          displayPath,
          state.preEditBaselines
        )
        await captureLockedTestBaselineIfMatched(
          resolvedTarget.path,
          displayPath,
          lockedTestPatterns,
          state.lockedTestBaselines
        )
        return { action: 'allow' }
      })

      api.onToolResult(async (event) => {
        const state = getState(event.sessionId)
        const notices: string[] = []

        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            const displayPath = formatDisplayPath(event.cwd, parsed.data.file_path)
            const fullPath = resolve(event.cwd, parsed.data.file_path)
            state.modifiedFilePaths.set(displayPath, fullPath)
            await syncWorkspaceSnapshotEntry(
              state.workspaceSnapshot,
              state.preEditBaselines,
              event.cwd,
              displayPath,
              fullPath,
              resolveWorkspacePath
            )
          }
          invalidateVerificationProgress(state)
          resetReadDriftTracker(state.readDrift)
        } else if (!event.isError && event.toolName === 'ApplyEditPlan') {
          const parsedFiles = ApplyEditPlanFilesDetailsSchema.safeParse(event.details)
          if (parsedFiles.success && parsedFiles.data.files.length > 0) {
            for (const entry of parsedFiles.data.files) {
              const displayPath = formatDisplayPath(event.cwd, entry.filePath)
              const fullPath = resolve(event.cwd, entry.filePath)
              if (!state.preEditBaselines.has(displayPath)) {
                const snapEntry = state.workspaceSnapshot?.entries.get(displayPath)
                state.preEditBaselines.set(displayPath, snapEntry?.baselineContent ?? null)
              }
              state.modifiedFilePaths.set(displayPath, fullPath)
              await syncWorkspaceSnapshotEntry(
                state.workspaceSnapshot,
                state.preEditBaselines,
                event.cwd,
                displayPath,
                fullPath,
                resolveWorkspacePath
              )
            }
          } else if (state.workspaceSnapshot !== null) {
            const reconciled = await reconcileWorkspaceSnapshot({
              snapshot: state.workspaceSnapshot,
              preEditBaselines: state.preEditBaselines,
              modifiedFilePaths: state.modifiedFilePaths,
              cwd: event.cwd,
              resolvePath: resolveWorkspacePath,
              retainBaselineContent
            })
            state.workspaceSnapshot = reconciled.snapshot
          }
          invalidateVerificationProgress(state)
          resetReadDriftTracker(state.readDrift)
        } else if (event.toolName === 'Bash') {
          if (!event.isError) resetReadDriftTracker(state.readDrift)
          const parsed = BashCommandInputSchema.safeParse(event.input)
          const command = parsed.success ? parsed.data.command : ''
          const matchedExpected = hasExpectedChecks
            ? findMatchingExpectedChecks(command, expectedChecks)
            : []
          const isVerifyCmd =
            (parsed.success && isVerificationSuiteCommand(command, shellAnalyzer)) ||
            matchedExpected.length > 0
          const skipReadOnlyReconcile =
            sandboxMode === 'read-only' &&
            parsed.success &&
            isReadOnlyVerificationCommand(command, shellAnalyzer)
          let bashChangedPaths: string[] = []
          if (!skipReadOnlyReconcile) {
            // Always rescan workspace after Bash (even on errors) to close shell file-edit bypasses.
            const reconciled = await reconcileWorkspaceSnapshot({
              snapshot: state.workspaceSnapshot,
              preEditBaselines: state.preEditBaselines,
              modifiedFilePaths: state.modifiedFilePaths,
              cwd: event.cwd,
              resolvePath: resolveWorkspacePath,
              retainBaselineContent
            })
            state.workspaceSnapshot = reconciled.snapshot
            bashChangedPaths = reconciled.changedPaths
          }

          if (!isVerifyCmd) {
            if (bashChangedPaths.length > 0) invalidateVerificationProgress(state)
          } else if (!event.isError) {
            if (hasMaskedExitCode(command, shellAnalyzer)) {
              notices.push(
                "[Verification warning: piped or masked command can hide test failures. Run the test command alone (no pipes, no trailing '; echo' or '&& echo', no '|| true') so its exit code is authoritative.]"
              )
            } else if (
              bashChangedPaths.length > 0 &&
              hasTrailingNonVerificationSegment(command, expectedChecks, (segment) =>
                isVerificationSuiteCommand(segment, shellAnalyzer)
              )
            ) {
              invalidateVerificationProgress(state)
              notices.push(
                '[Verification warning: workspace files changed in a compound command after verification ran. Re-run the verification suite cleanly on the final tree.]'
              )
            } else if (hasExpectedChecks) {
              if (bashChangedPaths.length > 0) invalidateVerificationProgress(state)
              if (matchedExpected.length > 0) {
                if (hasSkippedTestsInOutput(event.output)) {
                  const checkNames = matchedExpected.map((check) => check.name).join(', ')
                  notices.push(
                    `[Verification warning: check ${checkNames} reported skipped tests; skipped tests cannot satisfy required verification checks.]`
                  )
                } else {
                  const currentTreeSha = await resolveVerificationTreeSha(state.modifiedFilePaths)
                  const progress = recordExpectedChecksPass({
                    expectedChecks,
                    matchedExpected,
                    passedExpectedChecks: state.passedExpectedChecks,
                    priorTreeSha: state.passedExpectedChecksTreeSha,
                    currentTreeSha,
                    command
                  })
                  state.passedExpectedChecksTreeSha = progress.nextTreeSha
                  if (progress.allPassed) {
                    markVerificationPassed(state, currentTreeSha, command)
                  } else {
                    state.dirtySinceLastVerify = true
                    state.verifiedTreeSha = null
                  }
                }
              }
            } else {
              const verifiedTreeSha = await resolveVerificationTreeSha(state.modifiedFilePaths)
              markVerificationPassed(state, verifiedTreeSha, command)
            }
          } else {
            state.verifiedTreeSha = null
            if (bashChangedPaths.length > 0) invalidateVerificationProgress(state)
            const stallNotice = recordVerificationFailureStall(
              state.failureSignatureCounts,
              event.output,
              stallRepeatThreshold
            )
            if (stallNotice !== null) notices.push(stallNotice)
            if (detectOscillation && state.modifiedFilePaths.size > 0) {
              const treeHash = await hashModifiedFilesState(state.modifiedFilePaths)
              const oscillation = recordWorkingTreeOscillation(
                state.failedTreeHashes,
                treeHash,
                state.oscillationWarned
              )
              state.oscillationWarned = oscillation.warned
              if (oscillation.notice !== null) notices.push(oscillation.notice)
            }
          }
        } else if (READ_ONLY_TOOLS.has(event.toolName)) {
          const driftNotice = recordReadOnlyExploration(
            state.readDrift,
            event.toolName,
            event.input,
            event.cwd,
            readDriftThreshold
          )
          if (driftNotice !== null) notices.push(driftNotice)
        }

        if (budgetMs !== undefined && !state.budgetWarned) {
          const budgetNotice = buildBudgetUrgencyNotice(
            performance.now() - state.startedAtMs,
            budgetMs,
            budgetWarnFraction,
            urgencyMode
          )
          if (budgetNotice !== null) {
            state.budgetWarned = true
            notices.push(budgetNotice)
          }
        }

        return notices.length > 0
          ? { output: `${event.output}\n\n${notices.join('\n')}` }
          : undefined
      })

      api.onAfterModelStep(async (event) => {
        // Only intercept when the agent is attempting to finish (no tool calls in this step).
        if (event.step.toolResults.length > 0) return
        const state = getState(event.sessionId)
        const effectiveCwd = event.cwd ?? state.cwd

        if (effectiveCwd && state.workspaceSnapshot !== null) {
          const reconciled = await reconcileWorkspaceSnapshot({
            snapshot: state.workspaceSnapshot,
            preEditBaselines: state.preEditBaselines,
            modifiedFilePaths: state.modifiedFilePaths,
            cwd: effectiveCwd,
            resolvePath: resolveWorkspacePath,
            retainBaselineContent
          })
          state.workspaceSnapshot = reconciled.snapshot
          if (reconciled.changedPaths.length > 0) invalidateVerificationProgress(state)
        }

        const currentTreeSha =
          state.modifiedFilePaths.size > 0
            ? await resolveVerificationTreeSha(state.modifiedFilePaths)
            : null

        if (
          state.modifiedFilePaths.size > 0 &&
          !state.dirtySinceLastVerify &&
          state.verifiedTreeSha !== null &&
          currentTreeSha !== state.verifiedTreeSha
        ) {
          invalidateVerificationProgress(state)
        }

        const tamperedLockedFiles = await findTamperedLockedTestFiles(state.lockedTestBaselines)
        if (tamperedLockedFiles.length > 0 && state.lockedTestBlocks < maxLockedTestBlocks) {
          state.lockedTestBlocks += 1
          return {
            action: 'continue',
            continuationPrompt: `Verification gate blocked completion: locked test file modified (${tamperedLockedFiles.join(', ')}). Restore the locked test file(s) to their original baseline without modifying test expectations, fix the implementation instead, and re-run verification.`
          }
        }

        if (state.modifiedFilePaths.size > 0) {
          if (detectAntiCheat && state.antiCheatBlocks < maxAntiCheatBlocks) {
            const violations = await scanModifiedFilesForAntiCheat(
              state.modifiedFilePaths,
              state.preEditBaselines
            )
            if (violations.length > 0) {
              const issueSignature = computeAntiCheatIssueSignature(violations)
              const repeatedSameIssues =
                state.lastAntiCheatSignature !== null &&
                state.lastAntiCheatSignature === issueSignature
              state.lastAntiCheatSignature = issueSignature
              state.antiCheatBlocks += 1
              return {
                action: 'continue',
                continuationPrompt: formatAntiCheatContinuationPrompt({
                  violations,
                  attempt: state.antiCheatBlocks,
                  maxAttempts: maxAntiCheatBlocks,
                  repeatedSameIssues,
                  issueSignature
                })
              }
            }
            state.lastAntiCheatSignature = null
          }

          const fileList = [...state.modifiedFilePaths.keys()].sort().join(', ')
          if (state.dirtySinceLastVerify && state.unverifiedNudges < maxUnverifiedNudges) {
            state.unverifiedNudges += 1
            if (hasExpectedChecks) {
              const missingChecks = listMissingExpectedCheckNames(
                expectedChecks,
                state.passedExpectedChecks
              )
              return {
                action: 'continue',
                continuationPrompt: `You modified ${fileList}, and required verification check(s) have not all passed on the current file tree: ${missingChecks.join(', ')}. Run each required check directly (unmasked, without skipped tests) and confirm all pass before concluding.`
              }
            }
            return {
              action: 'continue',
              continuationPrompt: `You modified ${fileList} without running a passing test/verification command since the last edit. Run the workspace test suite directly (without piping away its exit code) and confirm it passes before concluding.`
            }
          }

          if (requireSpecAudit && !state.specAuditSent) {
            state.specAuditSent = true
            return {
              action: 'continue',
              continuationPrompt: `Before concluding, carefully audit your changes in ${fileList} against EVERY requirement and edge case in the user's request—not just the existing visible tests. Run a targeted verification command without modifying existing test files; fix any gap you uncover and re-run the test suite.`
            }
          }
        }

        if (verifyCitations && effectiveCwd && !state.citationAuditSent) {
          const assistantText = event.step.assistant.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          const brokenCitations = await findBrokenFileLineCitations(
            assistantText,
            effectiveCwd,
            state.preEditBaselines
          )
          if (brokenCitations.length > 0) {
            state.citationAuditSent = true
            return {
              action: 'continue',
              continuationPrompt: `Your response contains ungrounded file:line citation(s): ${brokenCitations.join(', ')}. Verify the exact file paths and line numbers with Read before reporting final findings.`
            }
          }
        }

        if (
          onReceipt &&
          tamperedLockedFiles.length === 0 &&
          !state.dirtySinceLastVerify &&
          state.verifiedTreeSha !== null &&
          currentTreeSha !== null &&
          currentTreeSha === state.verifiedTreeSha &&
          state.lastEmittedReceiptTreeSha !== currentTreeSha
        ) {
          const receipt = buildPassedVerificationReceipt({
            scenarioId: resolveSessionKey(event.sessionId),
            expectedChecks,
            passedExpectedChecks: state.passedExpectedChecks,
            lastPassingVerifyCommand: state.lastPassingVerifyCommand,
            currentTreeSha,
            verifiedTreeSha: state.verifiedTreeSha
          })
          state.lastEmittedReceiptTreeSha = currentTreeSha
          onReceipt(receipt)
        }

        return undefined
      })
    }
  })
}
