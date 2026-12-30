import { randomUUID } from 'node:crypto'
import {
  createTelemetryId,
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart,
  type ToolCall,
  type ToolErrorKind,
  type ToolExecution,
  type ToolOutputDelta,
  telemetryNowMs
} from '@mico/agent-core'
import type { JsonValue } from '@mico/ai-providers'
import {
  bindCodeModeDescriptors,
  type CodeModePreApprovedDecision,
  type CodeModeToolDescriptor,
  codeModeToolPath,
  normalizeLooseIdentifier
} from '@mico/code-mode'
import type { CodeModeNamespace } from '@mico/protocol'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../../governance/policy/types'
import type { ToolInput } from '../../ports/tool-contract'
import {
  createHybridBm25Index,
  type HybridBm25Document,
  type PreparedBm25Index,
  searchHybridBm25
} from '../../search/hybrid-bm25'
import { AsyncRwLock } from '../async-rw-lock'
import type { ToolExecutionContext } from '../contract'
import { MAX_PARALLEL_CALLS } from './batch'

/** Structural host interface matching `ToolRegistry.promptApproval`. */
interface CodeModeApprovalPromptHost {
  readonly cwd: string
  promptApproval(
    request: ToolApprovalRequest,
    signal: AbortSignal,
    wait?: ToolExecutionContext['approvalWait']
  ): Promise<ToolApprovalOutcome | null>
}

/** Pure read-only authorization check performed before tearing down or resuming a Code Mode worker. */
type CodeModeApprovalPreflight =
  | {
      readonly status: 'allow'
      readonly decision?: string
      readonly reason?: string
      readonly modifiedInput?: ToolInput
    }
  | {
      readonly status: 'block'
      readonly reason: string
      readonly errorKind: ToolErrorKind
    }
  | {
      readonly status: 'needs_approval'
      readonly reason: string
      readonly toolName: string
      readonly input: ToolInput
      readonly request?: ToolApprovalRequest
      readonly hardline?: boolean
    }

type NestedToolCallRequest = {
  readonly parentToolCallId: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly input: ToolInput
  readonly signal: AbortSignal
  readonly preApproved?: CodeModePreApprovedDecision
  readonly onOutputDelta?: (delta: ToolOutputDelta) => void
  readonly telemetry?: TelemetryContext
  readonly seq?: number
  readonly namespace?: CodeModeNamespace
  readonly method?: string
}

type NestedToolCallResult = {
  readonly toolCallId: string
  readonly toolName: string
  readonly output: string
  readonly structuredContent?: JsonValue
  readonly details?: JsonValue
  readonly isError: boolean
  readonly errorKind?: ToolErrorKind
  readonly durationMs: number
  readonly rawBytes: number
  readonly effectiveInput?: ToolInput
}

type CodeModeToolSearchOptions = {
  readonly namespace?: CodeModeNamespace
  readonly serverName?: string
  readonly readOnly?: boolean
  readonly limit?: number
}

/** Runner interface decoupling Code Mode scripts from concrete `ToolRegistry` internals. */
interface NestedToolCallRunner {
  listDescriptors(): readonly CodeModeToolDescriptor[] | Promise<readonly CodeModeToolDescriptor[]>
  /** Search the invoking script's binding snapshot. Invocation still revalidates permissions. */
  searchTools(
    query?: string,
    options?: CodeModeToolSearchOptions,
    catalog?: readonly CodeModeToolDescriptor[]
  ): readonly CodeModeToolDescriptor[] | Promise<readonly CodeModeToolDescriptor[]>
  describeTool(
    nameOrRef: string,
    catalog?: readonly CodeModeToolDescriptor[]
  ): CodeModeToolDescriptor | undefined | Promise<CodeModeToolDescriptor | undefined>
  preflight(request: NestedToolCallRequest): Promise<CodeModeApprovalPreflight>
  invoke(request: NestedToolCallRequest): Promise<NestedToolCallResult>
}

type NestedToolCallDispatch = {
  readonly listDescriptors: () =>
    | readonly CodeModeToolDescriptor[]
    | Promise<readonly CodeModeToolDescriptor[]>
  readonly isConcurrencySafe: (toolName: string, input: ToolInput) => boolean
  readonly preflight: (call: ToolCall, signal: AbortSignal) => Promise<CodeModeApprovalPreflight>
  readonly execute: (
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preApproved?: CodeModePreApprovedDecision
  ) => Promise<ToolExecution>
}

type NestedToolCallRunnerOptions = {
  readonly dispatch: NestedToolCallDispatch
  readonly maxConcurrentReads?: number
  readonly onOutputDelta?: (delta: ToolOutputDelta) => void
  readonly telemetry?: TelemetryContext
}

type MutableNestedToolCallResult = {
  toolCallId: string
  toolName: string
  output: string
  structuredContent?: NestedToolCallResult['structuredContent']
  details?: NestedToolCallResult['details']
  isError: boolean
  errorKind?: NestedToolCallResult['errorKind']
  durationMs: number
  rawBytes: number
  effectiveInput?: NestedToolCallResult['effectiveInput']
}

interface ManagedNestedToolCallRunner extends NestedToolCallRunner {
  getInnerRawBytes(): number
  resetMetrics(): void
}

function safeEmitDelta(
  sink: ((delta: ToolOutputDelta) => void) | undefined,
  delta: ToolOutputDelta
): void {
  if (!sink) return
  try {
    sink(delta)
  } catch {
    // Live UI observers are best-effort and must not disrupt nested tool execution.
  }
}

function safeEmitSpanStart(context: TelemetryContext, span: TelemetrySpanStart): void {
  try {
    context.sink.onSpanStart?.(span)
  } catch {
    // Telemetry observers must never disrupt tool execution.
  }
}

function safeEmitSpanEnd(context: TelemetryContext, span: TelemetrySpanEnd): void {
  try {
    context.sink.onSpanEnd?.(span)
  } catch {
    // Preserve the original outcome even when a telemetry observer fails.
  }
}

function summarizeOutput(output: string): string {
  const singleLine = output.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= 160) return singleLine
  return `${singleLine.slice(0, 159)}…`
}

function measureExecutionRawBytes(execution: ToolExecution): number {
  const outputBytes = Buffer.byteLength(execution.result.output, 'utf8')
  if (execution.structuredContent === undefined) return outputBytes
  try {
    const structuredBytes = Buffer.byteLength(JSON.stringify(execution.structuredContent), 'utf8')
    return Math.max(outputBytes, structuredBytes)
  } catch {
    return outputBytes
  }
}

interface CachedCatalogBm25Entry {
  readonly snapshot: readonly CodeModeToolDescriptor[]
  readonly index: PreparedBm25Index<CodeModeToolDescriptor>
}

const catalogBm25ByArray = new WeakMap<readonly CodeModeToolDescriptor[], CachedCatalogBm25Entry>()
const catalogBm25ByFirstItem = new WeakMap<CodeModeToolDescriptor, CachedCatalogBm25Entry>()

function sameDescriptorList(
  left: readonly CodeModeToolDescriptor[],
  right: readonly CodeModeToolDescriptor[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function toCodeModeBm25Document(
  descriptor: CodeModeToolDescriptor
): HybridBm25Document<CodeModeToolDescriptor> {
  return {
    item: descriptor,
    id: codeModeToolPath(descriptor),
    // Keep the raw tool prefix searchable even when every hit shares a server.
    name: descriptor.mcp?.toolName ?? descriptor.name,
    identifiers: [
      descriptor.namespace,
      descriptor.method,
      descriptor.mcp?.serverName,
      descriptor.mcp?.serverSlug,
      descriptor.name
    ],
    description: descriptor.description
  }
}

function getOrCreateCatalogBm25Index(
  descriptors: readonly CodeModeToolDescriptor[]
): PreparedBm25Index<CodeModeToolDescriptor> {
  const byArray = catalogBm25ByArray.get(descriptors)
  if (byArray !== undefined && sameDescriptorList(byArray.snapshot, descriptors)) {
    return byArray.index
  }
  const first = descriptors[0]
  if (first !== undefined) {
    const byFirst = catalogBm25ByFirstItem.get(first)
    if (byFirst !== undefined && sameDescriptorList(byFirst.snapshot, descriptors)) {
      catalogBm25ByArray.set(descriptors, byFirst)
      return byFirst.index
    }
  }
  const snapshot = [...descriptors]
  const index = createHybridBm25Index(snapshot.map(toCodeModeBm25Document))
  const entry: CachedCatalogBm25Entry = { snapshot, index }
  catalogBm25ByArray.set(descriptors, entry)
  if (first !== undefined) {
    catalogBm25ByFirstItem.set(first, entry)
  }
  return index
}

function matchDescriptorRef(descriptor: CodeModeToolDescriptor, normalizedRef: string): boolean {
  if (descriptor.name.toLowerCase() === normalizedRef) return true
  if (descriptor.method.toLowerCase() === normalizedRef) return true
  if (`${descriptor.namespace}.${descriptor.method}`.toLowerCase() === normalizedRef) return true
  if (descriptor.mcp !== undefined) {
    const slug = (descriptor.mcp.serverSlug ?? descriptor.mcp.serverName).toLowerCase()
    if (`mcp.${slug}.${descriptor.method}`.toLowerCase() === normalizedRef) return true
    if (`mcp.${slug}.${descriptor.mcp.toolName}`.toLowerCase() === normalizedRef) return true
    if (`${slug}.${descriptor.mcp.toolName}`.toLowerCase() === normalizedRef) return true
    if (descriptor.mcp.toolName.toLowerCase() === normalizedRef) return true
  }
  return false
}

function segmentsEqualLoose(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (normalizeLooseIdentifier(left[i]) !== normalizeLooseIdentifier(right[i])) return false
  }
  return true
}

function matchDescriptorRefLoose(descriptor: CodeModeToolDescriptor, ref: string): boolean {
  const parts = ref.split(/[.:]/).filter((part) => part.length > 0)
  if (parts.length > 1) {
    if (descriptor.mcp !== undefined) {
      const slug = descriptor.mcp.serverSlug ?? descriptor.mcp.serverName
      if (
        segmentsEqualLoose(parts, ['mcp', slug, descriptor.method]) ||
        segmentsEqualLoose(parts, ['mcp', slug, descriptor.mcp.toolName]) ||
        segmentsEqualLoose(parts, ['mcp', descriptor.mcp.serverName, descriptor.method]) ||
        segmentsEqualLoose(parts, ['mcp', descriptor.mcp.serverName, descriptor.mcp.toolName]) ||
        segmentsEqualLoose(parts, [slug, descriptor.method]) ||
        segmentsEqualLoose(parts, [slug, descriptor.mcp.toolName]) ||
        segmentsEqualLoose(parts, [descriptor.mcp.serverName, descriptor.mcp.toolName])
      ) {
        return true
      }
      return false
    }
    const ns =
      descriptor.namespace === 'store' || descriptor.namespace === 'agents'
        ? descriptor.namespace
        : 'tools'
    return (
      segmentsEqualLoose(parts, [ns, descriptor.method]) ||
      segmentsEqualLoose(parts, [ns, descriptor.name])
    )
  }

  const loose = normalizeLooseIdentifier(ref)
  if (!loose) return false
  if (normalizeLooseIdentifier(descriptor.name) === loose) return true
  if (
    descriptor.namespace !== 'store' &&
    descriptor.namespace !== 'agents' &&
    normalizeLooseIdentifier(descriptor.method) === loose
  ) {
    return true
  }
  if (descriptor.mcp !== undefined && normalizeLooseIdentifier(descriptor.mcp.toolName) === loose) {
    return true
  }
  return false
}

/**
 * Concurrency-bounded nested tool runner decoupled from concrete `ToolRegistry` internals.
 *
 * - Reuses `AsyncRwLock` from `../../governance/async-rw-lock` (max 6 concurrent reads,
 *   exclusive barrier for writes).
 * - Stamps `parentToolCallId` and `nestedCall` (`start | delta | end | paused_approval`) onto
 *   live `ToolOutputDelta` frames so the renderer can display nested progress under `RunCode`.
 * - Tracks cumulative `innerRawBytes` for Code Mode token-savings telemetry.
 * - Emits content-free child `tool_execution` telemetry spans when `TelemetryContext` is supplied.
 */
function createNestedToolCallRunner(
  options: NestedToolCallRunnerOptions
): ManagedNestedToolCallRunner {
  const rwLock = new AsyncRwLock(options.maxConcurrentReads ?? MAX_PARALLEL_CALLS)
  let innerRawBytes = 0
  let lastRawDescriptors: readonly CodeModeToolDescriptor[] | undefined
  let lastBoundDescriptors: readonly CodeModeToolDescriptor[] | undefined

  const listDescriptors = async (): Promise<readonly CodeModeToolDescriptor[]> => {
    const all = await options.dispatch.listDescriptors()
    if (
      lastRawDescriptors !== undefined &&
      lastBoundDescriptors !== undefined &&
      sameDescriptorList(lastRawDescriptors, all)
    ) {
      return lastBoundDescriptors
    }
    const bound = bindCodeModeDescriptors(all)
    lastRawDescriptors = [...all]
    lastBoundDescriptors = bound
    return bound
  }

  return {
    getInnerRawBytes: () => innerRawBytes,
    resetMetrics: () => {
      innerRawBytes = 0
    },

    listDescriptors,

    async searchTools(
      query?: string,
      searchOptions?: CodeModeToolSearchOptions,
      catalog?: readonly CodeModeToolDescriptor[]
    ): Promise<readonly CodeModeToolDescriptor[]> {
      const descriptors = catalog ?? (await listDescriptors())
      const filtered = descriptors.filter((descriptor) => {
        if (
          searchOptions?.namespace !== undefined &&
          descriptor.namespace !== searchOptions.namespace
        ) {
          return false
        }
        if (searchOptions?.serverName !== undefined) {
          const targetServer = searchOptions.serverName.trim().toLowerCase()
          const serverName = descriptor.mcp?.serverName.toLowerCase()
          const serverSlug = descriptor.mcp?.serverSlug?.toLowerCase()
          if (serverName !== targetServer && serverSlug !== targetServer) return false
        }
        if (
          searchOptions?.readOnly !== undefined &&
          descriptor.readOnly !== searchOptions.readOnly
        ) {
          return false
        }
        return true
      })

      const trimmed = query?.trim()
      let ordered: readonly CodeModeToolDescriptor[]
      if (trimmed) {
        const result =
          filtered.length === descriptors.length
            ? getOrCreateCatalogBm25Index(descriptors).search(trimmed)
            : searchHybridBm25(filtered.map(toCodeModeBm25Document), trimmed)
        ordered = result.ranked.map((hit) => hit.item)
      } else {
        ordered = filtered
      }

      if (searchOptions?.limit !== undefined && Number.isFinite(searchOptions.limit)) {
        return ordered.slice(0, Math.max(1, Math.trunc(searchOptions.limit)))
      }
      return ordered
    },

    async describeTool(
      nameOrRef: string,
      catalog?: readonly CodeModeToolDescriptor[]
    ): Promise<CodeModeToolDescriptor | undefined> {
      const ref = nameOrRef.trim()
      if (!ref) return undefined
      const descriptors = catalog ?? (await listDescriptors())
      // An executable path takes precedence over a raw MCP alias with the same spelling.
      const exact = descriptors.find((descriptor) => codeModeToolPath(descriptor) === ref)
      if (exact) return exact
      const normalizedRef = ref.toLowerCase()
      const matches = descriptors.filter((descriptor) =>
        matchDescriptorRef(descriptor, normalizedRef)
      )
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) return undefined
      const looseMatches = descriptors.filter((descriptor) =>
        matchDescriptorRefLoose(descriptor, ref)
      )
      return looseMatches.length === 1 ? looseMatches[0] : undefined
    },

    async preflight(request: NestedToolCallRequest): Promise<CodeModeApprovalPreflight> {
      request.signal.throwIfAborted()
      const toolCallId = request.toolCallId ?? randomUUID()
      const call: ToolCall = {
        toolCallId,
        toolName: request.toolName,
        input: request.input
      }
      const decision = await options.dispatch.preflight(call, request.signal)
      if (decision.status === 'needs_approval') {
        const deltaSink = request.onOutputDelta ?? options.onOutputDelta
        safeEmitDelta(deltaSink, {
          toolCallId,
          toolName: request.toolName,
          stream: 'preview',
          delta: '',
          parentToolCallId: request.parentToolCallId,
          nestedCall: {
            toolCallId,
            toolName: request.toolName,
            phase: 'paused_approval',
            summary: decision.reason
          }
        })
      }
      return decision
    },

    async invoke(request: NestedToolCallRequest): Promise<NestedToolCallResult> {
      request.signal.throwIfAborted()
      const toolCallId = request.toolCallId ?? randomUUID()
      const call: ToolCall = {
        toolCallId,
        toolName: request.toolName,
        input: request.input
      }
      const parallel = options.dispatch.isConcurrencySafe(request.toolName, request.input)
      const deltaSink = request.onOutputDelta ?? options.onOutputDelta
      const telemetry = request.telemetry ?? options.telemetry

      const runLocked = async (): Promise<NestedToolCallResult> => {
        request.signal.throwIfAborted()
        const startedPerf = telemetryNowMs()
        const spanId = telemetry !== undefined ? createTelemetryId('tool') : undefined
        if (telemetry !== undefined && spanId !== undefined) {
          const spanStart: TelemetrySpanStart = {
            traceId: telemetry.traceId,
            spanId,
            kind: 'tool_execution',
            name: request.toolName,
            startedAtMs: startedPerf,
            toolName: request.toolName
          }
          if (telemetry.parentSpanId !== undefined) {
            spanStart.parentSpanId = telemetry.parentSpanId
          }
          safeEmitSpanStart(telemetry, spanStart)
        }

        safeEmitDelta(deltaSink, {
          toolCallId,
          toolName: request.toolName,
          stream: 'preview',
          delta: '',
          parentToolCallId: request.parentToolCallId,
          nestedCall: {
            toolCallId,
            toolName: request.toolName,
            phase: 'start'
          }
        })

        const forwardDelta = (delta: ToolOutputDelta): void => {
          safeEmitDelta(deltaSink, {
            ...delta,
            parentToolCallId: request.parentToolCallId,
            nestedCall: {
              toolCallId,
              toolName: request.toolName,
              phase: 'delta'
            }
          })
        }

        try {
          const execution = await options.dispatch.execute(
            call,
            request.signal,
            deltaSink ? forwardDelta : undefined,
            request.preApproved
          )
          const finishedPerf = telemetryNowMs()
          const durationMs =
            execution.trace.durationMs ?? Math.max(0, Math.round(finishedPerf - startedPerf))
          const rawBytes = measureExecutionRawBytes(execution)
          innerRawBytes += rawBytes

          safeEmitDelta(deltaSink, {
            toolCallId,
            toolName: request.toolName,
            stream: 'preview',
            delta: '',
            parentToolCallId: request.parentToolCallId,
            nestedCall: {
              toolCallId,
              toolName: request.toolName,
              phase: 'end',
              isError: execution.result.isError,
              durationMs,
              summary: summarizeOutput(execution.result.output)
            }
          })

          if (telemetry !== undefined && spanId !== undefined) {
            const spanEnd: TelemetrySpanEnd = {
              traceId: telemetry.traceId,
              spanId,
              kind: 'tool_execution',
              name: request.toolName,
              startedAtMs: startedPerf,
              finishedAtMs: finishedPerf,
              durationMs,
              status: execution.result.isError ? 'error' : 'ok',
              toolName: request.toolName
            }
            if (telemetry.parentSpanId !== undefined) {
              spanEnd.parentSpanId = telemetry.parentSpanId
            }
            if (execution.trace.errorKind !== undefined) {
              spanEnd.errorKind = execution.trace.errorKind
            }
            safeEmitSpanEnd(telemetry, spanEnd)
          }

          const nestedResult: MutableNestedToolCallResult = {
            toolCallId,
            toolName: request.toolName,
            output: execution.result.output,
            isError: execution.result.isError,
            durationMs,
            rawBytes,
            effectiveInput: execution.trace.input
          }
          if (execution.structuredContent !== undefined) {
            nestedResult.structuredContent = execution.structuredContent
          }
          if (execution.trace.details !== undefined) {
            nestedResult.details = execution.trace.details
          }
          if (execution.trace.errorKind !== undefined) {
            nestedResult.errorKind = execution.trace.errorKind
          }
          return nestedResult
        } catch (error) {
          const finishedPerf = telemetryNowMs()
          const durationMs = Math.max(0, Math.round(finishedPerf - startedPerf))
          if (telemetry !== undefined && spanId !== undefined) {
            const spanEnd: TelemetrySpanEnd = {
              traceId: telemetry.traceId,
              spanId,
              kind: 'tool_execution',
              name: request.toolName,
              startedAtMs: startedPerf,
              finishedAtMs: finishedPerf,
              durationMs,
              status: request.signal.aborted ? 'aborted' : 'error',
              toolName: request.toolName,
              errorKind: request.signal.aborted ? 'aborted' : 'execution'
            }
            if (telemetry.parentSpanId !== undefined) {
              spanEnd.parentSpanId = telemetry.parentSpanId
            }
            safeEmitSpanEnd(telemetry, spanEnd)
          }
          safeEmitDelta(deltaSink, {
            toolCallId,
            toolName: request.toolName,
            stream: 'preview',
            delta: '',
            parentToolCallId: request.parentToolCallId,
            nestedCall: {
              toolCallId,
              toolName: request.toolName,
              phase: 'end',
              isError: true,
              durationMs,
              summary: error instanceof Error ? summarizeOutput(error.message) : 'Execution failed.'
            }
          })
          throw error
        }
      }

      return parallel ? rwLock.withReadLock(runLocked) : rwLock.withWriteLock(runLocked)
    }
  }
}

export {
  type CodeModeApprovalPreflight,
  type CodeModeApprovalPromptHost,
  type CodeModeToolSearchOptions,
  createNestedToolCallRunner,
  type ManagedNestedToolCallRunner,
  type NestedToolCallDispatch,
  type NestedToolCallRequest,
  type NestedToolCallResult,
  type NestedToolCallRunner,
  type NestedToolCallRunnerOptions
}
