export {
  analyzeShellCommand,
  formatBashGrantToken,
  getShellAnalysisCacheStats,
  MAX_ANALYZED_SHELL_CACHE_ENTRIES,
  MAX_CACHEABLE_COMMAND_CHARS,
  normalizeRootProgram,
  resetShellAnalysisCache,
  type AnalyzedShellCommand,
  type CanonicalApprovalCommandKey,
  type ShellAnalysisCacheStats
} from './analyzed-command'
export { analyzeGitCommandAccess, isSafeLiteralHeredocCatSubstitution } from './git-analyzer'
export { classifyBashCommandIntent, isReadOnlyBashCommand } from './intent-classifier'
export { extractBashNetworkDirection } from './network-direction'
export { parseShellProgram } from './parser'
export { isZeroLocalReadBashCommand } from './read-analyzer'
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
