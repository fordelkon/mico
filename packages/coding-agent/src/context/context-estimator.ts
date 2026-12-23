import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import type { ContextMeasurement, ContextTokenBreakdown } from '../contracts'

const MAX_SCHEMA_NODES = 100_000

const PROJECT_GUIDANCE_WRAPPER_PREFIX =
  'Context for the current user request; does not replace that request.'

const WORKSPACE_GUIDANCE_PREFIXES: readonly string[] = [
  'Project instructions supplied by the user',
  'Project instruction diagnostic for ',
  'Scoped project instructions from ',
  'Design tokens from ',
  'Workspace context snapshot',
  'Workspace snapshot ('
]

const SKILLS_AND_MCP_PREFIXES: readonly string[] = [
  'Available skills',
  'Skill instructions',
  'Skill discovery data for this request.',
  'The user explicitly invoked this skill.',
  'MCP tools are available',
  'MCP tools are unavailable',
  'MCP servers are unavailable',
  'Available MCP'
]

const RECALLED_MEMORY_PREFIXES: readonly string[] = [
  'Remembered user and project context',
  'Saved memory reference for this request.',
  'Historical conversation checkpoint',
  'Historical task progress from before the conversation checkpoint.',
  'Saved task handoff'
]

type ContextTokenBucket = keyof ContextTokenBreakdown

function createEmptyBreakdown(): ContextTokenBreakdown {
  return {
    systemAndTools: 0,
    workspaceGuidance: 0,
    skillsAndMcpCatalog: 0,
    recalledMemory: 0,
    conversationText: 0,
    toolObservations: 0,
    reasoning: 0
  }
}

function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => text.startsWith(prefix))
}

/**
 * Attributes injected `role: 'user'` context messages to their `claude-devtools` / `agentlint`
 * waterfall bucket based on Mico's untrusted-attribution headers.
 */
function classifyAttributedUserBucket(message: ChatProviderMessage): ContextTokenBucket | null {
  if (message.role !== 'user') return null
  const firstTextPart = message.parts.find((part) => part.type === 'text')
  if (!firstTextPart) return null

  const trimmed = firstTextPart.text.trimStart()
  const hasGuidanceWrapper = trimmed.startsWith(PROJECT_GUIDANCE_WRAPPER_PREFIX)
  const candidate = hasGuidanceWrapper
    ? trimmed.slice(PROJECT_GUIDANCE_WRAPPER_PREFIX.length).trimStart()
    : trimmed

  if (startsWithAny(candidate, WORKSPACE_GUIDANCE_PREFIXES)) return 'workspaceGuidance'
  if (startsWithAny(candidate, SKILLS_AND_MCP_PREFIXES)) return 'skillsAndMcpCatalog'
  if (startsWithAny(candidate, RECALLED_MEMORY_PREFIXES)) return 'recalledMemory'
  if (hasGuidanceWrapper) return 'workspaceGuidance'
  return null
}

function estimateTextTokens(text: string): number {
  let ascii = 0
  let nonAscii = 0
  for (const codepoint of text) {
    if (codepoint.codePointAt(0)! <= 0x7f) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(ascii / 4 + nonAscii)
}

/**
 * Adjusts `estimatedInputTokens` and its matching `breakdown` bucket atomically so callers
 * splicing optional context items (`catalog`, `handoff`, `verifyChanges`) preserve the exact
 * additive invariant (`sum(breakdown) === estimatedInputTokens`).
 */
function addContextMeasurementBucket(
  measurement: ContextMeasurement,
  bucket: keyof ContextTokenBreakdown,
  deltaTokens: number
): void {
  if (!Number.isFinite(deltaTokens)) return
  const delta = Math.trunc(deltaTokens)
  if (delta === 0) return

  if (measurement.breakdown) {
    if (delta > 0) {
      measurement.estimatedInputTokens += delta
      measurement.breakdown[bucket] += delta
    } else {
      const applied = -Math.min(
        measurement.breakdown[bucket],
        measurement.estimatedInputTokens,
        -delta
      )
      measurement.estimatedInputTokens += applied
      measurement.breakdown[bucket] += applied
    }
    return
  }

  measurement.estimatedInputTokens = Math.max(0, measurement.estimatedInputTokens + delta)
}

/**
 * Application projection only: excludes provider framing, metadata and hidden Responses state.
 * Computes a `claude-devtools`-style 7-bucket breakdown whose values sum identically to
 * `estimatedInputTokens`.
 */
function estimatePreparedContextTokens(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] = []
): ContextMeasurement {
  const breakdown = createEmptyBreakdown()
  let estimatedInputTokens = 0
  const count = (bucket: ContextTokenBucket, text: string): void => {
    const tokens = estimateTextTokens(text)
    estimatedInputTokens += tokens
    breakdown[bucket] += tokens
  }

  for (const message of messages) {
    const roleBucket: ContextTokenBucket =
      message.role === 'system'
        ? 'systemAndTools'
        : message.role === 'tool'
          ? 'toolObservations'
          : (classifyAttributedUserBucket(message) ?? 'conversationText')
    count(roleBucket, message.role)

    for (const part of message.parts) {
      if (part.type === 'text') {
        count(roleBucket, part.text)
      } else if (part.type === 'reasoning') {
        count('reasoning', part.text)
      } else {
        count('toolObservations', part.toolName)
        count('toolObservations', part.type === 'tool-call' ? part.argumentsJson : part.output)
      }
    }
  }

  let schemaTruncated = false
  // Keep the optional display detail bounded even for hosts with large custom tool sets.
  const toolDefinitions: ContextMeasurement['toolDefinitions'] =
    tools.length && tools.length <= 128 ? [] : undefined
  for (const tool of tools) {
    const before = estimatedInputTokens
    count('systemAndTools', tool.name)
    count('systemAndTools', tool.description)
    // Iterative traversal avoids stack overflow and serialization of large schemas.
    const pending: unknown[] = [tool.inputSchema]
    let visited = 0
    while (pending.length && visited < MAX_SCHEMA_NODES) {
      const value = pending.pop()
      visited += 1
      if (!(value instanceof Object)) count('systemAndTools', JSON.stringify(value) ?? '')
      else if (Array.isArray(value)) {
        const remaining = MAX_SCHEMA_NODES - visited - pending.length
        if (value.length > remaining) schemaTruncated = true
        pending.push(...value.slice(0, remaining))
      } else {
        const entries = Object.entries(value)
        const remaining = MAX_SCHEMA_NODES - visited - pending.length
        if (entries.length > remaining) schemaTruncated = true
        for (const [key, child] of entries.slice(0, remaining)) {
          count('systemAndTools', key)
          pending.push(child)
        }
      }
    }
    schemaTruncated ||= pending.length > 0
    toolDefinitions?.push({ name: tool.name.slice(0, 128), tokens: estimatedInputTokens - before })
  }

  const measurement: ContextMeasurement = {
    policyId: 'unicode-heuristic-v1',
    estimatedInputTokens,
    breakdown
  }
  if (schemaTruncated) measurement.schemaTruncated = true
  if (toolDefinitions) measurement.toolDefinitions = toolDefinitions
  return measurement
}

export { addContextMeasurementBucket, estimatePreparedContextTokens, estimateTextTokens }
