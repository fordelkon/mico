import type { BashCommandAnalyzer } from '@mico/coding-agent/primitives'
import {
  analyzeGitCommandAccess,
  classifyBashCommandIntent,
  extractBashNetworkDirection,
  isReadOnlyBashCommand
} from './analyzed-command'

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
  normalizeRootProgram,
  resetShellAnalysisCache,
  type AnalyzedShellCommand,
  type CanonicalApprovalCommandKey,
  type ShellAnalysisCacheStats
} from './analyzed-command'
export { defaultShellAnalyzer }
export { isSafeLiteralHeredocCatSubstitution } from './git-analyzer'
export { parseShellProgram } from './parser'
export {
  isDestructiveBashCommand,
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment,
  SAFE_ENV_VAR_NAMES
} from './safe-constructs'
export type {
  BashCommandClassification,
  BashCommandIntent,
  BashCommandIntentResult,
  BashNetworkDirection,
  GitCommandAnalysis,
  GitWriteScope,
  ShellAssignment,
  ShellListOperator,
  ShellProgram,
  ShellRedirection
} from './types'
