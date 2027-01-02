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
  viaPrivilegeEscalation: boolean
  nestedCommands: string[]
}

type ParsedGitCommand = {
  configEntries: string[]
  subcommandWord?: ShellWord
  subcommand?: string
  subArgs: ShellWord[]
  hasGlobalDirOrConfigOverride: boolean
  hasPathOverride: boolean
  hasUnsafeGlobalFlag: boolean
}

type ParsedGitConfigArgs = {
  readonly hasQueryFlag: boolean
  readonly hasSafeReadQueryFlag: boolean
  readonly hasListFlag: boolean
  readonly hasGetFlag: boolean
  readonly hasShowOriginOrScope: boolean
  readonly hasMutationFlag: boolean
  readonly hasUnsafeReadFlag: boolean
  readonly subVerb?: 'set' | 'unset' | 'get' | 'list'
  readonly positionals: readonly string[]
}

const MAX_RECURSION_DEPTH = 6
const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

export {
  ENV_ASSIGNMENT_RE,
  MAX_RECURSION_DEPTH,
  type ParsedGitCommand,
  type ParsedGitConfigArgs,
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
