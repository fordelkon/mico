import type { BashCommandClassification, BashCommandIntent } from '../../ports/tool-contract'

type BashCommandIntentResult = BashCommandClassification & {
  /** Actionable safe alternative command or rewrite suggestion when flagged/blocked. */
  safeAlternative?: string
}

type BashNetworkDirection = 'inbound' | 'outbound' | 'both' | 'none'

type ShellWord = {
  raw: string
  value: string
  hasQuotes: boolean
  hasExpansion: boolean
  substitutions: string[]
}

type ShellAssignment = {
  name: string
  value: string
  raw: string
  hasExpansion: boolean
}

type ShellRedirection = {
  op: string
  target?: ShellWord
}

type ShellSimpleCommand = {
  assignments: ShellAssignment[]
  words: ShellWord[]
  redirections: ShellRedirection[]
  substitutions: string[]
}

type ShellPipeline = {
  commands: ShellSimpleCommand[]
  negated: boolean
  background: boolean
}

type ShellProgram = {
  pipelines: ShellPipeline[]
  hasControlFlowOrUnparsed: boolean
  hasBackground: boolean
  hasTrailingOperator: boolean
}

type ShellToken =
  | { kind: 'word'; word: ShellWord }
  | { kind: 'operator'; value: '&&' | '||' | '|' | ';' | '&' | '(' | ')' | '\n' }
  | { kind: 'redir'; op: string; inlineTarget?: string }

type UnwrappedCommand = {
  program: string
  rawProgram: string
  args: ShellWord[]
  assignments: ShellAssignment[]
  viaXargs: boolean
  nestedCommands: string[]
}

type ParsedGitCommand = {
  configEntries: string[]
  subcommand?: string
  subArgs: ShellWord[]
  hasGlobalDirOrConfigOverride: boolean
}

const MAX_RECURSION_DEPTH = 6
const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

export {
  ENV_ASSIGNMENT_RE,
  MAX_RECURSION_DEPTH,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashNetworkDirection,
  type ParsedGitCommand,
  type ShellAssignment,
  type ShellPipeline,
  type ShellProgram,
  type ShellRedirection,
  type ShellSimpleCommand,
  type ShellToken,
  type ShellWord,
  type UnwrappedCommand
}
