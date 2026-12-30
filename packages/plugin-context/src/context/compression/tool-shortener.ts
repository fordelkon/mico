import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import { ResearchResultsSchema } from '@mico/protocol/schemas'
import { crushLogOrDiffObservation } from '../../observations/log-crusher'
import { INDEXABLE_OBSERVATIONS, pagePreview, searchPreview } from '../../observations/observations'
import { crushStructuredJsonObservation } from '../../observations/smart-crusher'

const OBSERVATION_TOOLS = new Set([
  ...INDEXABLE_OBSERVATIONS,
  'ReadToolResult',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])
const TOOL_RESULT_TRUNCATION_MARKER = '\n\n[Tool output shortened for model context.]\n\n'

type ShortenCrusherKind =
  | 'smart_crusher'
  | 'log_crusher'
  | 'head_tail_slice'
  | 'page_preview'
  | 'search_preview'
  | 'research_preview'

interface ShortenedToolResult {
  readonly part: ChatProviderToolResultPart
  readonly crusher: ShortenCrusherKind
  readonly detail: string
}

const MAX_BUDGET_CACHE_ENTRIES_PER_PART = 8

interface CachedRenderedToolResult {
  readonly rawOutput: string
  readonly toolName: string
  readonly isError: boolean | undefined
  readonly part: ChatProviderToolResultPart
  readonly crusher?: ShortenCrusherKind
  readonly detail?: string
}

const renderedToolResultCache = new WeakMap<
  ChatProviderToolResultPart,
  Map<string, CachedRenderedToolResult>
>()

function storeCachedRenderedToolResult(
  result: ChatProviderToolResultPart,
  cacheKey: string,
  entry: CachedRenderedToolResult
): ChatProviderToolResultPart {
  let perPart = renderedToolResultCache.get(result)
  if (!perPart) {
    perPart = new Map<string, CachedRenderedToolResult>()
    renderedToolResultCache.set(result, perPart)
  }
  if (perPart.size >= MAX_BUDGET_CACHE_ENTRIES_PER_PART && !perPart.has(cacheKey)) {
    const oldest = perPart.keys().next().value
    if (oldest !== undefined) perPart.delete(oldest)
  }
  perPart.set(cacheKey, entry)
  return entry.part
}

function classifyLogCrusherDetail(crushedLog: string): string {
  if (crushedLog.includes('[Crushed unified diff')) {
    return 'Unified diff crushed preserving headers & hunks'
  }
  if (crushedLog.includes('[Crushed grep output')) {
    return 'Grep listing crushed preserving per-file samples'
  }
  return 'Command log crushed preserving causal errors & summary'
}

/**
 * Deterministic zero-LLM crusher chain for oversized tool outputs:
 * 1. `SmartCrusher` for structured JSON (preserves keys, high-entropy IDs, boundary samples).
 * 2. `LogCrusher` for diffs, grep listings, and command/test logs (preserves causal errors).
 * 3. UTF-8-safe head/tail slice (25%/75% tail-biased for `Bash`; 75%/25% for other tools).
 */
function shortenToolResultWithKind(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ShortenedToolResult {
  // Structured JSON observation outputs use SmartCrusher so object keys, high-entropy
  // identifiers, and array boundary samples survive without producing broken JSON.
  if (!result.isError && OBSERVATION_TOOLS.has(result.toolName)) {
    const crushed = crushStructuredJsonObservation(result.output, budget, handle)
    if (crushed !== null) {
      return {
        part: { ...result, output: crushed },
        crusher: 'smart_crusher',
        detail: 'Structured JSON crushed preserving keys & boundary samples'
      }
    }
  }
  // Non-JSON bulky logs, diffs, and grep listings (including failed Bash test/build logs)
  // use deterministic evidence-preserving log crushing before falling back to head/tail slicing.
  if (OBSERVATION_TOOLS.has(result.toolName)) {
    const crushedLog = crushLogOrDiffObservation(result.output, {
      toolName: result.toolName,
      handle,
      maxBytes: budget,
      isError: result.isError
    })
    if (crushedLog !== undefined) {
      return {
        part: { ...result, output: crushedLog },
        crusher: 'log_crusher',
        detail: classifyLogCrusherDetail(crushedLog)
      }
    }
  }
  const marker = handle
    ? `\n\n[Tool output shortened. ReadToolResult handle=${handle}]\n\n`
    : TOOL_RESULT_TRUNCATION_MARKER
  const bytes = Buffer.from(result.output)
  const contentBytes = budget - Buffer.byteLength(marker)
  if (contentBytes <= 0)
    return {
      part: { ...result, output: TOOL_RESULT_TRUNCATION_MARKER.slice(0, budget) },
      crusher: 'head_tail_slice',
      detail: 'Tight budget truncation marker'
    }
  // Keep Bash output tail-biased so failing test assertions and error summaries survive shortening.
  const headRatio = result.toolName === 'Bash' ? 0.25 : 0.75
  const headBytes = Math.floor(contentBytes * headRatio)
  const tailBytes = contentBytes - headBytes
  let headEnd = headBytes
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd -= 1
  let tailStart = bytes.byteLength - tailBytes
  while (tailStart < bytes.byteLength && (bytes[tailStart] & 0xc0) === 0x80) tailStart += 1
  return {
    part: {
      ...result,
      output: `${bytes.subarray(0, headEnd).toString()}${marker}${bytes.subarray(tailStart).toString()}`
    },
    crusher: 'head_tail_slice',
    detail:
      result.toolName === 'Bash'
        ? '25% head / 75% tail byte slice'
        : '75% head / 25% tail byte slice'
  }
}

function shortenToolResult(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ChatProviderToolResultPart {
  return shortenToolResultWithKind(result, budget, handle).part
}

/** Keep assignment names and failures intact, even when only a few lines of each report fit. */
function researchPreview(result: ChatProviderToolResultPart) {
  try {
    const tasks = ResearchResultsSchema.parse(JSON.parse(result.output))
    return (reportBytes: number): ChatProviderToolResultPart => ({
      ...result,
      output: JSON.stringify(
        tasks.map((task) => {
          if (task.status === 'failed' || Buffer.byteLength(task.report) <= reportBytes) return task
          return {
            ...task,
            report: shortenToolResult({ ...result, output: task.report }, reportBytes).output
          }
        })
      )
    })
  } catch {
    return undefined
  }
}

function renderToolResultAtBudget(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string,
  onCrushed?: (crusher: ShortenCrusherKind, detail: string) => void
): ChatProviderToolResultPart {
  const size = Buffer.byteLength(result.output)
  if (size <= budget) return result

  const cacheKey = `${budget}\0${handle ?? ''}`
  const cached = renderedToolResultCache.get(result)?.get(cacheKey)
  if (
    cached !== undefined &&
    cached.rawOutput === result.output &&
    cached.toolName === result.toolName &&
    cached.isError === result.isError
  ) {
    if (cached.crusher !== undefined && cached.detail !== undefined) {
      onCrushed?.(cached.crusher, cached.detail)
    }
    return cached.part
  }

  if (!result.isError) {
    if (result.toolName === 'ReadToolResult') {
      const preview = pagePreview(result)
      if (preview) {
        const rendered = preview(budget)
        const changed = rendered !== result
        if (changed) {
          onCrushed?.('page_preview', 'ReadToolResult JSON page preview')
        }
        const entry: CachedRenderedToolResult = changed
          ? {
              rawOutput: result.output,
              toolName: result.toolName,
              isError: result.isError,
              part: rendered,
              crusher: 'page_preview',
              detail: 'ReadToolResult JSON page preview'
            }
          : {
              rawOutput: result.output,
              toolName: result.toolName,
              isError: result.isError,
              part: rendered
            }
        return storeCachedRenderedToolResult(result, cacheKey, entry)
      }
    } else {
      const preview = searchPreview(result)
      if (preview) {
        const rendered = preview(budget)
        const changed = rendered !== result
        const detail = `${result.toolName} whole-entry JSON preview`
        if (changed) {
          onCrushed?.('search_preview', detail)
        }
        const entry: CachedRenderedToolResult = changed
          ? {
              rawOutput: result.output,
              toolName: result.toolName,
              isError: result.isError,
              part: rendered,
              crusher: 'search_preview',
              detail
            }
          : {
              rawOutput: result.output,
              toolName: result.toolName,
              isError: result.isError,
              part: rendered
            }
        return storeCachedRenderedToolResult(result, cacheKey, entry)
      }
    }
  }
  if (result.toolName === 'DelegateResearch' && !result.isError) {
    const preview = researchPreview(result)?.(Math.floor(budget / 8))
    if (preview && Buffer.byteLength(preview.output) <= budget) {
      const detail = 'DelegateResearch per-task report preview'
      onCrushed?.('research_preview', detail)
      return storeCachedRenderedToolResult(result, cacheKey, {
        rawOutput: result.output,
        toolName: result.toolName,
        isError: result.isError,
        part: preview,
        crusher: 'research_preview',
        detail
      })
    }
  }
  const shortened = shortenToolResultWithKind(result, budget, handle)
  onCrushed?.(shortened.crusher, shortened.detail)
  return storeCachedRenderedToolResult(result, cacheKey, {
    rawOutput: result.output,
    toolName: result.toolName,
    isError: result.isError,
    part: shortened.part,
    crusher: shortened.crusher,
    detail: shortened.detail
  })
}

export type { ShortenCrusherKind, ShortenedToolResult }
export {
  OBSERVATION_TOOLS,
  renderToolResultAtBudget,
  researchPreview,
  shortenToolResult,
  shortenToolResultWithKind
}
