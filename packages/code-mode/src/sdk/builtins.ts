import type { JsonObject, JsonValue } from '@mico/ai-providers'
import { SUBAGENT_MESSAGE_KINDS } from '@mico/protocol'
import {
  CallMcpToolOutputSchema,
  getSendAgentDeclarationSchema,
  getSpawnAgentSpecDeclarationSchema,
  ManagedWaitAgentsInputSchema,
  type SpawnAgentDeclarationOptions,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import { isPlainJsonObject, JsonObjectSchema } from '../contracts/limits'
import { AGENT_OPS, type CodeModeAgentOp, type CodeModeStoreOp, STORE_OPS } from '../contracts/rpc'
import type { CodeModeToolDescriptor } from '../ports/descriptor'
import { jsonSchemaToTypeScript } from '../schema/schema-to-ts'

const zodJsonSchemaCache = {
  input: new WeakMap<z.ZodType, JsonObject>(),
  output: new WeakMap<z.ZodType, JsonObject>()
}

function deepFreezeJsonValue(value: JsonValue): void {
  if (Array.isArray(value)) {
    if (Object.isFrozen(value)) return
    for (const item of value) {
      deepFreezeJsonValue(item)
    }
    Object.freeze(value)
    return
  }
  if (isPlainJsonObject(value)) {
    if (Object.isFrozen(value)) return
    for (const child of Object.values(value)) {
      deepFreezeJsonValue(child)
    }
    Object.freeze(value)
  }
}

/** Projects a Zod schema onto a deep-frozen, WeakMap-cached JSON Schema for the given IO mode. */
function toZodJsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonObject {
  const cache = zodJsonSchemaCache[io]
  const cached = cache.get(schema)
  if (cached !== undefined) return cached
  const { $schema: _omitted, ...raw } = z.toJSONSchema(schema, { io })
  const parsed = JsonObjectSchema.parse(raw)
  deepFreezeJsonValue(parsed)
  cache.set(schema, parsed)
  return parsed
}

// The SDK receives the same envelope as CallMcpTool, plus optional structured data.
const CALL_MCP_TOOL_OUTPUT_SCHEMA = toZodJsonSchema(CallMcpToolOutputSchema, 'output')
const MCP_RESULT_DECLARATION = `type McpToolResult = ${jsonSchemaToTypeScript(CALL_MCP_TOOL_OUTPUT_SCHEMA)};`

type AgentSdkOptions = Pick<
  SpawnAgentDeclarationOptions,
  'managedDelegation' | 'foregroundOnly' | 'coordination'
>

type AgentDeclaration = { types?: string[]; signature: string }

const agentInputTsCache = new WeakMap<z.ZodType, string>()
const agentDeclarationCache = new Map<string, AgentDeclaration>()
const agentDescriptorCache = new Map<string, CodeModeToolDescriptor>()

function agentOptionsKey(options: AgentSdkOptions): string {
  return [
    options.managedDelegation === true,
    options.foregroundOnly === true,
    options.coordination !== false
  ].join(':')
}

function assignmentField(options: AgentSdkOptions): string {
  return options.coordination === false ? '' : 'assignmentId?: string; '
}

function isStoreOp(method: string): method is CodeModeStoreOp {
  for (const op of STORE_OPS) {
    if (op === method) return true
  }
  return false
}

function isAgentOp(method: string): method is CodeModeAgentOp {
  for (const op of AGENT_OPS) {
    if (op === method) return true
  }
  return false
}

function resolveAgentOps(
  includeAgents: boolean | readonly CodeModeAgentOp[] | undefined
): readonly CodeModeAgentOp[] {
  if (includeAgents === true) return AGENT_OPS
  if (!includeAgents || includeAgents.length === 0) return []
  return includeAgents
}

function agentInput(schema: z.ZodType): string {
  const cached = agentInputTsCache.get(schema)
  if (cached !== undefined) return cached
  const rendered = jsonSchemaToTypeScript(toZodJsonSchema(schema, 'input'))
  agentInputTsCache.set(schema, rendered)
  return rendered
}

// The bridge represents the single-task/batch refinement that JSON Schema cannot express here.
function spawnDeclaration(options: AgentSdkOptions): AgentDeclaration {
  const taskSchema = getSpawnAgentSpecDeclarationSchema(options)
  const permissions = '"sandboxMode" | "approvalMode"'
  const shared = options.managedDelegation
    ? permissions
    : `${permissions} | "maxSteps" | "timeoutMs"`
  const modes = options.foregroundOnly ? '' : ' & { background?: boolean; detached?: boolean }'
  const key = options.coordination !== false && !options.foregroundOnly ? 'key?: string; ' : ''
  return {
    types: [
      `  type SpawnTask = ${agentInput(taskSchema)};`,
      `  type SpawnBatch = Pick<SpawnTask, ${shared}> & { agents: SpawnTask[]; task?: never };`,
      `  type SpawnInput = ((SpawnTask & { agents?: never }) | SpawnBatch)${modes};`
    ],
    signature: `spawn(input: SpawnInput): Promise<{ runs: Array<{ runId: string; ${assignmentField(options)}${key}role: string; state: string; status: string; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string }>; launchErrors?: Array<{ index: number; role: string; title?: string; error: string }> }>`
  }
}

function agentDeclaration(op: CodeModeAgentOp, options: AgentSdkOptions): AgentDeclaration {
  const cacheKey = `${op}:${agentOptionsKey(options)}`
  const cached = agentDeclarationCache.get(cacheKey)
  if (cached !== undefined) return cached
  const assignment = assignmentField(options)
  const declarations = {
    get spawn() {
      return spawnDeclaration(options)
    },
    get send() {
      const id =
        options.coordination !== false && !options.foregroundOnly ? 'messageId?: string; ' : ''
      return {
        signature: `send(input: ${agentInput(getSendAgentDeclarationSchema(options))}): Promise<{ runId: string; ${assignment}${id}role: string; state: string; delivery: string; summary?: string; error?: string }>`
      }
    },
    get wait() {
      const input = options.managedDelegation ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema
      const fields =
        options.coordination === false
          ? 'kind: "note" | "blocked"'
          : `kind: ${SUBAGENT_MESSAGE_KINDS.map((kind) => JSON.stringify(kind)).join(' | ')}; replyTo?: string; references?: string[]`
      return {
        types: [
          `  type WaitResult = { runId: string; ${assignment}role: string; state: string; stepsUsed: number; summary?: string; artifactHandle?: string; structuredOutput?: JsonValue; error?: string };`,
          `  type WorkerMessage = { runId: string; ${assignment}message: string; messageId?: string; ${fields} };`
        ],
        signature: `wait(input: ${agentInput(input)}): Promise<{ completed: WaitResult[]; pending: WaitResult[]; messages?: WorkerMessage[]; interrupted?: boolean; timedOut: boolean }>`
      }
    },
    get stop() {
      return {
        signature: `stop(input: ${agentInput(StopAgentInputSchema)} & { mode?: "wrap_up" | "abort" }): Promise<{ runId: string; state: string; summary?: string }>`
      }
    },
    list: {
      signature: `list(filter?: { state?: string; role?: string }): Promise<Array<{ runId: string; ${assignment}role: string; state: string }>>`
    }
  } satisfies Record<CodeModeAgentOp, AgentDeclaration>
  const computed = declarations[op]
  agentDeclarationCache.set(cacheKey, computed)
  return computed
}

const STORE_DECLARATIONS = {
  get: '  function get(key: string): Promise<JsonValue | null>;',
  set: '  function set(key: string, value: JsonValue): Promise<void>;',
  delete: '  function delete(key: string): Promise<boolean>;',
  keys: '  function keys(prefix?: string): Promise<string[]>;'
} satisfies Record<CodeModeStoreOp, string>

const STORE_COMPACT_SIGNATURES = {
  get: 'store.get(key: string): Promise<JsonValue | null>',
  set: 'store.set(key: string, value: JsonValue): Promise<void>',
  delete: 'store.delete(key: string): Promise<boolean>',
  keys: 'store.keys(prefix?: string): Promise<string[]>'
} satisfies Record<CodeModeStoreOp, string>

const STORE_DESCRIPTORS = {
  get: {
    name: 'store.get',
    namespace: 'store',
    method: 'get',
    description:
      'Get a persisted JSON value by key from the branch-scoped Code Mode store (returns null if unset).',
    readOnly: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Store key name.' } },
      required: ['key']
    },
    outputSchema: {
      description: 'Stored JSON value, or null if the key is unset.'
    }
  },
  set: {
    name: 'store.set',
    namespace: 'store',
    method: 'set',
    description:
      'Stage a JSON value under key in the branch-scoped Code Mode store (commits atomically on RunCode success).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Store key name.' },
        value: { description: 'JSON-serializable value to store.' }
      },
      required: ['key', 'value']
    },
    outputSchema: { type: 'null' }
  },
  delete: {
    name: 'store.delete',
    namespace: 'store',
    method: 'delete',
    description:
      'Stage removal of a key from the branch-scoped Code Mode store (returns true if the key existed).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Store key name.' } },
      required: ['key']
    },
    outputSchema: { type: 'boolean' }
  },
  keys: {
    name: 'store.keys',
    namespace: 'store',
    method: 'keys',
    description:
      'List keys in the branch-scoped Code Mode store, optionally filtered by key prefix.',
    readOnly: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { prefix: { type: 'string', description: 'Optional key prefix filter.' } }
    },
    outputSchema: { type: 'array', items: { type: 'string' } }
  }
} satisfies Record<CodeModeStoreOp, CodeModeToolDescriptor>

function buildAgentDescriptor(
  op: CodeModeAgentOp,
  options: AgentSdkOptions
): CodeModeToolDescriptor {
  const cacheKey = `${op}:${agentOptionsKey(options)}`
  const cached = agentDescriptorCache.get(cacheKey)
  if (cached !== undefined) return cached

  let computed: CodeModeToolDescriptor
  const live = options.coordination !== false && !options.foregroundOnly
  if (op === 'list') {
    computed = {
      name: 'agents.list',
      namespace: 'agents',
      method: 'list',
      description: 'List subagent runs in this session, optionally filtered by state or role.',
      readOnly: true,
      idempotent: true,
      inputSchema: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          role: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            runId: { type: 'string' },
            ...(options.coordination !== false && { assignmentId: { type: 'string' } }),
            role: { type: 'string' },
            state: { type: 'string' }
          },
          required: ['runId', 'role', 'state']
        }
      }
    }
  } else if (op === 'spawn') {
    computed = {
      name: 'agents.spawn',
      namespace: 'agents',
      method: 'spawn',
      description: live
        ? 'Spawn a batch. Set shareFrom on each recipient to receive findings from named keys in the same batch.'
        : 'Spawn one subagent or a parallel batch via agents: [...].',
      readOnly: false,
      inputSchema: toZodJsonSchema(getSpawnAgentSpecDeclarationSchema(options), 'input')
    }
  } else if (op === 'send') {
    computed = {
      name: 'agents.send',
      namespace: 'agents',
      method: 'send',
      description: options.foregroundOnly
        ? 'Resume a settled worker with its persisted history.'
        : live
          ? 'Inform, steer or ask a live worker. Use followUp with ask to track its response. Reply with replyTo set to the question messageId. Resume settled work explicitly.'
          : 'Send a steering message, reply, or resume prompt to a subagent run.',
      readOnly: false,
      inputSchema: toZodJsonSchema(getSendAgentDeclarationSchema(options), 'input')
    }
  } else if (op === 'wait') {
    computed = {
      name: 'agents.wait',
      namespace: 'agents',
      method: 'wait',
      description: 'Wait for background subagent runs to settle or deliver messages.',
      readOnly: true,
      inputSchema: toZodJsonSchema(
        options.managedDelegation ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema,
        'input'
      )
    }
  } else {
    computed = {
      name: 'agents.stop',
      namespace: 'agents',
      method: 'stop',
      description: 'Stop a running subagent immediately (abort) or request a wrap-up summary.',
      readOnly: false,
      inputSchema: toZodJsonSchema(StopAgentInputSchema, 'input')
    }
  }
  agentDescriptorCache.set(cacheKey, computed)
  return computed
}

/**
 * Builds synthetic discovery descriptors for built-in Code Mode namespaces (`store.*`, `agents.*`)
 * so `searchTools()`, `describe()`, and `api(...)` return exact typed declarations for them.
 */
function buildSyntheticSdkDescriptors(
  options: AgentSdkOptions & {
    readonly includeStore?: boolean
    readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
  }
): CodeModeToolDescriptor[] {
  const synthetic: CodeModeToolDescriptor[] = []
  if (options.includeStore) {
    for (const op of STORE_OPS) {
      synthetic.push(STORE_DESCRIPTORS[op])
    }
  }
  for (const op of resolveAgentOps(options.includeAgents)) {
    synthetic.push(buildAgentDescriptor(op, options))
  }
  return synthetic
}

export {
  type AgentDeclaration,
  type AgentSdkOptions,
  agentDeclaration,
  agentOptionsKey,
  assignmentField,
  buildAgentDescriptor,
  buildSyntheticSdkDescriptors,
  CALL_MCP_TOOL_OUTPUT_SCHEMA,
  isAgentOp,
  isStoreOp,
  MCP_RESULT_DECLARATION,
  resolveAgentOps,
  STORE_COMPACT_SIGNATURES,
  STORE_DECLARATIONS,
  STORE_DESCRIPTORS,
  spawnDeclaration,
  toZodJsonSchema
}
