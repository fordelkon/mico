import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import type { BashCommandAnalyzer } from '../../ports/tool-contract'
import {
  analyzeGitCommandAccess,
  analyzeShellCommand,
  classifyBashCommandIntent,
  extractBashNetworkDirection,
  isReadOnlyBashCommand
} from './analyzed-command'

export const BashCommandInputSchema = z.object({ command: z.string().min(1) })

/** A successful tool call only verifies edits if its exit status is meaningful. */
export function isVerificationInput(input: JsonObject): boolean {
  const parsed = BashCommandInputSchema.safeParse(input)
  if (!parsed.success) return false
  const analysis = analyzeShellCommand(parsed.data.command)
  return analysis.isVerificationSuite && !analysis.hasMaskedExitCode
}

export function hasMaskedExitCode(command: string): boolean {
  return analyzeShellCommand(command).hasMaskedExitCode
}

export function isVerificationSuiteCommand(command: string): boolean {
  return analyzeShellCommand(command).isVerificationSuite
}

const defaultShellAnalyzer: BashCommandAnalyzer = {
  classifyIntent: classifyBashCommandIntent,
  isReadOnly: isReadOnlyBashCommand,
  analyzeGitAccess: analyzeGitCommandAccess,
  extractNetworkDirection: extractBashNetworkDirection
}

export {
  analyzeGitCommandAccess,
  analyzeShellCommand,
  classifyBashCommandIntent,
  extractBashNetworkDirection,
  formatBashGrantToken,
  getShellAnalysisCacheStats,
  isReadOnlyBashCommand,
  isZeroLocalReadBashCommand,
  MAX_ANALYZED_SHELL_CACHE_ENTRIES,
  MAX_CACHEABLE_COMMAND_CHARS,
  resetShellAnalysisCache,
  type AnalyzedShellCommand,
  type CanonicalApprovalCommandKey,
  type ShellAnalysisCacheStats
} from './analyzed-command'
export { normalizeProgramName } from './command-catalog'
export { defaultShellAnalyzer }
export { isSafeLiteralHeredocCatSubstitution, type GitCommandAnalysis } from './analysis/git'
export { parseShellProgram } from './syntax/parser'
export {
  isDestructiveBashCommand,
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment,
  SAFE_ENV_VAR_NAMES
} from './analysis/safe-constructs'
export type {
  BashCommandIntent,
  BashCommandIntentResult,
  BashNetworkDirection,
  GitWriteScope
} from '../../ports/tool-contract'
export type {
  ShellAssignment,
  ShellListOperator,
  ShellProgram,
  ShellRedirection
} from './syntax/types'
