import type {
  BashCommandClassification,
  BashCommandIntent,
  GitWriteScope
} from '@mico/coding-agent/primitives'

type GitCommandAnalysis = {
  /** True iff every executable pipeline in the command is pure Git (plus harmless read-only pipes / literal single-quoted heredoc data inputs). */
  readonly isPureGitCommand: boolean
  /** Minimum scoped `.git` write access needed in a `workspace-write` OS sandbox (`'none' | 'metadata' | 'config'`). */
  readonly writeScope: GitWriteScope
  /** True when any Git command in the program contacts a remote repository (`push`, `pull`, `fetch`, `clone`, `ls-remote`, `send-email`, `submodule` add/update/init). */
  readonly isRemote: boolean
  /** True when any Git command uses an external path override (`--git-dir`, `--work-tree`, or `-C <non-dot>`). */
  readonly hasPathOverride: boolean
  /** Recognized Git subcommands in execution order (lowercased). */
  readonly subcommands: readonly string[]
}

type BashCommandIntentResult = BashCommandClassification & {
  requiresSandboxForAutoApproval?: boolean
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

type ShellListOperator = '&&' | '||' | ';' | '&' | '\n'

type ShellAssignment = {
  name: string
  value: string
  raw: string
  hasExpansion: boolean
  substitutions?: readonly string[]
}

type ShellRedirection = {
  op: string
  fd?: string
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
  listOperators: ShellListOperator[]
  hasControlFlowOrUnparsed: boolean
  hasBackground: boolean
  hasTrailingOperator: boolean
}

type ShellToken =
  | { kind: 'word'; word: ShellWord }
  | { kind: 'operator'; value: '&&' | '||' | '|' | ';' | '&' | '(' | ')' | '\n' }
  | { kind: 'redir'; op: string; fd?: string; inlineTarget?: string }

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
  type GitCommandAnalysis,
  type GitWriteScope,
  type ParsedGitCommand,
  type ShellAssignment,
  type ShellListOperator,
  type ShellPipeline,
  type ShellProgram,
  type ShellRedirection,
  type ShellSimpleCommand,
  type ShellToken,
  type ShellWord,
  type UnwrappedCommand
}
