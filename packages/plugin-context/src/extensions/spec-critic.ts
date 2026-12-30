import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart
} from '@mico/agent-core'
import {
  isProviderFinish,
  type ChatProvider,
  type ProviderUsage,
  type ThinkingSelection
} from '@mico/ai-providers'
import {
  defineExtension,
  type Extension,
  generateWindowedDiff,
  isTier0ProtectedRelativePath,
  resolveWorkspacePath
} from '@mico/coding-agent/primitives'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand,
  type VerificationShellAnalyzer
} from './verification-command'
import { resolveSessionKey } from './session-key'
import { FilePathInputSchema, formatDisplayPath } from './tracked-path'
import * as z from 'zod'

const SpecCriticResponseSchema = z.object({
  verdict: z.enum(['PASS', 'GAP']),
  gaps: z
    .array(
      z.object({
        requirement: z.string().min(1),
        file: z.string().min(1),
        defect: z.string().min(1)
      })
    )
    .default([])
})

export interface SpecCriticOptions {
  readonly provider?: ChatProvider
  /** Optional independent heterogeneous model for critique (falls back to `provider`). */
  readonly criticProvider?: ChatProvider
  readonly resolveProvider?: (sessionId: string) => ChatProvider | undefined
  readonly thinkingEffort?: ThinkingSelection
  readonly preferDiff?: boolean
  /** Extract numbered/bulleted prompt clauses and challenge zero-diff-coverage omissions (default `true`). */
  readonly challengeOmissions?: boolean
  /** Upper bound on critic invocations per turn to prevent infinite audit loops (default `2`). */
  readonly maxAuditsPerTurn?: number
  readonly budgetMs?: number
  readonly maxSteps?: number
  readonly minRemainingBudgetFraction?: number
  readonly minRemainingSteps?: number
  /** @deprecated Superseded by deterministic `lastCritiquedTreeSha` deduplication and `maxAuditsPerTurn`. */
  readonly maxPriorVerifyPasses?: number
  readonly maxCodeChars?: number
  readonly criticTimeoutMs?: number
  readonly telemetry?: TelemetryContext
  readonly resolveTelemetry?: (sessionId: string) => TelemetryContext | undefined
  /** Optional shell command analyzer used to classify verification commands. */
  readonly shellAnalyzer?: VerificationShellAnalyzer
}

type CriticTurnState = {
  promptText: string
  cwd: string | null
  startedAtMs: number
  stepCount: number
  baselineContents: Map<string, string | null>
  modifiedFiles: Map<string, string>
  dirtySinceLastVerify: boolean
  lastVerifyPassed: boolean
  verifiedTreeSha: string | null
  lastVerifyCommand: string | null
  auditCount: number
  lastCritiquedTreeSha: string | null
}

function parseSpecCriticOutput(text: string): z.infer<typeof SpecCriticResponseSchema> | null {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  try {
    const parsed = SpecCriticResponseSchema.safeParse(
      JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function readModifiedFilesForCritic(
  modifiedFiles: ReadonlyMap<string, string>,
  baselineContents: ReadonlyMap<string, string | null>,
  maxCodeChars: number,
  preferDiff: boolean
): Promise<string> {
  const entries = [...modifiedFiles.entries()].sort((left, right) =>
    left[0].localeCompare(right[0])
  )
  const blocks: string[] = []
  let used = 0

  for (const [displayPath, fullPath] of entries) {
    let content: string
    try {
      content = await readFile(fullPath, 'utf8')
    } catch {
      continue
    }
    let header = `=== ${displayPath} ===\n`
    let renderedContent = content
    if (preferDiff && baselineContents.has(displayPath)) {
      const baseline = baselineContents.get(displayPath)
      if (baseline !== undefined && baseline !== null) {
        const windowed = generateWindowedDiff(
          baseline.replaceAll('\r\n', '\n'),
          content.replaceAll('\r\n', '\n'),
          5
        )
        if (!windowed.diff) continue
        if (windowed.diff.length < content.length * 0.85) {
          header = `=== ${displayPath} (unified diff, +${windowed.addedLines}/-${windowed.removedLines}) ===\n`
          renderedContent = windowed.diff
        }
      } else if (baseline === null) {
        header = `=== ${displayPath} (new file) ===\n`
      }
    }
    const remaining = maxCodeChars - used - header.length - 4
    if (remaining <= 64) break
    const body =
      renderedContent.length <= remaining
        ? renderedContent
        : `${renderedContent.slice(0, remaining - 16)}\n[...truncated]`
    const block = `${header}${body}`
    blocks.push(block)
    used += block.length + 2
  }
  return blocks.join('\n\n')
}

const DEFAULT_MAX_AUDITS_PER_TURN = 2
const MAX_EXTRACTED_REQUIREMENTS = 20
const MAX_REQUIREMENT_CHARS = 240
const FENCE_LINE_RE = /^\s*(?:```|~~~)/
const REQUIREMENT_ITEM_RE = /^\s*(?:\(\d+\)|\d+[.)]|[-*•])\s+(.+)$/

function extractPromptRequirements(promptText: string): string[] {
  const lines = promptText.replaceAll('\r\n', '\n').split('\n')
  const items: string[] = []
  const seen = new Set<string>()
  let inCodeFence = false
  let currentItem: string | null = null

  const flushCurrent = (): void => {
    if (!currentItem) return
    const normalized = currentItem.replace(/\s+/g, ' ').trim()
    currentItem = null
    if (normalized.length < 4 || seen.has(normalized)) return
    seen.add(normalized)
    items.push(
      normalized.length <= MAX_REQUIREMENT_CHARS
        ? normalized
        : `${normalized.slice(0, MAX_REQUIREMENT_CHARS - 3)}...`
    )
  }

  for (const rawLine of lines) {
    if (FENCE_LINE_RE.test(rawLine)) {
      flushCurrent()
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue

    const itemMatch = REQUIREMENT_ITEM_RE.exec(rawLine)
    if (itemMatch) {
      flushCurrent()
      if (items.length >= MAX_EXTRACTED_REQUIREMENTS) break
      currentItem = itemMatch[1].trim()
      continue
    }

    if (currentItem !== null && /^\s+\S/.test(rawLine)) {
      currentItem = `${currentItem} ${rawLine.trim()}`
      continue
    }

    flushCurrent()
  }
  flushCurrent()

  return items
}

async function hashModifiedFiles(
  modifiedFiles: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFiles.size === 0) return null
  const entries = [...modifiedFiles.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    hash.update(String(Buffer.byteLength(displayPath)))
    hash.update('\0')
    hash.update(displayPath)
    hash.update('\0')
    try {
      const content = await readFile(fullPath, 'utf8')
      hash.update(String(Buffer.byteLength(content)))
      hash.update('\0')
      hash.update(content)
      hash.update('\0')
    } catch {
      hash.update('<MISSING>\0')
    }
  }
  return hash.digest('hex')
}

const SPEC_CRITIC_SYSTEM_PROMPT_BASE = [
  'You are an independent, strictly factual code specification auditor. Be concise and output JSON immediately.',
  'Compare the modified source diffs/files against EVERY numbered requirement and edge case stated in the user task.',
  'Specifically trace concrete code bugs visible in the implementation: floating-point precision drift across repeated fractional increments, exact boundary inequalities (<= vs <), empty-input edge cases, line-ending and EOF newline preservation, missing error throws or wrong error classes, escaping/quoting bugs, cycle or missing-reference detection, prototype key hazards, and deterministic ordering.',
  'Do NOT report style preferences, comments, or speculative concerns not grounded in the task specification.',
  'Respond with ONLY valid JSON matching:',
  '{"verdict":"PASS","gaps":[]}',
  'or:',
  '{"verdict":"GAP","gaps":[{"requirement":"short req ref","file":"path","defect":"exact code defect and minimal fix"}]}'
]

function buildSpecCriticSystemPrompt(challengeOmissions: boolean): string {
  if (!challengeOmissions) return SPEC_CRITIC_SYSTEM_PROMPT_BASE.join('\n')
  return [
    ...SPEC_CRITIC_SYSTEM_PROMPT_BASE.slice(0, 2),
    'Act as a consensus challenger: explicitly check every numbered or bulleted requirement in the task for concrete code coverage in the diffs, and report any requirement with zero diff coverage or omitted behavior as a GAP.',
    ...SPEC_CRITIC_SYSTEM_PROMPT_BASE.slice(2)
  ].join('\n')
}

/**
 * Budget-gated, tool-free L3 Diff-First Critic (`arXiv:2610.34577`, VeriHarness Consensus
 * Challenger `arXiv:2610.00972`, deterministic-first gate). Supports an independent
 * heterogeneous `criticProvider`, deduplicates audits by deterministic modified-file tree
 * SHA-256 (`lastCritiquedTreeSha`) with a per-turn quota (`maxAuditsPerTurn`), never runs
 * over unverified or failing edits, and fails open on error/timeout.
 */
export function createSpecCriticExtension(options: SpecCriticOptions): Extension {
  const minRemainingBudgetFraction = options.minRemainingBudgetFraction ?? 0.45
  const minRemainingSteps = options.minRemainingSteps ?? 3
  const maxAuditsPerTurn = Math.max(
    0,
    Math.floor(options.maxAuditsPerTurn ?? DEFAULT_MAX_AUDITS_PER_TURN)
  )
  const challengeOmissions = options.challengeOmissions ?? true
  const maxCodeChars = options.maxCodeChars ?? 14_000
  const criticTimeoutMs = options.criticTimeoutMs ?? 25_000
  const thinkingEffort = options.thinkingEffort ?? 'low'
  const preferDiff = options.preferDiff ?? true
  const shellAnalyzer = options.shellAnalyzer
  const systemPrompt = buildSpecCriticSystemPrompt(challengeOmissions)
  const stateBySession = new Map<string, CriticTurnState>()

  return defineExtension({
    name: 'l3-spec-critic',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), {
          promptText: event.promptText,
          cwd: event.cwd,
          startedAtMs: performance.now(),
          stepCount: 0,
          baselineContents: new Map<string, string | null>(),
          modifiedFiles: new Map<string, string>(),
          dirtySinceLastVerify: false,
          lastVerifyPassed: false,
          verifiedTreeSha: null,
          lastVerifyCommand: null,
          auditCount: 0,
          lastCritiquedTreeSha: null
        })
      })

      api.onBeforeModelStep((event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (state) state.stepCount = event.step
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolCall(async (event) => {
        if (event.toolName !== 'Edit' && event.toolName !== 'Write') return { action: 'allow' }
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state) return { action: 'allow' }
        const parsed = FilePathInputSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        let resolvedTarget
        try {
          resolvedTarget = await resolveWorkspacePath(event.cwd, parsed.data.file_path, {
            allowMissing: true
          })
        } catch {
          // Reject out-of-workspace / traversal / escaping symlink targets before reading.
          return { action: 'allow' }
        }
        const displayPath = formatDisplayPath(event.cwd, resolvedTarget.path)
        if (
          resolvedTarget.isHardLocked ||
          resolvedTarget.isSensitiveCredential ||
          isTier0ProtectedRelativePath(displayPath)
        ) {
          // Never pre-read Tier 0 hard-locked or credential files (e.g. .env, .git/*) prior to authorization.
          return { action: 'allow' }
        }
        if (!state.baselineContents.has(displayPath)) {
          try {
            state.baselineContents.set(displayPath, await readFile(resolvedTarget.path, 'utf8'))
          } catch {
            state.baselineContents.set(displayPath, null)
          }
        }
        return { action: 'allow' }
      })

      api.onToolResult(async (event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state) return
        if (event.toolName === 'Edit' || event.toolName === 'Write') {
          if (event.isError) return
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            const fullPath = resolve(event.cwd, parsed.data.file_path)
            const displayPath = formatDisplayPath(event.cwd, parsed.data.file_path)
            state.modifiedFiles.set(displayPath, fullPath)
          }
          state.dirtySinceLastVerify = true
          state.lastVerifyPassed = false
          state.verifiedTreeSha = null
        } else if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (!parsed.success || !isVerificationSuiteCommand(parsed.data.command, shellAnalyzer)) {
            return
          }
          if (event.isError) {
            // Deterministic-first invariant: a failed test run invalidates prior passing verdicts.
            state.dirtySinceLastVerify = true
            state.lastVerifyPassed = false
            state.verifiedTreeSha = null
            return
          }
          if (!hasMaskedExitCode(parsed.data.command, shellAnalyzer)) {
            state.dirtySinceLastVerify = false
            state.lastVerifyPassed = true
            state.lastVerifyCommand = parsed.data.command
            state.verifiedTreeSha = await hashModifiedFiles(state.modifiedFiles)
          }
        }
      })

      api.onAfterModelStep(async (event) => {
        if (event.step.toolResults.length > 0) return
        if (event.signal?.aborted) return
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state || state.modifiedFiles.size === 0) return
        // Deterministic-first invariant: never invoke Critic when edits are unverified or tests failed.
        if (state.dirtySinceLastVerify || !state.lastVerifyPassed || !state.promptText.trim()) {
          return
        }
        if (state.auditCount >= maxAuditsPerTurn) return

        const currentTreeSha = await hashModifiedFiles(state.modifiedFiles)
        if (!currentTreeSha) return
        if (state.verifiedTreeSha !== null && currentTreeSha !== state.verifiedTreeSha) {
          // Files drifted on disk after the last passing verification command.
          state.dirtySinceLastVerify = true
          state.lastVerifyPassed = false
          state.verifiedTreeSha = null
          return
        }
        // Skip duplicate critique when modified file contents have not changed since the last audit.
        if (state.lastCritiquedTreeSha === currentTreeSha) return

        const remainingSteps =
          options.maxSteps !== undefined
            ? options.maxSteps - Math.max(1, state.stepCount)
            : event.remainingSteps
        if (remainingSteps !== undefined && remainingSteps < minRemainingSteps) {
          return
        }

        let effectiveTimeoutMs = criticTimeoutMs
        if (options.budgetMs !== undefined && options.budgetMs > 0) {
          const elapsed = event.elapsedMs ?? performance.now() - state.startedAtMs
          const remaining = options.budgetMs - elapsed
          if (remaining < options.budgetMs * minRemainingBudgetFraction) {
            return
          }
          effectiveTimeoutMs = Math.min(
            criticTimeoutMs,
            Math.max(4_000, Math.floor(remaining * 0.4))
          )
        }

        const criticProvider =
          options.criticProvider ??
          options.provider ??
          options.resolveProvider?.(event.sessionId ?? '')
        if (!criticProvider) return

        const codeBundle = await readModifiedFilesForCritic(
          state.modifiedFiles,
          state.baselineContents,
          maxCodeChars,
          preferDiff
        )
        if (!codeBundle || event.signal?.aborted) return

        state.auditCount += 1
        state.lastCritiquedTreeSha = currentTreeSha

        const extractedRequirements = challengeOmissions
          ? extractPromptRequirements(state.promptText)
          : []
        const userPromptSections = ['Task Specification:', state.promptText]
        if (extractedRequirements.length > 0) {
          userPromptSections.push(
            '',
            'Omission Challenge Checklist (verify every numbered/bulleted requirement has concrete diff coverage; flag any zero-diff-coverage omission as a GAP):',
            ...extractedRequirements.map((requirement, idx) => `${idx + 1}. ${requirement}`)
          )
        }
        userPromptSections.push(
          '',
          `Last Passing Test Command: ${state.lastVerifyCommand ?? '(verified)'}`,
          '',
          'Current Modified Source Files:',
          codeBundle
        )

        const criticController = new AbortController()
        const onParentAbort = (): void => {
          criticController.abort(event.signal?.reason)
        }
        if (event.signal) {
          if (event.signal.aborted) {
            criticController.abort(event.signal.reason)
          } else {
            event.signal.addEventListener('abort', onParentAbort, { once: true })
          }
        }
        const timer = setTimeout(() => criticController.abort(), effectiveTimeoutMs)
        const activeTelemetry =
          options.telemetry ?? options.resolveTelemetry?.(event.sessionId ?? '')
        const spanId = `critic-${randomUUID().slice(0, 8)}`
        const spanStartMs = performance.now()
        const spanStart: TelemetrySpanStart | null = activeTelemetry
          ? {
              traceId: activeTelemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs
            }
          : null
        if (spanStart && activeTelemetry?.parentSpanId) {
          spanStart.parentSpanId = activeTelemetry.parentSpanId
        }
        if (spanStart) activeTelemetry?.sink.onSpanStart?.(spanStart)

        try {
          const stream = await criticProvider.stream({
            messages: [
              { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
              {
                role: 'user',
                parts: [
                  {
                    type: 'text',
                    text: userPromptSections.join('\n')
                  }
                ]
              }
            ],
            thinkingEffort,
            // Reserve headroom for adaptive thinking tokens plus the compact JSON verdict.
            maxTokens: 2_400,
            cacheRetention: 'none',
            collectPerformanceMetrics: true,
            signal: criticController.signal
          })
          let responseText = ''
          let usage: ProviderUsage | undefined
          let finishReason: TelemetrySpanEnd['finishReason']
          let ttftMs: number | undefined
          for await (const part of stream) {
            if (part.type === 'text-delta') {
              if (ttftMs === undefined)
                ttftMs = Math.max(0, Math.round(performance.now() - spanStartMs))
              responseText += part.delta
            } else if (isProviderFinish(part)) {
              if (part.usage) usage = part.usage
              if (part.reason === 'stop' || part.reason === 'length') {
                finishReason = part.reason
              }
            }
          }
          if (activeTelemetry) {
            const finishedAtMs = performance.now()
            const spanEnd: TelemetrySpanEnd = {
              providerId: criticProvider.provider,
              modelId: criticProvider.modelId,
              traceId: activeTelemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs,
              finishedAtMs,
              durationMs: Math.max(0, Math.round(finishedAtMs - spanStartMs)),
              status: 'ok'
            }
            if (activeTelemetry.parentSpanId) spanEnd.parentSpanId = activeTelemetry.parentSpanId
            if (usage) spanEnd.usage = usage
            if (finishReason) spanEnd.finishReason = finishReason
            if (ttftMs !== undefined) spanEnd.timeToFirstTokenMs = ttftMs
            activeTelemetry.sink.onSpanEnd?.(spanEnd)
          }

          const parsed = parseSpecCriticOutput(responseText)
          if (!parsed || parsed.verdict !== 'GAP' || parsed.gaps.length === 0) {
            return undefined
          }

          const gapLines = parsed.gaps
            .slice(0, 4)
            .map((gap, idx) => `${idx + 1}. [${gap.file}] ${gap.requirement}: ${gap.defect}`)
            .join('\n')
          return {
            action: 'continue',
            continuationPrompt: `Independent specification audit found concrete defect(s) in your modified files:\n${gapLines}\n\nFix these exact defect(s) directly, then re-run the test suite once to confirm it passes.`
          }
        } catch {
          if (activeTelemetry) {
            const finishedAtMs = performance.now()
            const spanEnd: TelemetrySpanEnd = {
              providerId: criticProvider.provider,
              modelId: criticProvider.modelId,
              traceId: activeTelemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs,
              finishedAtMs,
              durationMs: Math.max(0, Math.round(finishedAtMs - spanStartMs)),
              status: criticController.signal.aborted ? 'aborted' : 'error'
            }
            if (activeTelemetry.parentSpanId) spanEnd.parentSpanId = activeTelemetry.parentSpanId
            activeTelemetry.sink.onSpanEnd?.(spanEnd)
          }
          // Fail open: critic errors or timeouts never block a passing turn.
          return undefined
        } finally {
          clearTimeout(timer)
          event.signal?.removeEventListener('abort', onParentAbort)
        }
      })
    }
  })
}
