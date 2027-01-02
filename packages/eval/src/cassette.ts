import { createHash } from 'node:crypto'
import {
  isProviderFinish,
  type CacheRetention,
  type ChatProvider,
  type ChatProviderStreamInput,
  type DiscoverableProviderId,
  type ProviderFinishReason,
  type ProviderStreamPart,
  type ProviderUsage,
  type ThinkingSelection
} from '@mico/ai-providers'
import type { ToolInterceptors } from '@mico/coding-agent'

const BUILTIN_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const BUILTIN_SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

interface EvalCassetteToolOutput {
  readonly output: string
  readonly isError: boolean
}

interface EvalCassetteStep {
  readonly stepIndex: number
  readonly requestSha256: string
  readonly messageCount: number
  readonly thinkingEffort: ThinkingSelection
  readonly cacheRetention?: CacheRetention
  readonly parts: readonly ProviderStreamPart[]
  readonly usage?: ProviderUsage
  readonly finishReason?: ProviderFinishReason
}

interface EvalCassette {
  readonly schemaVersion: 1
  readonly recordedAt: string
  readonly modelId: string
  readonly steps: readonly EvalCassetteStep[]
  readonly toolOutputs: Readonly<Record<string, readonly EvalCassetteToolOutput[]>>
}

interface CreateRecordingProviderOptions {
  readonly modelId?: string
  readonly redactSecrets?: readonly string[]
}

interface RecordingProviderHandle {
  readonly provider: ChatProvider
  readonly getCassette: () => EvalCassette
}

interface ToolOutputReplaySummary {
  readonly replayed: number
  readonly misses: number
}

interface ToolOutputReplayInterceptorOptions {
  readonly onMiss?: 'allow' | 'block'
}

interface ToolOutputReplayInterceptorHandle {
  readonly interceptors: ToolInterceptors
  readonly getSummary: () => ToolOutputReplaySummary
}

interface MutableChatProvider {
  provider?: DiscoverableProviderId
  modelId?: string
  getProtocolCapabilities?: ChatProvider['getProtocolCapabilities']
  getModelCapabilities: ChatProvider['getModelCapabilities']
  stream: ChatProvider['stream']
}

interface MutableCassetteStep {
  readonly stepIndex: number
  readonly requestSha256: string
  readonly messageCount: number
  readonly thinkingEffort: ThinkingSelection
  cacheRetention?: CacheRetention
  readonly parts: ProviderStreamPart[]
  usage?: ProviderUsage
  finishReason?: ProviderFinishReason
}

/** Raised when a replay provider receives more model steps than were recorded in the cassette. */
class CassetteReplayExhaustedError extends Error {
  readonly stepIndex: number
  readonly recordedSteps: number

  constructor(stepIndex: number, recordedSteps: number) {
    super(
      `Cassette replay exhausted at step ${stepIndex + 1} (cassette contains ${recordedSteps} recorded step(s)).`
    )
    this.name = 'CassetteReplayExhaustedError'
    this.stepIndex = stepIndex
    this.recordedSteps = recordedSteps
  }
}

function redactPlainText(text: string, redactSecrets?: readonly string[]): string {
  let output = text
    .replace(BUILTIN_PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BUILTIN_SECRET_TOKEN_RE, '[REDACTED]')
  if (redactSecrets && redactSecrets.length > 0) {
    const ordered = [...redactSecrets]
      .filter((secret) => secret.length > 0)
      .sort((left, right) => right.length - left.length)
    for (const secret of ordered) {
      output = output.replaceAll(secret, '[REDACTED]')
    }
  }
  return output
}

function redactJsonStringValues(serializedJson: string, redactSecrets?: readonly string[]): string {
  return serializedJson.replace(
    /"(?:[^"\\]|\\.)*"(\s*:)?/g,
    (match: string, colon: string | undefined) => {
      if (colon !== undefined) return match
      const decoded = String(JSON.parse(match))
      const redacted = redactPlainText(decoded, redactSecrets)
      return redacted === decoded ? match : JSON.stringify(redacted)
    }
  )
}

function computeRedactedRequestSha256(
  input: ChatProviderStreamInput,
  redactSecrets?: readonly string[]
): string {
  const payload = {
    cacheRetention: input.cacheRetention ?? null,
    maxTokens: input.maxTokens ?? null,
    messages: input.messages,
    temperature: input.temperature ?? null,
    thinkingEffort: input.thinkingEffort,
    toolChoice: input.toolChoice ?? null,
    tools: input.tools ?? []
  }
  const redacted = redactJsonStringValues(JSON.stringify(payload), redactSecrets)
  return createHash('sha256').update(redacted, 'utf8').digest('hex')
}

function cloneAndRedactStreamPart(
  part: ProviderStreamPart,
  redactSecrets?: readonly string[]
): ProviderStreamPart {
  const serialized = JSON.stringify(part)
  const redacted = redactJsonStringValues(serialized, redactSecrets)
  if (redacted === serialized) {
    return structuredClone(part)
  }
  // SAFETY: `part` is a JSON-serializable ProviderStreamPart and redaction only rewrites
  // string literal values, preserving the exact discriminated union structure.
  return JSON.parse(redacted) as ProviderStreamPart
}

function snapshotStep(step: MutableCassetteStep): EvalCassetteStep {
  const copy: MutableCassetteStep = {
    stepIndex: step.stepIndex,
    requestSha256: step.requestSha256,
    messageCount: step.messageCount,
    thinkingEffort: step.thinkingEffort,
    parts: step.parts.map((part) => structuredClone(part))
  }
  if (step.cacheRetention !== undefined) copy.cacheRetention = step.cacheRetention
  if (step.usage !== undefined) copy.usage = structuredClone(step.usage)
  if (step.finishReason !== undefined) copy.finishReason = step.finishReason
  return copy
}

/**
 * Transparently wraps a `ChatProvider` to record redacted SHA-256 request digests,
 * complete stream events (text, reasoning, tool calls, finish + usage), and observed
 * tool outputs into a replayable `EvalCassette`.
 */
function createRecordingProvider(
  provider: ChatProvider,
  options: CreateRecordingProviderOptions = {}
): RecordingProviderHandle {
  const recordedAt = new Date().toISOString()
  const modelId = options.modelId ?? provider.modelId ?? 'unknown'
  const redactSecrets = options.redactSecrets
  const recordedSteps: MutableCassetteStep[] = []
  const toolOutputsByName = new Map<string, EvalCassetteToolOutput[]>()
  const seenToolCallIds = new Set<string>()

  function harvestToolOutputs(input: ChatProviderStreamInput): void {
    for (const message of input.messages) {
      if (message.role !== 'tool') continue
      for (const part of message.parts) {
        if (seenToolCallIds.has(part.toolCallId)) continue
        seenToolCallIds.add(part.toolCallId)
        const list = toolOutputsByName.get(part.toolName) ?? []
        list.push({
          output: redactPlainText(part.output, redactSecrets),
          isError: part.isError
        })
        toolOutputsByName.set(part.toolName, list)
      }
    }
  }

  const wrapped: MutableChatProvider = {
    modelId,
    getModelCapabilities: (signal) => provider.getModelCapabilities(signal),
    stream: async (input) => {
      harvestToolOutputs(input)
      const requestSha256 = computeRedactedRequestSha256(input, redactSecrets)
      const innerStream = await provider.stream(input)
      const stepRecord: MutableCassetteStep = {
        stepIndex: recordedSteps.length,
        requestSha256,
        messageCount: input.messages.length,
        thinkingEffort: input.thinkingEffort ?? 'none',
        parts: []
      }
      if (input.cacheRetention !== undefined) {
        stepRecord.cacheRetention = input.cacheRetention
      }
      recordedSteps.push(stepRecord)

      return (async function* (): AsyncIterable<ProviderStreamPart> {
        for await (const part of innerStream) {
          const recordedPart = cloneAndRedactStreamPart(part, redactSecrets)
          stepRecord.parts.push(recordedPart)
          if (isProviderFinish(recordedPart)) {
            stepRecord.finishReason = recordedPart.reason
            if (recordedPart.usage !== undefined) {
              stepRecord.usage = structuredClone(recordedPart.usage)
            }
          }
          yield part
        }
      })()
    }
  }
  if (provider.provider !== undefined) {
    wrapped.provider = provider.provider
  }
  if (provider.getProtocolCapabilities !== undefined) {
    const getProtocolCapabilities = provider.getProtocolCapabilities
    wrapped.getProtocolCapabilities = () => getProtocolCapabilities()
  }

  function getCassette(): EvalCassette {
    const toolOutputs: Record<string, readonly EvalCassetteToolOutput[]> = {}
    const sortedTools = [...toolOutputsByName.keys()].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0
    )
    for (const toolName of sortedTools) {
      const entries = toolOutputsByName.get(toolName) ?? []
      toolOutputs[toolName] = entries.map((entry) => ({
        output: entry.output,
        isError: entry.isError
      }))
    }

    return {
      schemaVersion: 1,
      recordedAt,
      modelId,
      steps: recordedSteps.map(snapshotStep),
      toolOutputs
    }
  }

  return { provider: wrapped, getCassette }
}

/**
 * Replays recorded `ProviderStreamPart` streams step-by-step with zero network I/O and
 * zero API cost. Throws `CassetteReplayExhaustedError` if invoked past recorded steps.
 */
function createReplayProvider(cassette: EvalCassette): ChatProvider {
  let stepCursor = 0

  return {
    modelId: cassette.modelId,
    getModelCapabilities: async () => null,
    stream: async (input) => {
      input.signal?.throwIfAborted()
      if (stepCursor >= cassette.steps.length) {
        throw new CassetteReplayExhaustedError(stepCursor, cassette.steps.length)
      }
      const step = cassette.steps[stepCursor]
      stepCursor += 1

      return (async function* (): AsyncIterable<ProviderStreamPart> {
        input.signal?.throwIfAborted()
        for (const part of step.parts) {
          input.signal?.throwIfAborted()
          const cloned = structuredClone(part)
          if (isProviderFinish(cloned) && cloned.usage?.outputTokens !== undefined) {
            input.onPerformanceMetrics?.({ outputTokens: cloned.usage.outputTokens })
          }
          yield cloned
        }
      })()
    }
  }
}

/** Converts a cassette's JSON `toolOutputs` record into a `Map` for `createToolOutputReplayInterceptor`. */
function cassetteToolOutputsToMap(
  cassette: EvalCassette
): Map<string, readonly EvalCassetteToolOutput[]> {
  const map = new Map<string, readonly EvalCassetteToolOutput[]>()
  for (const [toolName, outputs] of Object.entries(cassette.toolOutputs)) {
    map.set(
      toolName,
      outputs.map((entry) => ({ output: entry.output, isError: entry.isError }))
    )
  }
  return map
}

/**
 * EvalShift-style tool output replay interceptor: short-circuits recorded tool calls
 * before execution (zero side effects) and injects the historical `{ output, isError }`
 * payload in `afterToolCall`, enabling side-effect-free model swap regression checks.
 */
function createToolOutputReplayInterceptor(
  recordedOutputs: ReadonlyMap<string, readonly EvalCassetteToolOutput[]>,
  options: ToolOutputReplayInterceptorOptions = {}
): ToolOutputReplayInterceptorHandle {
  const onMiss = options.onMiss ?? 'allow'
  const queues = new Map<string, readonly EvalCassetteToolOutput[]>()
  for (const [toolName, outputs] of recordedOutputs.entries()) {
    queues.set(
      toolName,
      outputs.map((entry) => ({ output: entry.output, isError: entry.isError }))
    )
  }

  const cursors = new Map<string, number>()
  const pendingByToolCallId = new Map<string, EvalCassetteToolOutput>()
  let replayed = 0
  let misses = 0

  const interceptors: ToolInterceptors = {
    beforeToolCall: (context) => {
      const queue = queues.get(context.toolName)
      const cursor = cursors.get(context.toolName) ?? 0
      if (queue !== undefined && cursor < queue.length) {
        cursors.set(context.toolName, cursor + 1)
        pendingByToolCallId.set(context.toolCallId, queue[cursor])
        return {
          action: 'block',
          reason: `Cassette tool replay intercepted "${context.toolName}" call #${cursor + 1}.`
        }
      }

      misses += 1
      if (onMiss === 'block') {
        return {
          action: 'block',
          reason: `No recorded tool output available for "${context.toolName}" (call #${cursor + 1}).`
        }
      }
      return { action: 'allow' }
    },
    afterToolCall: (context) => {
      const recorded = pendingByToolCallId.get(context.toolCallId)
      if (recorded === undefined) return undefined
      pendingByToolCallId.delete(context.toolCallId)
      replayed += 1
      return {
        output: recorded.output,
        isError: recorded.isError
      }
    }
  }

  return {
    interceptors,
    getSummary: () => ({ replayed, misses })
  }
}

export {
  CassetteReplayExhaustedError,
  cassetteToolOutputsToMap,
  createRecordingProvider,
  createReplayProvider,
  createToolOutputReplayInterceptor
}
export type {
  CreateRecordingProviderOptions,
  EvalCassette,
  EvalCassetteStep,
  EvalCassetteToolOutput,
  RecordingProviderHandle,
  ToolOutputReplayInterceptorHandle,
  ToolOutputReplayInterceptorOptions,
  ToolOutputReplaySummary
}
