import type { ToolErrorKind } from '@mico/agent-core'
import type { ChatProviderTool, JsonObject, JsonValue } from '@mico/ai-providers'
import type { CodeModeNamespace, ToolOutputDeltaData } from '@mico/protocol'

import * as z from 'zod'
import {
  type BashCommandAnalyzer,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashGitAccessSummary,
  type BashNetworkDirection,
  type GitWriteScope,
  type ToolExecutionGrant,
  type ToolInput,
  type ToolOperation,
  ToolPermissionDeniedError
} from '../ports/tool-contract'

const MAX_READ_BYTES = 256 * 1024
const MAX_READ_LINES = 2_000
const MAX_WRITE_BYTES = 1024 * 1024
const MAX_BASH_OUTPUT_BYTES = 256 * 1024
const DEFAULT_BASH_TIMEOUT_MS = 120_000
// Bounds model history without changing complete tool results or persisted traces.
const MAX_TOOL_RESULT_HISTORY_BYTES = 64 * 1024

const JsonSchemaObjectValidator = z.record(z.string(), z.json())
const providerInputSchemaCache = new WeakMap<z.ZodType, JsonObject>()
const toolOutputSchemaCache = new WeakMap<z.ZodType, JsonObject>()
const MAX_FAST_CLONE_DEPTH = 64
const DEEP_FROZEN_CONTAINERS = new WeakSet<JsonObject | readonly JsonValue[]>()

function isDeepFrozenInput(input: ToolInput): boolean {
  return DEEP_FROZEN_CONTAINERS.has(input)
}

function isStringPrimitive(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isNumberPrimitive(value: JsonValue): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  if (value === null || Array.isArray(value) || !(value instanceof Object)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  if ('toJSON' in value && value.toJSON instanceof Function) {
    return false
  }
  return true
}

function fallbackJsonCloneFreeze<T extends JsonValue>(value: T): T {
  // SAFETY: JSON round-trip preserves JsonValue contract and freezes nested containers.
  const parsed = JSON.parse(JSON.stringify(value), (_key, current) => {
    if (current !== null && current instanceof Object) {
      Object.freeze(current)
      DEEP_FROZEN_CONTAINERS.add(current)
    }
    return current
  }) as T
  return parsed
}

function cloneAndFreezeJsonValue(value: JsonValue, depth: number): JsonValue | undefined {
  if (value === null || value === true || value === false || isStringPrimitive(value)) {
    return value
  }
  if (isNumberPrimitive(value)) {
    return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
  }
  if (!(value instanceof Object)) {
    return undefined
  }
  if (DEEP_FROZEN_CONTAINERS.has(value)) {
    return value
  }
  if (depth >= MAX_FAST_CLONE_DEPTH) {
    return fallbackJsonCloneFreeze(value)
  }
  if (Array.isArray(value)) {
    const copy: JsonValue[] = Array.from({ length: value.length })
    for (let index = 0; index < value.length; index += 1) {
      const cloned = cloneAndFreezeJsonValue(value[index], depth + 1)
      copy[index] = cloned === undefined ? null : cloned
    }
    Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(copy)
    return copy
  }
  if (isPlainJsonObject(value)) {
    const copy: JsonObject = {}
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (child === undefined || child instanceof Function) {
        continue
      }
      const cloned = cloneAndFreezeJsonValue(child, depth + 1)
      if (cloned !== undefined) {
        copy[key] = cloned
      }
    }
    const frozen = Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(frozen)
    return frozen
  }
  return fallbackJsonCloneFreeze(value)
}

/**
 * Clones and deep-freezes tool inputs while sharing immutable V8 strings by reference
 * (avoiding multi-megabyte `JSON.stringify`/`JSON.parse` churn on large `Write`/`Edit`
 * payloads) and returning already deep-frozen snapshots in `O(1)`.
 */
function freezeInput(input: ToolInput): ToolInput {
  if (DEEP_FROZEN_CONTAINERS.has(input)) {
    return input
  }
  if (isPlainJsonObject(input)) {
    const copy: ToolInput = {}
    for (const key of Object.keys(input)) {
      const child = input[key]
      if (child === undefined || child instanceof Function) {
        continue
      }
      const cloned = cloneAndFreezeJsonValue(child, 1)
      if (cloned !== undefined) {
        copy[key] = cloned
      }
    }
    const frozen = Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(frozen)
    return frozen
  }
  return fallbackJsonCloneFreeze(input)
}

/** The registry adds the executing tool's identity before publishing a fragment. */
type ToolOutputFragment = Pick<ToolOutputDeltaData, 'stream' | 'delta' | 'nestedCall'>
type ToolExecutionContext = {
  toolCallId: string
  cwd: string
  signal: AbortSignal
  readonly deniedReadPaths?: readonly string[]
  /** Authorized execution privileges granted by `ToolRegistry` strictly after permission checks pass. */
  readonly executionGrant?: ToolExecutionGrant
  /** Account for nested prompts against the current call's clocks and trace. */
  readonly approvalWait?: {
    readonly pauseTimer?: (reason: string) => () => void
    readonly onApprovalWaitChange?: (waiting: boolean) => void
  }
  /**
   * Observes output while the tool is still running. Tool completion remains the
   * authoritative, persisted trace; consumers must tolerate dropped deltas.
   */
  onOutputDelta?: (delta: ToolOutputFragment) => void
  /** Controlled recursive dispatch through the same registry (inherits active policy and hooks). */
  readonly invokeSiblingTool?: (toolName: string, input: JsonObject) => Promise<ToolExecutionResult>
}
type ToolExecutionResult = {
  output: string
  details?: JsonValue
  structuredContent?: JsonValue
}

type CodeModeToolMetadata = {
  readonly namespace?: CodeModeNamespace
  readonly method?: string
  readonly hidden?: boolean
  /** Discovery hint for tools whose read-only status is independent of input. Never grants access. */
  readonly readOnly?: boolean
}

class ToolValidationError extends Error {
  readonly errorKind: ToolErrorKind = 'validation'

  constructor(message: string) {
    super(message)
    this.name = 'ToolValidationError'
  }
}

type ToolExecutionFailureOptions = {
  errorKind?: ToolErrorKind
  details?: JsonValue
}

class ToolExecutionFailureError extends Error {
  readonly errorKind: ToolErrorKind
  readonly details?: JsonValue

  constructor(message: string, options: ToolExecutionFailureOptions = {}) {
    super(message)
    this.name = 'ToolExecutionFailureError'
    this.errorKind = options.errorKind ?? 'execution'
    if (options.details !== undefined) this.details = options.details
  }
}
/** A semantic rejection with a model-facing hint for recovering on retry. */
type ToolValidationFailure = { message: string }
/**
 * A tool in the Claude Code pattern: one Zod schema generates both the provider
 * JSON Schema and the runtime validation, safety is declared per invocation
 * (the parsed input, not just the tool), and semantic checks are layered above
 * schema conformance.
 */
type AgentTool<Input, Output = JsonValue> = {
  name: string
  description: string
  /** Concise one-line capability summary for prompt assembly. */
  promptSnippet?: string
  /** Behavioral guidelines emitted when this tool is active. */
  promptGuidelines?: readonly string[]
  /** Optional raw-argument normalizer applied before schema validation. */
  prepareArguments?: (raw: ToolInput) => ToolInput
  /** Fixed allowance for one output in model history; defaults to 64 KiB. */
  maxHistoryOutputBytes?: number
  /** Single source of truth; declare with z.strictObject so unknown keys reject. */
  inputSchema: z.ZodType<Input>
  /** Optional typed output schema projected into Code Mode `.d.ts` declarations. */
  outputSchema?: z.ZodType<Output>
  /** Optional pre-built output JSON Schema (overrides `outputSchema` projection). */
  outputJsonSchema?: JsonObject
  /** Optional Code Mode SDK namespace/method override or visibility flag. */
  codeMode?: CodeModeToolMetadata
  /** Per-call parallel-safety. Receive the parsed input: the same tool can be safe for some inputs and not others. */
  isConcurrencySafe: (input: Input) => boolean
  /** Per-call effects for authorization; unclassified operations require approval. */
  operation: (input: Input) => ToolOperation | Promise<ToolOperation>
  /** Semantic validation beyond schema conformance; runs after safeParse, before execute. */
  validateInput?: (
    input: Input,
    context: ToolExecutionContext
  ) => Promise<ToolValidationFailure | null>
  execute: (input: Input, context: ToolExecutionContext) => Promise<ToolExecutionResult>
}
/** An AgentTool with the safety annotations left to the fail-closed defaults. */
type AgentToolDefinition<Input, Output = JsonValue> = Omit<
  AgentTool<Input, Output>,
  'isConcurrencySafe' | 'operation'
> &
  Partial<Pick<AgentTool<Input, Output>, 'isConcurrencySafe' | 'operation'>>

// Fail closed: an unannotated tool runs serially and requires approval.
// A missing annotation costs performance, never safety.
const DEFAULT_CONCURRENCY_SAFE = (): boolean => false
const DEFAULT_OPERATION = (): ToolOperation => ({ kind: 'unknown' })

const SAFE_DEFAULTS = {
  isConcurrencySafe: DEFAULT_CONCURRENCY_SAFE,
  operation: DEFAULT_OPERATION
}

function defineAgentTool<Input, Output = JsonValue>(
  tool: AgentToolDefinition<Input, Output>
): AgentTool<Input, Output> {
  return { ...SAFE_DEFAULTS, ...tool }
}

/**
 * Projects the Zod schema onto a deep-frozen, WeakMap-cached provider-facing JSON Schema.
 * The `$schema` key is stripped so the payload stays a plain object like the provider APIs
 * expect; refinements are intentionally unrepresented (runtime validation owns them).
 */
function toProviderInputSchema<Input>(schema: z.ZodType<Input>): JsonObject {
  const cached = providerInputSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const { $schema: _omitted, ...jsonSchema } = z.toJSONSchema(schema, { io: 'input' })
  // SAFETY: JsonSchemaObjectValidator parsed every value as JSON before deep-freezing.
  const frozen = freezeInput(JsonSchemaObjectValidator.parse(jsonSchema) as JsonObject)
  providerInputSchemaCache.set(schema, frozen)
  return frozen
}

/** Projects a registered output contract onto a deep-frozen, WeakMap-cached JSON Schema. */
function toToolOutputJsonSchema<Output>(schema: z.ZodType<Output>): JsonObject {
  const cached = toolOutputSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const { $schema: _omitted, ...jsonSchema } = z.toJSONSchema(schema, { io: 'output' })
  // SAFETY: JsonSchemaObjectValidator parsed every value as JSON before deep-freezing.
  const frozen = freezeInput(JsonSchemaObjectValidator.parse(jsonSchema) as JsonObject)
  toolOutputSchemaCache.set(schema, frozen)
  return frozen
}

function emitToolOutputDelta(context: ToolExecutionContext, delta: ToolOutputFragment): void {
  try {
    context.onOutputDelta?.(delta)
  } catch {
    // Live UI observers are best-effort and must not affect tool execution.
  }
}

type RegisteredAgentTool = {
  definition: ChatProviderTool
  outputJsonSchema?: JsonObject
  codeMode?: CodeModeToolMetadata
  promptSnippet?: string
  promptGuidelines?: readonly string[]
  maxHistoryOutputBytes: number
  /**
   * Per-call evaluation against raw model input. Parse failure, a thrown
   * classification, or an unknown tool all fail closed to serial.
   */
  isConcurrencySafe: (input: ToolInput) => boolean
  prepare: (
    input: ToolInput,
    context: ToolExecutionContext
  ) => Promise<{
    operation: ToolOperation
    execute: (
      grant?: ToolExecutionGrant,
      executionContext?: ToolExecutionContext
    ) => Promise<ToolExecutionResult>
  }>
}

type CachedToolInputParse<Parsed> =
  | { readonly kind: 'parsed'; readonly result: z.ZodSafeParseResult<Parsed> }
  | { readonly kind: 'prepare_error'; readonly message: string }

function registerTool<Input, Output = JsonValue>(
  tool: AgentTool<Input, Output>
): RegisteredAgentTool {
  const hasCustomConcurrencyCheck = tool.isConcurrencySafe !== DEFAULT_CONCURRENCY_SAFE
  const parsedFrozenInputCache = new WeakMap<ToolInput, CachedToolInputParse<Input>>()

  const parseRawInput = (input: ToolInput, consumeCache: boolean): CachedToolInputParse<Input> => {
    const cacheable = isDeepFrozenInput(input)
    if (cacheable) {
      const cached = parsedFrozenInputCache.get(input)
      if (cached !== undefined) {
        if (consumeCache) {
          parsedFrozenInputCache.delete(input)
        }
        return cached
      }
    }

    let normalized = input
    if (tool.prepareArguments) {
      try {
        normalized = tool.prepareArguments(input)
      } catch (error) {
        const failure: CachedToolInputParse<Input> = {
          kind: 'prepare_error',
          message: error instanceof Error ? error.message : 'Invalid tool input.'
        }
        if (cacheable && !consumeCache) {
          parsedFrozenInputCache.set(input, failure)
        }
        return failure
      }
    }

    const entry: CachedToolInputParse<Input> = {
      kind: 'parsed',
      result: tool.inputSchema.safeParse(normalized)
    }
    if (cacheable && !consumeCache) {
      parsedFrozenInputCache.set(input, entry)
    }
    return entry
  }

  const registered: RegisteredAgentTool = {
    maxHistoryOutputBytes: tool.maxHistoryOutputBytes ?? MAX_TOOL_RESULT_HISTORY_BYTES,
    definition: {
      name: tool.name,
      description: tool.description,
      inputSchema: toProviderInputSchema(tool.inputSchema)
    },
    isConcurrencySafe(input) {
      if (!hasCustomConcurrencyCheck) return false
      try {
        const entry = parseRawInput(input, false)
        if (entry.kind === 'prepare_error' || !entry.result.success) return false
        return tool.isConcurrencySafe(entry.result.data)
      } catch {
        // If preparation or classification throws (e.g. an unparseable command string),
        // treat as not concurrency-safe to be conservative.
        return false
      }
    },
    async prepare(input, context) {
      const entry = parseRawInput(input, true)
      if (entry.kind === 'prepare_error') {
        throw new ToolValidationError(entry.message)
      }
      const parsed = entry.result
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
          .join('; ')
        // Model-facing: state the failure and the recovery, not just a code.
        throw new ToolValidationError(
          `Invalid tool input. ${issues}. Correct the arguments and retry.`
        )
      }
      let failure: ToolValidationFailure | null | undefined
      try {
        failure = await tool.validateInput?.(parsed.data, context)
      } catch (error) {
        if (context.signal.aborted) throw error
        if (error instanceof ToolValidationError) throw error
        throw new ToolValidationError(
          error instanceof Error ? error.message : 'Tool validation failed.'
        )
      }
      if (failure) throw new ToolValidationError(failure.message)
      let operation: ToolOperation = { kind: 'unknown' }
      try {
        operation = await tool.operation(parsed.data)
      } catch (error) {
        if (context.signal.aborted || error instanceof ToolValidationError) throw error
        // Unknown classifications require approval.
      }
      return {
        operation,
        execute: (grant, executionContext) => {
          const activeContext = executionContext ?? context
          return tool.execute(
            parsed.data,
            grant !== undefined ? { ...activeContext, executionGrant: grant } : activeContext
          )
        }
      }
    }
  }
  if (tool.outputJsonSchema !== undefined) {
    registered.outputJsonSchema = tool.outputJsonSchema
  } else if (tool.outputSchema !== undefined) {
    registered.outputJsonSchema = toToolOutputJsonSchema(tool.outputSchema)
  }
  if (tool.codeMode !== undefined) registered.codeMode = tool.codeMode
  if (tool.promptSnippet !== undefined) registered.promptSnippet = tool.promptSnippet
  if (tool.promptGuidelines !== undefined) registered.promptGuidelines = tool.promptGuidelines
  return registered
}

export {
  type AgentTool,
  type AgentToolDefinition,
  type BashCommandAnalyzer,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashGitAccessSummary,
  type BashNetworkDirection,
  type CodeModeToolMetadata,
  DEFAULT_BASH_TIMEOUT_MS,
  defineAgentTool,
  emitToolOutputDelta,
  freezeInput,
  type GitWriteScope,
  isDeepFrozenInput,
  MAX_BASH_OUTPUT_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_WRITE_BYTES,
  type RegisteredAgentTool,
  registerTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionFailureOptions,
  type ToolExecutionGrant,
  type ToolExecutionResult,
  type ToolInput,
  type ToolOperation,
  type ToolOutputFragment,
  ToolPermissionDeniedError,
  ToolValidationError,
  type ToolValidationFailure,
  toProviderInputSchema,
  toToolOutputJsonSchema
}
