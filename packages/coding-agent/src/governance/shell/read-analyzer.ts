import { SAFE_ENV_TEMPLATE_NAMES } from '../../workspace/fs/path-policy'
import { analyzeShellCommand } from './analyzed-command'
import {
  BASH_GIT_READ_SUBCOMMANDS,
  BASH_LIST_SEGMENTS,
  BASH_NEUTRAL_SEGMENTS,
  BASH_READ_SEGMENTS,
  BASH_SEARCH_SEGMENTS,
  SEARCH_VALUE_FLAGS,
  SENSITIVE_READ_BASENAMES,
  SENSITIVE_READ_SEGMENTS,
  SENSITIVE_SYSTEM_PATHS_RE,
  UNQUOTED_GLOB_OR_TILDE_RE,
  ZERO_LOCAL_READ_SEGMENTS
} from './command-catalog'
import { parseGitCommand } from './parser'
import { isHarmlessRedirection, isSafeEnvAssignment } from './safe-constructs'
import type { ParsedGitCommand, ShellPipeline, ShellProgram, ShellWord } from './types'

const SAFE_ENV_TEMPLATE_SET = new Set<string>(SAFE_ENV_TEMPLATE_NAMES)

const UNIQ_VALUE_FLAGS = new Set<string>([
  '-f',
  '--skip-fields',
  '-s',
  '--skip-chars',
  '-w',
  '--check-chars'
])

const GIT_BRANCH_READ_FLAGS = new Set<string>([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-l',
  '--list',
  '--show-current',
  '--color',
  '--no-color',
  '--abbrev',
  '--no-abbrev',
  '--column',
  '--no-column',
  '-i',
  '--ignore-case',
  '--omit-empty',
  '-q',
  '--quiet'
])

const GIT_BRANCH_OPTIONAL_VALUE_FLAGS = new Set<string>([
  '--merged',
  '--no-merged',
  '--contains',
  '--no-contains',
  '--points-at'
])

const GIT_BRANCH_VALUE_FLAGS = new Set<string>(['--sort', '--format'])

const GIT_TAG_READ_FLAGS = new Set<string>([
  '-l',
  '--list',
  '-n',
  '-i',
  '--ignore-case',
  '--omit-empty',
  '--color',
  '--no-color',
  '--column',
  '--no-column'
])

const GIT_CONFIG_QUERY_FLAGS = new Set<string>([
  '--get',
  '--get-all',
  '--get-regexp',
  '--list',
  '-l'
])

const GIT_CONFIG_SAFE_MODIFIER_FLAGS = new Set<string>([
  '--local',
  '--global',
  '--system',
  '--worktree',
  '--show-origin',
  '--show-scope',
  '--name-only',
  '--null',
  '-z',
  '--bool',
  '--int',
  '--bool-or-int',
  '--path',
  '--no-includes',
  '--includes',
  '--fixed-value'
])

const GIT_CONFIG_SAFE_VALUE_FLAGS = new Set<string>(['--type', '--default'])

function targetsSensitiveReadPath(token: string): boolean {
  if (!token) return false
  // Check git revspecs such as `HEAD:.env` as well as direct file path operands.
  const candidates = token.includes(':') ? [token, ...token.split(':').filter(Boolean)] : [token]
  for (const candidate of candidates) {
    if (candidate.startsWith('~')) return true
    if (SENSITIVE_SYSTEM_PATHS_RE.test(candidate)) return true
    const parts = candidate.split(/[\\/]/).filter(Boolean)
    for (const rawPart of parts) {
      if (rawPart === '..') return true
      const part = rawPart.replace(/[. ]+$/u, '').toLowerCase()
      if (SENSITIVE_READ_SEGMENTS.has(part)) return true
    }
    const last = parts.at(-1)
    if (last !== undefined) {
      const base = last.replace(/[. ]+$/u, '').toLowerCase()
      if (SAFE_ENV_TEMPLATE_SET.has(base)) continue
      if (
        SENSITIVE_READ_BASENAMES.has(base) ||
        base.startsWith('.env.') ||
        base.startsWith('.yarnrc.') ||
        /^\.env[*?[]|^\.yarnrc[*?[]/.test(base)
      ) {
        return true
      }
    }
  }
  return false
}

function isAbsoluteOrHomePath(operand: string): boolean {
  return (
    operand.startsWith('/') ||
    operand.startsWith('\\') ||
    operand.startsWith('~') ||
    /^[A-Za-z]:/.test(operand)
  )
}

function isSafeWorkspaceRelativeSearchOperand(operand: string): boolean {
  if (!operand) return false
  if (isAbsoluteOrHomePath(operand)) return false
  if (targetsSensitiveReadPath(operand)) return false
  return true
}

function isSafeReadOnlySearchCommand(
  program: string,
  args: readonly ShellWord[],
  _stageIndex: number
): boolean {
  if (program !== 'rg' && program !== 'grep') return false

  let hasExplicitPatternFlag = false
  let endOfOptions = false
  const positionals: string[] = []

  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      // Reject unrestricted, hidden, ignore-bypassing, symlink-following, and pre-processor flags.
      if (
        v === '--hidden' ||
        v === '-.' ||
        v === '--unrestricted' ||
        v === '--no-ignore' ||
        v.startsWith('--no-ignore-') ||
        v === '--dereference-recursive' ||
        v === '-R' ||
        v === '--pre' ||
        v.startsWith('--pre=') ||
        v === '--pre-glob' ||
        v.startsWith('--pre-glob=')
      ) {
        return false
      }
      if (/^-[A-Za-z.]+$/.test(v)) {
        const flags = v.slice(1)
        if (/[uU.]/.test(flags)) return false
        if (program === 'grep' && flags.includes('R')) return false
      }
      if (v === '-e' || v === '--regexp' || v === '-f' || v === '--file') {
        hasExplicitPatternFlag = true
        const nextVal = args[i + 1]?.value
        if (
          (v === '-f' || v === '--file') &&
          nextVal &&
          (targetsSensitiveReadPath(nextVal) || isAbsoluteOrHomePath(nextVal))
        ) {
          return false
        }
        i += 1
        continue
      }
      if (v.startsWith('--regexp=') || v.startsWith('--file=')) {
        hasExplicitPatternFlag = true
        if (v.startsWith('--file=')) {
          const target = v.slice('--file='.length)
          if (targetsSensitiveReadPath(target) || isAbsoluteOrHomePath(target)) return false
        }
        continue
      }
      if (!v.startsWith('--') && v.startsWith('-f') && v.length > 2) {
        hasExplicitPatternFlag = true
        const target = v.slice(2)
        if (targetsSensitiveReadPath(target) || isAbsoluteOrHomePath(target)) return false
        continue
      }
      if (!v.startsWith('--') && v.startsWith('-e') && v.length > 2) {
        hasExplicitPatternFlag = true
        continue
      }
      if (!v.startsWith('--') && v.startsWith('-g') && v.length > 2) {
        const globArg = v.slice(2)
        if (
          targetsSensitiveReadPath(globArg) ||
          /\.env|\.npmrc|\.yarnrc|\.netrc|\.pypirc/i.test(globArg)
        ) {
          return false
        }
        continue
      }
      if (v === '-g' || v === '--glob' || v === '--iglob') {
        const globArg = args[i + 1]?.value ?? ''
        if (
          targetsSensitiveReadPath(globArg) ||
          /\.env|\.npmrc|\.yarnrc|\.netrc|\.pypirc/i.test(globArg)
        ) {
          return false
        }
        i += 1
        continue
      }
      if (v.startsWith('--glob=') || v.startsWith('--iglob=')) {
        const globArg = v.slice(v.indexOf('=') + 1)
        if (
          targetsSensitiveReadPath(globArg) ||
          /\.env|\.npmrc|\.yarnrc|\.netrc|\.pypirc/i.test(globArg)
        ) {
          return false
        }
        continue
      }
      if (program === 'rg' && (v === '-r' || v === '--replace')) {
        i += 1
        continue
      }
      if (SEARCH_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      continue
    }
    positionals.push(v)
  }

  const fileOperands = hasExplicitPatternFlag ? positionals : positionals.slice(1)
  for (const operand of fileOperands) {
    if (!isSafeWorkspaceRelativeSearchOperand(operand)) return false
  }
  return true
}

function countUniqPositionalOperands(args: readonly ShellWord[]): number {
  let count = 0
  let endOfOptions = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-') && v !== '-') {
      if (UNIQ_VALUE_FLAGS.has(v)) {
        i += 1
      }
      continue
    }
    count += 1
  }
  return count
}

function hasDisallowedReadSegmentFlag(programWord: string, args: readonly ShellWord[]): boolean {
  let endOfOptions = false
  for (const arg of args) {
    const v = arg.value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions) {
      if (
        v === '--output' ||
        v.startsWith('--output=') ||
        v === '--pre' ||
        v.startsWith('--pre=') ||
        v === '--pre-glob' ||
        v.startsWith('--pre-glob=') ||
        v === '--ext-diff' ||
        v === '--textconv' ||
        v === '--compress-program' ||
        v.startsWith('--compress-program=')
      ) {
        return true
      }
      if (programWord === 'sort' || programWord === 'tree') {
        if (
          v === '-o' ||
          (!v.startsWith('--') && v.startsWith('-o')) ||
          (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('o'))
        ) {
          return true
        }
      }
      if (programWord === 'date') {
        if (
          v === '-s' ||
          v === '--set' ||
          v.startsWith('--set=') ||
          (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('s'))
        ) {
          return true
        }
      }
      if (programWord === 'file') {
        if (
          v === '-C' ||
          v === '--compile' ||
          (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('C'))
        ) {
          return true
        }
      }
    }
  }
  if (programWord === 'uniq' && countUniqPositionalOperands(args) >= 2) {
    return true
  }
  return false
}

function isSafeReadOnlyGitBranch(subArgs: readonly ShellWord[]): boolean {
  let hasListFlag = false
  let endOfOptions = false

  for (let i = 0; i < subArgs.length; i += 1) {
    const v = subArgs[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (v === '-l' || v === '--list') {
        hasListFlag = true
        continue
      }
      if (GIT_BRANCH_READ_FLAGS.has(v)) continue
      const eqIdx = v.indexOf('=')
      if (eqIdx >= 0) {
        const prefix = v.slice(0, eqIdx)
        if (
          GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(prefix) ||
          GIT_BRANCH_VALUE_FLAGS.has(prefix) ||
          prefix === '--color' ||
          prefix === '--abbrev' ||
          prefix === '--column'
        ) {
          continue
        }
        return false
      }
      if (GIT_BRANCH_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      if (GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(v)) {
        if (i + 1 < subArgs.length && !subArgs[i + 1].value.startsWith('-')) {
          i += 1
        }
        continue
      }
      if (/^-[arvlqi]+$/.test(v)) {
        if (v.includes('l')) hasListFlag = true
        continue
      }
      return false
    }
    // Positional args create a branch unless `-l`/`--list` is explicitly provided.
    if (!hasListFlag) return false
  }
  return true
}

function isSafeReadOnlyGitTag(subArgs: readonly ShellWord[]): boolean {
  if (subArgs.length === 0) return true

  let hasListFlag = false
  let endOfOptions = false

  for (let i = 0; i < subArgs.length; i += 1) {
    const v = subArgs[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (v === '-l' || v === '--list') {
        hasListFlag = true
        continue
      }
      if (GIT_TAG_READ_FLAGS.has(v) || /^-n\d*$/.test(v)) continue
      const eqIdx = v.indexOf('=')
      if (eqIdx >= 0) {
        const prefix = v.slice(0, eqIdx)
        if (
          GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(prefix) ||
          GIT_BRANCH_VALUE_FLAGS.has(prefix) ||
          prefix === '--color' ||
          prefix === '--column'
        ) {
          continue
        }
        return false
      }
      if (GIT_BRANCH_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      if (GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(v)) {
        if (i + 1 < subArgs.length && !subArgs[i + 1].value.startsWith('-')) {
          i += 1
        }
        continue
      }
      return false
    }
    if (!hasListFlag) return false
  }
  return true
}

function isSafeReadOnlyGitRemote(subArgs: readonly ShellWord[]): boolean {
  if (subArgs.length === 0) return true
  if (subArgs.every((arg) => arg.value === '-v' || arg.value === '--verbose')) return true

  let cursor = 0
  while (
    cursor < subArgs.length &&
    (subArgs[cursor].value === '-v' || subArgs[cursor].value === '--verbose')
  ) {
    cursor += 1
  }
  const action = subArgs[cursor]?.value
  if (action === 'show') {
    return subArgs.slice(cursor + 1).every((arg) => {
      const v = arg.value
      return !v.startsWith('-') || v === '-n' || v === '-v' || v === '--verbose'
    })
  }
  if (action === 'get-url') {
    return subArgs.slice(cursor + 1).every((arg) => {
      const v = arg.value
      return !v.startsWith('-') || v === '--all' || v === '--push'
    })
  }
  return false
}

function isSafeReadOnlyGitConfig(subArgs: readonly ShellWord[]): boolean {
  let hasReadQueryFlag = false
  let hasListOnlyFlag = false
  let hasGetFlag = false
  let positionalCount = 0
  let endOfOptions = false

  for (let i = 0; i < subArgs.length; i += 1) {
    const v = subArgs[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (GIT_CONFIG_QUERY_FLAGS.has(v)) {
        hasReadQueryFlag = true
        if (v === '--list' || v === '-l') hasListOnlyFlag = true
        else hasGetFlag = true
        continue
      }
      if (GIT_CONFIG_SAFE_MODIFIER_FLAGS.has(v)) continue
      const eqIdx = v.indexOf('=')
      if (eqIdx >= 0) {
        const prefix = v.slice(0, eqIdx)
        if (GIT_CONFIG_SAFE_VALUE_FLAGS.has(prefix)) continue
        return false
      }
      if (GIT_CONFIG_SAFE_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      return false
    }
    positionalCount += 1
  }

  if (!hasReadQueryFlag) return false
  if (hasListOnlyFlag && !hasGetFlag && positionalCount > 0) return false
  return true
}

const GIT_SYMBOLIC_REF_READ_FLAGS = new Set<string>([
  '-q',
  '--quiet',
  '--no-quiet',
  '--short',
  '--no-short',
  '--recurse',
  '--no-recurse'
])

function isSafeReadOnlyGitStash(subArgs: readonly ShellWord[]): boolean {
  const action = subArgs[0]?.value
  return action === 'list' || action === 'show'
}

function isSafeReadOnlyGitWorktree(subArgs: readonly ShellWord[]): boolean {
  return subArgs[0]?.value === 'list'
}

function isSafeReadOnlyGitSubmodule(subArgs: readonly ShellWord[]): boolean {
  let cursor = 0
  while (
    cursor < subArgs.length &&
    (subArgs[cursor].value === '--quiet' || subArgs[cursor].value === '-q')
  ) {
    cursor += 1
  }
  return subArgs[cursor]?.value === 'status'
}

function isSafeReadOnlyGitNotes(subArgs: readonly ShellWord[]): boolean {
  let cursor = 0
  while (cursor < subArgs.length) {
    const v = subArgs[cursor].value
    if (v === '--ref') {
      if (cursor + 1 >= subArgs.length) return false
      cursor += 2
      continue
    }
    if (v.startsWith('--ref=') || v === '--no-ref') {
      cursor += 1
      continue
    }
    break
  }
  const action = subArgs[cursor]?.value
  return action === undefined || action === 'list' || action === 'show'
}

function isSafeReadOnlyGitSymbolicRef(subArgs: readonly ShellWord[]): boolean {
  let positionalCount = 0
  let endOfOptions = false

  for (const arg of subArgs) {
    const v = arg.value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (!GIT_SYMBOLIC_REF_READ_FLAGS.has(v)) return false
      continue
    }
    positionalCount += 1
    if (positionalCount > 1) return false
  }
  return true
}

function isSafeReadOnlyGitSubcommand(subcommand: string, subArgs: readonly ShellWord[]): boolean {
  if (BASH_GIT_READ_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'reflog') {
    // An omitted action defaults to show. Keep new mutation verbs out of the read path.
    const action = subArgs.find(
      (arg, index, args) =>
        !arg.value.startsWith('-') && !(args[index - 1]?.value === '-n' && /^\d+$/.test(arg.value))
    )?.value
    return action === undefined || ['show', 'list', 'exists', 'HEAD'].includes(action)
  }
  if (subcommand === 'branch') return isSafeReadOnlyGitBranch(subArgs)
  if (subcommand === 'tag') return isSafeReadOnlyGitTag(subArgs)
  if (subcommand === 'remote') return isSafeReadOnlyGitRemote(subArgs)
  if (subcommand === 'config') return isSafeReadOnlyGitConfig(subArgs)
  if (subcommand === 'stash') return isSafeReadOnlyGitStash(subArgs)
  if (subcommand === 'worktree') return isSafeReadOnlyGitWorktree(subArgs)
  if (subcommand === 'submodule') return isSafeReadOnlyGitSubmodule(subArgs)
  if (subcommand === 'notes') return isSafeReadOnlyGitNotes(subArgs)
  if (subcommand === 'symbolic-ref') return isSafeReadOnlyGitSymbolicRef(subArgs)
  return false
}

function isSafeReadOnlyGitCommand(parsedGit: ParsedGitCommand): boolean {
  if (parsedGit.hasGlobalDirOrConfigOverride || parsedGit.subcommand === undefined) {
    return false
  }
  return isSafeReadOnlyGitSubcommand(parsedGit.subcommand, parsedGit.subArgs)
}

function isReadOnlyPipeline(pipeline: ShellPipeline): boolean {
  if (pipeline.negated || pipeline.background || pipeline.commands.length === 0) return false
  for (let stageIndex = 0; stageIndex < pipeline.commands.length; stageIndex += 1) {
    const cmd = pipeline.commands[stageIndex]
    if (
      !cmd.assignments.every(isSafeEnvAssignment) ||
      !cmd.redirections.every(isHarmlessRedirection) ||
      cmd.substitutions.length > 0 ||
      cmd.words.length === 0
    ) {
      return false
    }

    const head = cmd.words[0]
    if (head.hasExpansion || head.hasQuotes || head.substitutions.length > 0) {
      return false
    }
    const programWord = head.value
    if (!programWord || programWord.includes('=') || programWord.includes('/')) return false

    const args = cmd.words.slice(1)
    if (args.some((arg) => arg.hasExpansion || arg.substitutions.length > 0)) {
      return false
    }
    if (hasDisallowedReadSegmentFlag(programWord, args)) {
      return false
    }
    if (args.some((arg) => targetsSensitiveReadPath(arg.value))) {
      return false
    }

    if (BASH_SEARCH_SEGMENTS.has(programWord)) {
      if (!isSafeReadOnlySearchCommand(programWord, args, stageIndex)) return false
      continue
    }
    if (
      BASH_READ_SEGMENTS.has(programWord) ||
      BASH_LIST_SEGMENTS.has(programWord) ||
      BASH_NEUTRAL_SEGMENTS.has(programWord)
    ) {
      continue
    }
    if (programWord === 'git') {
      if (!isSafeReadOnlyGitCommand(parseGitCommand(args))) return false
      continue
    }
    return false
  }
  return true
}

function isReadOnlyProgram(program: ShellProgram): boolean {
  if (
    program.pipelines.length === 0 ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator
  ) {
    return false
  }

  for (const pipeline of program.pipelines) {
    if (!isReadOnlyPipeline(pipeline)) return false
  }
  return true
}

function isFullyQuotedWord(raw: string): boolean {
  if (raw.length < 2) return false
  if (raw.startsWith("'") && raw.endsWith("'") && !raw.slice(1, -1).includes("'")) {
    return true
  }
  if (raw.startsWith('"') && raw.endsWith('"') && !raw.slice(1, -1).includes('"')) {
    return true
  }
  return false
}

function isZeroLocalReadProgram(program: ShellProgram): boolean {
  if (
    program.pipelines.length === 0 ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator
  ) {
    return false
  }
  for (const pipeline of program.pipelines) {
    if (pipeline.background || pipeline.commands.length === 0) return false
    for (const cmd of pipeline.commands) {
      if (
        cmd.assignments.length > 0 ||
        cmd.redirections.length > 0 ||
        cmd.substitutions.length > 0 ||
        cmd.words.length === 0
      ) {
        return false
      }
      const head = cmd.words[0]
      if (head.hasExpansion || head.hasQuotes || !ZERO_LOCAL_READ_SEGMENTS.has(head.value)) {
        return false
      }
      for (let i = 1; i < cmd.words.length; i += 1) {
        const arg = cmd.words[i]
        if (arg.hasExpansion || arg.substitutions.length > 0) return false
        if (!isFullyQuotedWord(arg.raw) && UNQUOTED_GLOB_OR_TILDE_RE.test(arg.value)) {
          return false
        }
      }
    }
  }
  return true
}

/**
 * Returns true only when a shell command is provably free of local filesystem,
 * environment, or process-state reads (e.g. literal `echo`, `printf`, `true`, `false`
 * without expansions, substitutions, redirections, assignments, or unquoted globs).
 * Used conservatively by Lethal Trifecta taint tracking so all other successful Bash
 * commands latch `privateDataRead = true`.
 */
function isZeroLocalReadBashCommand(command: string): boolean {
  return analyzeShellCommand(command).isZeroLocalRead
}

export {
  countUniqPositionalOperands,
  hasDisallowedReadSegmentFlag,
  isReadOnlyPipeline,
  isReadOnlyProgram,
  isSafeReadOnlyGitCommand,
  isSafeReadOnlyGitSubcommand,
  isSafeReadOnlySearchCommand,
  isZeroLocalReadBashCommand,
  isZeroLocalReadProgram,
  targetsSensitiveReadPath
}
