import type { AggregatedUsage } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  BUILTIN_SUBAGENT_PROFILES,
  canDelegateAtDepth,
  intersectAllowedTools,
  MAX_OWNED_PATHS,
  SubagentOwnedPathSchema,
  type DelegateTaskResult,
  type SubagentContextMode,
  type SubagentOutputFormat,
  type SubagentProfile,
  type SubagentUsage
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { splitsPair } from '../../context/observations'
import type { ToolRegistry } from '../../tools/registry'
import { normalizeWorkspaceRelativePath } from '../isolation/file-leases'
import { buildSettledForkPrefix } from '../research/fork-context'
import type { DelegateTaskToolOptions, ForkResolution, ResolvedChildAllowedTools } from './types'

const JsonValueSchema = z.json()

function mergeProfiles(
  customProfiles?: readonly SubagentProfile[],
  replaceBuiltInProfiles = false
): Map<string, SubagentProfile> {
  const map = new Map<string, SubagentProfile>()
  if (!replaceBuiltInProfiles) {
    for (const profile of BUILTIN_SUBAGENT_PROFILES) {
      map.set(profile.id, profile)
    }
  }
  if (customProfiles) {
    for (const custom of customProfiles) {
      map.set(custom.id, custom)
    }
  }
  return map
}

function validateOwnedPathsList(
  ownedPaths: readonly string[] | undefined,
  roleId: string
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly message: string } {
  if (!ownedPaths || ownedPaths.length === 0) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires non-empty ownedPaths (workspace-relative files, directories, or globs) to scope mutations.`
    }
  }
  if (ownedPaths.length > MAX_OWNED_PATHS) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" cannot exceed ${MAX_OWNED_PATHS} ownedPaths entries.`
    }
  }
  const normalized: string[] = []
  for (const rawPath of ownedPaths) {
    const schemaCheck = SubagentOwnedPathSchema.safeParse(rawPath)
    if (!schemaCheck.success) {
      return {
        ok: false,
        message: `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${schemaCheck.error.issues[0]?.message ?? 'must be workspace-relative'}`
      }
    }
    try {
      normalized.push(normalizeWorkspaceRelativePath(schemaCheck.data))
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${error.message}`
            : `Invalid ownedPaths entry "${rawPath}" for role "${roleId}".`
      }
    }
  }
  return { ok: true, paths: normalized }
}

function resolveChildAllowedTools(
  parentRegistry: ToolRegistry,
  profile: SubagentProfile,
  childNextDepth: number,
  effectiveMaxDepth: number
): ResolvedChildAllowedTools {
  const childCanDelegate =
    profile.canDelegate !== undefined &&
    profile.canDelegate !== false &&
    canDelegateAtDepth(childNextDepth, effectiveMaxDepth, profile.canDelegate)
  const parentToolNames = parentRegistry.definitions.map((def) => def.name)
  const effectiveParentTools = childCanDelegate
    ? [...parentToolNames, 'DelegateTask']
    : parentToolNames.filter((name) => name !== 'DelegateTask')
  return {
    allowedTools: intersectAllowedTools(effectiveParentTools, profile.allowedTools),
    childCanDelegate
  }
}

function checkWritableRolePreconditions(
  roleId: string,
  ownedPaths: readonly string[] | undefined,
  options: DelegateTaskToolOptions
):
  | { readonly ok: true; readonly paths: readonly string[]; readonly mainCwd: string }
  | { readonly ok: false; readonly message: string } {
  const pathCheck = validateOwnedPathsList(ownedPaths, roleId)
  if (!pathCheck.ok) return pathCheck
  if (!options.runWritableWorker && !options.worktreePool) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires isolated worktree execution (configure worktreePool or runWritableWorker). Refusing to run writable subagent against shared main workspace.`
    }
  }
  const mainCwd = options.parentRegistry.cwd
  if (!mainCwd || mainCwd.startsWith('(')) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires a concrete workspace directory; refusing to execute without worktree isolation.`
    }
  }
  return { ok: true, paths: pathCheck.paths, mainCwd }
}

function findSubagentProfile(
  profiles: ReadonlyMap<string, SubagentProfile>,
  requestedRole: string
): SubagentProfile | undefined {
  const exact = profiles.get(requestedRole)
  if (exact) return exact
  const needle = requestedRole.trim().toLowerCase()
  for (const profile of profiles.values()) {
    if (profile.id.toLowerCase() === needle || profile.name.toLowerCase() === needle) {
      return profile
    }
  }
  return undefined
}

function stripOptionalJsonFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}

function tryParseJsonValue(text: string): JsonValue | undefined {
  const unwrapped = stripOptionalJsonFence(text)
  if (!unwrapped) return undefined
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(unwrapped))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0 && splitsPair(text, end)) end -= 1
  return text.slice(0, end)
}

function toSubagentUsage(usage: AggregatedUsage): SubagentUsage {
  return {
    inputTokens: Math.max(0, Math.round(usage.inputTokens)),
    cachedInputTokens: Math.max(0, Math.round(usage.cachedInputTokens)),
    cacheWriteTokens: Math.max(0, Math.round(usage.cacheWriteTokens)),
    outputTokens: Math.max(0, Math.round(usage.outputTokens)),
    reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens)),
    totalTokens: Math.max(0, Math.round(usage.totalTokens)),
    stepsWithUsage: Math.max(0, Math.round(usage.stepsWithUsage))
  }
}

function mergeAggregatedUsage(base: AggregatedUsage, delta: AggregatedUsage): AggregatedUsage {
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cachedInputTokens: base.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    reasoningTokens: base.reasoningTokens + delta.reasoningTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
    stepsWithUsage: base.stepsWithUsage + delta.stepsWithUsage
  }
}

function buildSubagentSystemPrompt(
  profile: SubagentProfile,
  outputFormat: SubagentOutputFormat
): string {
  const formatInstruction =
    outputFormat === 'json'
      ? ' Return your final response strictly as valid JSON (no markdown fences or surrounding prose).'
      : ''
  return `[Subagent Role: ${profile.name} (${profile.id})]\n${profile.instructions}\nUse at most ${profile.maxToolCalls} tool calls across ${profile.maxSteps} steps.${formatInstruction}`
}

function buildForkTaskPrefix(
  profile: SubagentProfile,
  allowedTools: readonly string[],
  outputFormat: SubagentOutputFormat
): string {
  const formatInstruction =
    outputFormat === 'json'
      ? '\nReturn your final response strictly as valid JSON (no markdown fences or surrounding prose).'
      : ''
  return `[Forked subagent role: ${profile.name} (${profile.id})]\n${profile.instructions}\nAuthorized tools for this worker: ${allowedTools.join(', ')}. Any call to another tool will be denied.${formatInstruction}\n\nTask:\n`
}

function resolveForkContext(
  requestedMode: SubagentContextMode,
  workerModelKey: string | undefined,
  options: DelegateTaskToolOptions
): ForkResolution {
  if (requestedMode !== 'fork') return {}
  if (options.allowFork === false) return { fallbackReason: 'fork_disabled' }
  if (
    options.parentModelKey !== undefined &&
    workerModelKey !== undefined &&
    workerModelKey !== options.parentModelKey
  ) {
    return { fallbackReason: 'heterogeneous_model' }
  }
  const candidate = options.getForkContext?.()
  if (!candidate) return { fallbackReason: 'missing_context' }
  if (candidate.idleTtlExpired) return { fallbackReason: 'cold_cache' }
  if (candidate.messages.length === 0 || buildSettledForkPrefix(candidate.messages).length === 0) {
    return { fallbackReason: 'missing_context' }
  }
  return { forkContext: candidate }
}

function buildResultDetails(result: DelegateTaskResult): JsonObject {
  const details: JsonObject = {
    workerId: result.workerId,
    role: result.role,
    status: result.status,
    summary: result.summary,
    usage: {
      inputTokens: result.usage.inputTokens,
      cachedInputTokens: result.usage.cachedInputTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      outputTokens: result.usage.outputTokens,
      reasoningTokens: result.usage.reasoningTokens,
      totalTokens: result.usage.totalTokens,
      stepsWithUsage: result.usage.stepsWithUsage
    },
    stepsUsed: result.stepsUsed,
    delegationDepth: result.delegationDepth
  }
  if (result.artifactHandle !== undefined) details.artifactHandle = result.artifactHandle
  if (result.structuredOutput !== undefined) details.structuredOutput = result.structuredOutput
  if (result.effectiveContextMode !== undefined) {
    details.effectiveContextMode = result.effectiveContextMode
  }
  if (result.forkFallbackReason !== undefined) {
    details.forkFallbackReason = result.forkFallbackReason
  }
  if (result.resumed !== undefined) details.resumed = result.resumed
  if (result.appliedFiles !== undefined) details.appliedFiles = [...result.appliedFiles]
  if (result.patchCommitted !== undefined) details.patchCommitted = result.patchCommitted
  if (result.patchRolledBack !== undefined) details.patchRolledBack = result.patchRolledBack
  if (result.error !== undefined) details.error = result.error
  return details
}

export {
  buildForkTaskPrefix,
  buildResultDetails,
  buildSettledForkPrefix,
  buildSubagentSystemPrompt,
  checkWritableRolePreconditions,
  findSubagentProfile,
  mergeAggregatedUsage,
  mergeProfiles,
  resolveChildAllowedTools,
  resolveForkContext,
  toSubagentUsage,
  truncateUtf16Safe,
  tryParseJsonValue,
  validateOwnedPathsList
}
