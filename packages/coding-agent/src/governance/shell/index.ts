import type { BashCommandAnalyzer } from '../../ports/tool-contract'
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
  BashCommandClassification,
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
