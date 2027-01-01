import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import { OBSERVATION_TOOLS, sliceUtf8HeadTail, splitsSurrogatePair } from '@mico/protocol'
import { ResearchResultsSchema } from '@mico/protocol/schemas'
import * as z from 'zod'
import { formatObservationHandleRef } from '../../observations/handle-codec'
import { crushLogOrDiffObservation } from './log-crusher'
import { crushStructuredJsonObservation } from './smart-crusher'

const TOOL_RESULT_TRUNCATION_MARKER = '\n\n[Tool output shortened for model context.]\n\n'
const MAX_BUDGET_CACHE_ENTRIES_PER_PART = 8
const DELEGATE_RESEARCH_TOOL_NAME = 'DelegateResearch'

const PageSchema = z.object({
  offset: z.number().int().nonnegative(),
  text: z.string(),
  nextOffset: z.number().int().nonnegative().nullable()
})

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

interface ResolvePreviewStrategyOptions {
  readonly sourcePart?: ChatProviderToolResultPart
  readonly handle?: string
  readonly allowResearch?: boolean
}

interface ResultPreviewStrategy {
  readonly kind: 'page_preview' | 'search_preview' | 'research_preview' | 'shortener'
  readonly render: (budgetBytes: number) => ShortenedToolResult
}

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

/**
 * A partially rendered schema or memory record can change its meaning.
 * A continuation offset for the uncut page would skip withheld entries.
 */
function searchPreview(result: ChatProviderToolResultPart) {
  const field =
    result.toolName === 'SearchMemory'
      ? 'records'
      : result.toolName === 'SearchMcpTools'
        ? 'tools'
        : result.toolName === 'SearchSkills'
          ? 'skills'
          : undefined
  if (!field) return
  try {
    const entries = z
      .array(z.unknown())
      .parse(JSON.parse(result.output)[field])
      .map((entry) => JSON.stringify(entry))
    const prefix = `{"${field}":[`
    const suffix = '],"truncated":true,"hint":"Narrow the search to recover omitted entries."}'
    const sizes = entries.map((entry) => Buffer.byteLength(entry) + 1)
    return (bytes: number): ChatProviderToolResultPart => {
      let remaining = bytes - prefix.length - suffix.length + 1
      let count = 0
      while (count < sizes.length && remaining >= sizes[count]) remaining -= sizes[count++]
      return { ...result, output: prefix + entries.slice(0, count).join(',') + suffix }
    }
  } catch {
    return undefined
  }
}

/** Shrink a retrieved page without breaking JSON or advancing past hidden text. */
function pagePreview(result: ChatProviderToolResultPart) {
  try {
    const page = PageSchema.parse(JSON.parse(result.output))
    return (bytes: number): ChatProviderToolResultPart => {
      let low = 0
      let high = Math.min(bytes, page.text.length)
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (Buffer.byteLength(JSON.stringify(page.text.slice(0, mid))) + 64 <= bytes) low = mid
        else high = mid - 1
      }
      if (low === page.text.length) return result
      if (splitsSurrogatePair(page.text, low)) low -= 1
      return {
        ...result,
        output: JSON.stringify({
          offset: page.offset,
          text: page.text.slice(0, low),
          nextOffset: page.offset + low
        })
      }
    }
  } catch {
    return undefined
  }
}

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
    ? `\n\n[Tool output shortened. ${formatObservationHandleRef(handle)}]\n\n`
    : TOOL_RESULT_TRUNCATION_MARKER
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  // Keep Bash output tail-biased so failing test assertions and error summaries survive shortening.
  const headRatio = result.toolName === 'Bash' ? 0.25 : 0.75
  const sliced = sliceUtf8HeadTail(result.output, budget, {
    marker,
    headRatio,
    tightBudgetFallback: 'slice-marker'
  })
  return {
    part: {
      ...result,
      output: sliced.text
    },
    crusher: 'head_tail_slice',
    detail:
      budget <= markerBytes
        ? 'Tight budget truncation marker'
        : result.toolName === 'Bash'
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

/**
 * Returns whether a tool result participates in Phase-2 budget shrinking
 * (`OBSERVATION_TOOLS` plus structured `DelegateResearch` reports).
 */
function isShrinkableObservationTool(toolName: string): boolean {
  return OBSERVATION_TOOLS.has(toolName) || toolName === DELEGATE_RESEARCH_TOOL_NAME
}

/**
 * Re-renders a previously latched `DelegateResearch` per-task report preview when
 * the part is a non-error `DelegateResearch` result and the rendered preview fits
 * within `maxBudget`. Returns `undefined` for other tools, errors, malformed payloads,
 * or previews exceeding `maxBudget`.
 */
function renderLatchedResearchPreview(
  result: ChatProviderToolResultPart,
  latchedBudget: number,
  maxBudget: number
): ShortenedToolResult | undefined {
  if (result.toolName !== DELEGATE_RESEARCH_TOOL_NAME || result.isError) {
    return undefined
  }
  const preview = researchPreview(result)?.(latchedBudget)
  if (!preview || Buffer.byteLength(preview.output) > maxBudget) {
    return undefined
  }
  return {
    part: preview,
    crusher: 'research_preview',
    detail: 'DelegateResearch latched report preview'
  }
}

/**
 * Resolves the deterministic preview/crusher strategy for one tool result across
 * ingest capping and sawtooth eviction Phase 1 & Phase 2.
 */
function resolveResultPreviewStrategy(
  result: ChatProviderToolResultPart,
  options: ResolvePreviewStrategyOptions = {}
): ResultPreviewStrategy {
  const sourcePart = options.sourcePart ?? result
  if (!result.isError) {
    if (result.toolName === 'ReadToolResult') {
      const preview = pagePreview(result)
      if (preview) {
        return {
          kind: 'page_preview',
          render: (bytes) => ({
            part: preview(bytes),
            crusher: 'page_preview',
            detail: 'ReadToolResult JSON page preview'
          })
        }
      }
    } else {
      const preview = searchPreview(result)
      if (preview) {
        const detail = `${result.toolName} whole-entry JSON preview`
        return {
          kind: 'search_preview',
          render: (bytes) => ({
            part: preview(bytes),
            crusher: 'search_preview',
            detail
          })
        }
      }
    }
    if (options.allowResearch && result.toolName === DELEGATE_RESEARCH_TOOL_NAME) {
      const research = researchPreview(sourcePart)
      if (research) {
        return {
          kind: 'research_preview',
          render: (bytes) => ({
            part: research(bytes),
            crusher: 'research_preview',
            detail: 'DelegateResearch per-task report preview'
          })
        }
      }
    }
  }
  return {
    kind: 'shortener',
    render: (bytes) => shortenToolResultWithKind(sourcePart, bytes, options.handle)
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

  const strategy = resolveResultPreviewStrategy(result, {
    handle,
    allowResearch: true
  })
  let shortened: ShortenedToolResult
  if (strategy.kind === 'research_preview') {
    const candidate = strategy.render(Math.floor(budget / 8))
    shortened =
      Buffer.byteLength(candidate.part.output) <= budget
        ? candidate
        : shortenToolResultWithKind(result, budget, handle)
  } else {
    shortened = strategy.render(budget)
  }

  const changed = shortened.part !== result
  if (changed) {
    onCrushed?.(shortened.crusher, shortened.detail)
  }
  return storeCachedRenderedToolResult(
    result,
    cacheKey,
    changed
      ? {
          rawOutput: result.output,
          toolName: result.toolName,
          isError: result.isError,
          part: shortened.part,
          crusher: shortened.crusher,
          detail: shortened.detail
        }
      : {
          rawOutput: result.output,
          toolName: result.toolName,
          isError: result.isError,
          part: shortened.part
        }
  )
}

export type {
  ResolvePreviewStrategyOptions,
  ResultPreviewStrategy,
  ShortenCrusherKind,
  ShortenedToolResult
}
export {
  isShrinkableObservationTool,
  renderLatchedResearchPreview,
  renderToolResultAtBudget,
  resolveResultPreviewStrategy
}
