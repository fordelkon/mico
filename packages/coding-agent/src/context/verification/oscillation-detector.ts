import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

export const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'RunCode',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])

const MutatedWorkspaceSchema = z.object({
  mutatedWorkspace: z.literal(true)
})

export function isReadOnlyExplorationTool(toolName: string, details?: JsonValue): boolean {
  if (!READ_ONLY_TOOLS.has(toolName)) return false
  if (
    toolName === 'RunCode' &&
    details !== undefined &&
    MutatedWorkspaceSchema.safeParse(details).success
  ) {
    return false
  }
  return true
}

const ReadTargetInputSchema = z.object({
  file_path: z.string().optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  pattern: z.string().optional(),
  path: z.string().optional(),
  glob: z.string().optional()
})

export interface ReadDriftTrackerState {
  consecutiveReadOnlyCalls: number
  seenReadTargets: Set<string>
  recentReadNovelties: boolean[]
  readDriftWarned: boolean
}

export interface OscillationCheckResult {
  readonly warned: boolean
  readonly notice: string | null
}

function canonicalizePath(cwd: string | null | undefined, filePath: string): string {
  const normalized = cwd
    ? resolve(cwd, filePath)
    : filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

export function hashVerificationFailure(output: string): string {
  const normalized = output
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, '<t>')
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s):'"]+/g, '<tmp>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-600)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12)
}

/**
 * Records a failing verification output signature and returns a stall notice once
 * identical failure signatures reach `threshold`.
 */
export function recordVerificationFailureStall(
  failureSignatureCounts: Map<string, number>,
  output: string,
  threshold: number
): string | null {
  const sig = hashVerificationFailure(output)
  const count = (failureSignatureCounts.get(sig) ?? 0) + 1
  failureSignatureCounts.set(sig, count)
  if (threshold > 0 && count >= threshold) {
    return `[Stall detected: verification failed with the exact same error ${count} times across edits. Re-read the failing assertion and trace the root cause across all involved files before editing again.]`
  }
  return null
}

/**
 * Tracks distinct failing working-tree hashes and detects oscillation cycles when
 * modified files return to an earlier failing state across edits.
 */
export function recordWorkingTreeOscillation(
  failedTreeHashes: string[],
  treeHash: string | null,
  alreadyWarned: boolean
): OscillationCheckResult {
  if (treeHash === null) {
    return { warned: alreadyWarned, notice: null }
  }
  const lastHash = failedTreeHashes.at(-1)
  if (treeHash === lastHash) {
    return { warned: alreadyWarned, notice: null }
  }
  const seenBefore = failedTreeHashes.includes(treeHash)
  failedTreeHashes.push(treeHash)
  if (seenBefore && !alreadyWarned) {
    return {
      warned: true,
      notice:
        '[Oscillation detected: modified files returned to a previously failing state across edits. Re-examine interactions across all modified files before making another toggle edit.]'
    }
  }
  return { warned: alreadyWarned, notice: null }
}

export function buildReadTargetSignature(toolName: string, input: JsonObject, cwd: string): string {
  const parsed = ReadTargetInputSchema.safeParse(input)
  if (parsed.success) {
    if (toolName === 'Read' && parsed.data.file_path) {
      const pathKey = canonicalizePath(cwd, parsed.data.file_path)
      return `Read:${pathKey}:${parsed.data.offset ?? 1}:${parsed.data.limit ?? ''}`
    }
    if ((toolName === 'Glob' || toolName === 'Grep') && parsed.data.pattern) {
      const pathKey = parsed.data.path ? canonicalizePath(cwd, parsed.data.path) : ''
      return `${toolName}:${parsed.data.pattern}:${pathKey}:${parsed.data.glob ?? ''}`
    }
  }
  const sortedEntries = Object.entries(input).sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  return `${toolName}:${JSON.stringify(sortedEntries)}`
}

export type BudgetUrgencyMode = 'numeric' | 'qualitative'

export function buildBudgetUrgencyNotice(
  elapsedMs: number,
  budgetMs: number,
  budgetWarnFraction: number,
  urgencyMode: BudgetUrgencyMode
): string | null {
  if (budgetMs <= 0 || elapsedMs < budgetMs * budgetWarnFraction) {
    return null
  }
  if (urgencyMode === 'qualitative') {
    return '[Budget urgency: FINAL STRETCH — stop exploration immediately, apply the smallest verified fix, and conclude now.]'
  }
  const remainingSec = Math.max(1, Math.round((budgetMs - elapsedMs) / 1_000))
  return `[Budget notice: ~${remainingSec}s remaining. Stop open-ended exploration, apply minimal fixes, and run the test suite now.]`
}

export function createReadDriftTrackerState(): ReadDriftTrackerState {
  return {
    consecutiveReadOnlyCalls: 0,
    seenReadTargets: new Set<string>(),
    recentReadNovelties: [],
    readDriftWarned: false
  }
}

export function resetReadDriftTracker(state: ReadDriftTrackerState): void {
  state.consecutiveReadOnlyCalls = 0
  state.recentReadNovelties = []
  state.readDriftWarned = false
}

export function clearReadDriftTracker(state: ReadDriftTrackerState): void {
  resetReadDriftTracker(state)
  state.seenReadTargets.clear()
}

/**
 * Records a read-only tool invocation and emits an exploration-drift notice when
 * consecutive read-only calls accumulate with low target novelty.
 */
export function recordReadOnlyExploration(
  state: ReadDriftTrackerState,
  toolName: string,
  input: JsonObject,
  cwd: string,
  threshold: number,
  details?: JsonValue
): string | null {
  if (!isReadOnlyExplorationTool(toolName, details)) {
    resetReadDriftTracker(state)
    return null
  }
  const sig = buildReadTargetSignature(toolName, input, cwd)
  const isNovel = !state.seenReadTargets.has(sig)
  state.seenReadTargets.add(sig)
  state.consecutiveReadOnlyCalls += 1
  state.recentReadNovelties.push(isNovel)
  if (threshold > 0 && state.recentReadNovelties.length > threshold) {
    state.recentReadNovelties.shift()
  }
  if (threshold > 0 && !state.readDriftWarned && state.consecutiveReadOnlyCalls >= threshold) {
    const novelCount = state.recentReadNovelties.filter(Boolean).length
    const noveltyRatio = novelCount / state.recentReadNovelties.length
    if (noveltyRatio < 0.5 || state.consecutiveReadOnlyCalls >= threshold + 3) {
      state.readDriftWarned = true
      return `[Exploration notice: ${state.consecutiveReadOnlyCalls} consecutive read-only calls without edits or verification. Synthesize findings now and either apply targeted edits or report your conclusion.]`
    }
  }
  return null
}
