import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { type JsonObject } from '@mico/ai-providers'
import { defineExtension, type Extension } from '../types'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand
} from './verification-command'
import { resolveSessionKey } from './session-key'
import { FilePathInputSchema, canonicalizeTrackedPath, formatDisplayPath } from './tracked-path'
import * as z from 'zod'

const MAX_OSCILLATION_FILES = 32
const MAX_OSCILLATION_FILE_BYTES = 256 * 1024

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'RunToolProgram',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])

const ReadTargetInputSchema = z.object({
  file_path: z.string().optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  pattern: z.string().optional(),
  path: z.string().optional(),
  glob: z.string().optional()
})

export interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
  readonly verifyCitations?: boolean
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  readonly stallRepeatThreshold?: number
  readonly detectOscillation?: boolean
  readonly readDriftThreshold?: number
}

type VerifyTurnState = {
  cwd: string | null
  modifiedFilePaths: Map<string, string>
  dirtySinceLastVerify: boolean
  unverifiedNudges: number
  specAuditSent: boolean
  citationAuditSent: boolean
  startedAtMs: number
  budgetWarned: boolean
  failureSignatureCounts: Map<string, number>
  failedTreeHashes: string[]
  oscillationWarned: boolean
  consecutiveReadOnlyCalls: number
  seenReadTargets: Set<string>
  recentReadNovelties: boolean[]
  readDriftWarned: boolean
}

function createInitialVerifyState(cwd: string | null = null): VerifyTurnState {
  return {
    cwd,
    modifiedFilePaths: new Map<string, string>(),
    dirtySinceLastVerify: false,
    unverifiedNudges: 0,
    specAuditSent: false,
    citationAuditSent: false,
    startedAtMs: performance.now(),
    budgetWarned: false,
    failureSignatureCounts: new Map<string, number>(),
    failedTreeHashes: [],
    oscillationWarned: false,
    consecutiveReadOnlyCalls: 0,
    seenReadTargets: new Set<string>(),
    recentReadNovelties: [],
    readDriftWarned: false
  }
}

const FILE_LINE_CITATION_RE =
  /(?:^|[\s`'"([])([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|json|md|sql)):(\d+)(?:-(\d+))?(?=$|[\s`'")\]}.,;:-])/g

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
}

function countActualFileLines(content: string): number {
  if (content.length === 0) return 0
  const lines = content.split('\n')
  return content.endsWith('\n') ? lines.length - 1 : lines.length
}

export async function findBrokenFileLineCitations(
  assistantText: string,
  cwd: string
): Promise<string[]> {
  if (!assistantText.trim()) return []
  const unscopedText = stripFencedCodeBlocks(assistantText)
  const broken: string[] = []
  const checked = new Set<string>()
  const absCwd = resolve(cwd)

  for (const match of unscopedText.matchAll(FILE_LINE_CITATION_RE)) {
    if (broken.length >= 4) break
    const rawPath = match[1]
    const startLine = Number.parseInt(match[2], 10)
    const endLine = match[3] !== undefined ? Number.parseInt(match[3], 10) : undefined
    if (!rawPath || !Number.isFinite(startLine) || startLine < 1) continue
    if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < 1)) continue
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue
    const citation =
      endLine !== undefined ? `${rawPath}:${startLine}-${endLine}` : `${rawPath}:${startLine}`
    if (checked.has(citation)) continue
    checked.add(citation)

    const fullPath = resolve(absCwd, rawPath)
    const rel = relative(absCwd, fullPath)
    if (!rel || rel.startsWith('..')) continue
    if (endLine !== undefined && endLine < startLine) {
      broken.push(`${citation} (invalid line range)`)
      continue
    }
    try {
      const info = await stat(fullPath)
      if (!info.isFile()) {
        broken.push(`${citation} (not a regular file)`)
        continue
      }
      if (info.size <= MAX_OSCILLATION_FILE_BYTES) {
        const content = await readFile(fullPath, 'utf8')
        const lineCount = countActualFileLines(content)
        const maxLine = endLine !== undefined ? Math.max(startLine, endLine) : startLine
        if (maxLine > lineCount) {
          broken.push(`${citation} (file has ${lineCount} lines)`)
        }
      }
    } catch {
      broken.push(`${citation} (file does not exist)`)
    }
  }
  return broken
}

function hashVerificationFailure(output: string): string {
  const normalized = output
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, '<t>')
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s):'"]+/g, '<tmp>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-600)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12)
}

async function hashModifiedFilesState(
  modifiedFilePaths: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFilePaths.size === 0 || modifiedFilePaths.size > MAX_OSCILLATION_FILES) {
    return null
  }
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    try {
      const info = await stat(fullPath)
      if (info.size > MAX_OSCILLATION_FILE_BYTES) return null
      const content = await readFile(fullPath, 'utf8')
      hash.update(String(Buffer.byteLength(displayPath)))
      hash.update('\0')
      hash.update(displayPath)
      hash.update('\0')
      hash.update(String(Buffer.byteLength(content)))
      hash.update('\0')
      hash.update(content)
      hash.update('\0')
    } catch {
      return null
    }
  }
  return hash.digest('hex')
}

function buildReadTargetSignature(toolName: string, input: JsonObject, cwd: string): string {
  const parsed = ReadTargetInputSchema.safeParse(input)
  if (parsed.success) {
    if (toolName === 'Read' && parsed.data.file_path) {
      const pathKey = canonicalizeTrackedPath(cwd, parsed.data.file_path)
      return `Read:${pathKey}:${parsed.data.offset ?? 1}:${parsed.data.limit ?? ''}`
    }
    if ((toolName === 'Glob' || toolName === 'Grep') && parsed.data.pattern) {
      const pathKey = parsed.data.path ? canonicalizeTrackedPath(cwd, parsed.data.path) : ''
      return `${toolName}:${parsed.data.pattern}:${pathKey}:${parsed.data.glob ?? ''}`
    }
  }
  const sortedEntries = Object.entries(input).sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  return `${toolName}:${JSON.stringify(sortedEntries)}`
}

/**
 * Enforces SemaPLC's edit-voids-verdicts invariant per session, rejects exit-code-masking
 * piped commands, detects identical verification failure stalls, cross-file working-tree
 * oscillation cycles, and low-novelty read-only exploration drift, and emits a single
 * tail-appended time-budget wrap-up notice when `budgetMs` nears exhaustion.
 */
export function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const verifyCitations = options.verifyCitations ?? false
  const budgetMs = options.budgetMs
  const budgetWarnFraction = options.budgetWarnFraction ?? 0.72
  const stallRepeatThreshold = options.stallRepeatThreshold ?? 2
  const detectOscillation = options.detectOscillation ?? true
  const readDriftThreshold = options.readDriftThreshold ?? 7

  const stateBySession = new Map<string, VerifyTurnState>()

  const getState = (sessionId?: string): VerifyTurnState => {
    const key = resolveSessionKey(sessionId)
    let state = stateBySession.get(key)
    if (!state) {
      state = createInitialVerifyState()
      stateBySession.set(key, state)
    }
    return state
  }

  return defineExtension({
    name: 'pre-completion-verification-gate',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), createInitialVerifyState(event.cwd))
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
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
          }
          state.dirtySinceLastVerify = true
          state.consecutiveReadOnlyCalls = 0
          state.recentReadNovelties = []
          state.readDriftWarned = false
        } else if (event.toolName === 'Bash') {
          if (!event.isError) {
            state.consecutiveReadOnlyCalls = 0
            state.recentReadNovelties = []
            state.readDriftWarned = false
          }
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (parsed.success && isVerificationSuiteCommand(parsed.data.command)) {
            if (!event.isError) {
              if (hasMaskedExitCode(parsed.data.command)) {
                notices.push(
                  '[Verification warning: piped or masked command can hide test failures. Re-run directly without piping or `|| true` so its exit code is authoritative.]'
                )
              } else {
                state.dirtySinceLastVerify = false
                state.failureSignatureCounts.clear()
                state.failedTreeHashes = []
                state.oscillationWarned = false
              }
            } else {
              const sig = hashVerificationFailure(event.output)
              const count = (state.failureSignatureCounts.get(sig) ?? 0) + 1
              state.failureSignatureCounts.set(sig, count)
              if (count >= stallRepeatThreshold) {
                notices.push(
                  `[Stall detected: verification failed with the exact same error ${count} times across edits. Re-read the failing assertion and trace the root cause across all involved files before editing again.]`
                )
              }
              if (detectOscillation && state.modifiedFilePaths.size > 0) {
                const treeHash = await hashModifiedFilesState(state.modifiedFilePaths)
                if (treeHash !== null) {
                  const lastHash = state.failedTreeHashes.at(-1)
                  if (treeHash !== lastHash) {
                    const seenBefore = state.failedTreeHashes.includes(treeHash)
                    state.failedTreeHashes.push(treeHash)
                    if (seenBefore && !state.oscillationWarned) {
                      state.oscillationWarned = true
                      notices.push(
                        '[Oscillation detected: modified files returned to a previously failing state across edits. Re-examine interactions across all modified files before making another toggle edit.]'
                      )
                    }
                  }
                }
              }
            }
          }
        } else if (READ_ONLY_TOOLS.has(event.toolName)) {
          const sig = buildReadTargetSignature(event.toolName, event.input, event.cwd)
          const isNovel = !state.seenReadTargets.has(sig)
          state.seenReadTargets.add(sig)
          state.consecutiveReadOnlyCalls += 1
          state.recentReadNovelties.push(isNovel)
          if (readDriftThreshold > 0 && state.recentReadNovelties.length > readDriftThreshold) {
            state.recentReadNovelties.shift()
          }
          if (
            readDriftThreshold > 0 &&
            !state.readDriftWarned &&
            state.consecutiveReadOnlyCalls >= readDriftThreshold
          ) {
            const novelCount = state.recentReadNovelties.filter(Boolean).length
            const noveltyRatio = novelCount / state.recentReadNovelties.length
            if (noveltyRatio < 0.5 || state.consecutiveReadOnlyCalls >= readDriftThreshold + 3) {
              state.readDriftWarned = true
              notices.push(
                `[Exploration notice: ${state.consecutiveReadOnlyCalls} consecutive read-only calls without edits or verification. Synthesize findings now and either apply targeted edits or report your conclusion.]`
              )
            }
          }
        }

        if (budgetMs !== undefined && budgetMs > 0 && !state.budgetWarned) {
          const elapsed = performance.now() - state.startedAtMs
          if (elapsed >= budgetMs * budgetWarnFraction) {
            state.budgetWarned = true
            const remainingSec = Math.max(1, Math.round((budgetMs - elapsed) / 1_000))
            notices.push(
              `[Budget notice: ~${remainingSec}s remaining. Stop open-ended exploration, apply minimal fixes, and run the test suite now.]`
            )
          }
        }

        if (notices.length > 0) {
          return { output: `${event.output}\n\n${notices.join('\n')}` }
        }
        return undefined
      })

      api.onAfterModelStep(async (event) => {
        // Only intercept when the agent is attempting to finish (no tool calls in this step).
        if (event.step.toolResults.length > 0) return
        const state = getState(event.sessionId)

        if (state.modifiedFilePaths.size > 0) {
          const fileList = [...state.modifiedFilePaths.keys()].sort().join(', ')
          if (state.dirtySinceLastVerify && state.unverifiedNudges < maxUnverifiedNudges) {
            state.unverifiedNudges += 1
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

        const effectiveCwd = event.cwd ?? state.cwd
        if (verifyCitations && effectiveCwd && !state.citationAuditSent) {
          const assistantText = event.step.assistant.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          const brokenCitations = await findBrokenFileLineCitations(assistantText, effectiveCwd)
          if (brokenCitations.length > 0) {
            state.citationAuditSent = true
            return {
              action: 'continue',
              continuationPrompt: `Your response contains ungrounded file:line citation(s): ${brokenCitations.join(', ')}. Verify the exact file paths and line numbers with Read before reporting final findings.`
            }
          }
        }

        return undefined
      })
    }
  })
}
