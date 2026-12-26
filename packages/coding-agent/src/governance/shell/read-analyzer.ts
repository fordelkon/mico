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
import { parseGitCommand, parseShellProgram } from './parser'
import type { ShellProgram, ShellWord } from './types'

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
      if (
        SENSITIVE_READ_BASENAMES.has(base) ||
        base.startsWith('.env.') ||
        base.startsWith('.yarnrc.')
      ) {
        return true
      }
    }
  }
  return false
}

function isExplicitNonDirectoryFileOperand(operand: string): boolean {
  if (!operand || operand === '.' || operand === './' || operand === '..') return false
  if (operand.endsWith('/') || operand.endsWith('\\')) return false
  if (/[*?[\]]/.test(operand)) return false
  const slashIdx = Math.max(operand.lastIndexOf('/'), operand.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? operand.slice(slashIdx + 1) : operand
  // Require a visible file extension (e.g. `b.md`, `src/app.ts`) so bare directory names
  // like `src` or `packages` cannot trigger a recursive directory scan under `read_only`.
  const dotIdx = base.lastIndexOf('.')
  return dotIdx > 0 && dotIdx < base.length - 1
}

function isSafeReadOnlySearchCommand(
  program: string,
  args: readonly ShellWord[],
  stageIndex: number
): boolean {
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
      // Reject unrestricted, hidden, ignore-bypassing, recursive, and pre-processor flags.
      if (
        v === '--hidden' ||
        v === '-.' ||
        v === '--unrestricted' ||
        v === '--no-ignore' ||
        v.startsWith('--no-ignore-') ||
        v === '--recursive' ||
        v === '--dereference-recursive' ||
        v === '--pre' ||
        v.startsWith('--pre=') ||
        v === '--pre-glob' ||
        v.startsWith('--pre-glob=') ||
        v === '--directories=recurse' ||
        v === '-r' ||
        v === '-R'
      ) {
        return false
      }
      if (/^-[A-Za-z.]+$/.test(v) && /[uUrR.]/.test(v.slice(1))) {
        return false
      }
      if (v === '-e' || v === '--regexp' || v === '-f' || v === '--file') {
        hasExplicitPatternFlag = true
        const nextVal = args[i + 1]?.value
        if ((v === '-f' || v === '--file') && nextVal && targetsSensitiveReadPath(nextVal)) {
          return false
        }
        i += 1
        continue
      }
      if (v.startsWith('--regexp=') || v.startsWith('--file=')) {
        hasExplicitPatternFlag = true
        if (v.startsWith('--file=') && targetsSensitiveReadPath(v.slice('--file='.length))) {
          return false
        }
        continue
      }
      if (v === '-d' || v === '--directories') {
        if (args[i + 1]?.value === 'recurse') return false
        i += 1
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
      if (SEARCH_VALUE_FLAGS.has(v)) {
        i += 1
        continue
      }
      continue
    }
    positionals.push(v)
  }

  const fileOperands = hasExplicitPatternFlag ? positionals : positionals.slice(1)
  if (fileOperands.length === 0) {
    // Allow stdin filtering in downstream pipeline stages (e.g., `git log | grep feat`),
    // but never allow directory-wide default scans (e.g., `rg SECRET`).
    return stageIndex > 0
  }

  for (const operand of fileOperands) {
    if (targetsSensitiveReadPath(operand)) return false
    if (!isExplicitNonDirectoryFileOperand(operand)) return false
  }
  return program === 'rg' || program === 'grep'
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
    if (pipeline.negated || pipeline.background || pipeline.commands.length === 0) return false
    for (let stageIndex = 0; stageIndex < pipeline.commands.length; stageIndex += 1) {
      const cmd = pipeline.commands[stageIndex]
      if (
        cmd.assignments.length > 0 ||
        cmd.redirections.length > 0 ||
        cmd.substitutions.length > 0 ||
        cmd.words.length === 0
      ) {
        return false
      }
      if (cmd.words.some((word) => word.hasExpansion || word.hasQuotes)) {
        return false
      }

      const programWord = cmd.words[0].value
      if (!programWord || programWord.includes('=') || programWord.includes('/')) return false

      const args = cmd.words.slice(1)
      if (
        args.some((arg) => {
          const v = arg.value
          return (
            v === '--output' ||
            v.startsWith('--output=') ||
            v === '--pre' ||
            v.startsWith('--pre=') ||
            v === '--ext-diff' ||
            v === '--textconv'
          )
        })
      ) {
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
        const parsedGit = parseGitCommand(args)
        if (parsedGit.hasGlobalDirOrConfigOverride) return false
        if (
          parsedGit.subcommand === undefined ||
          !BASH_GIT_READ_SUBCOMMANDS.has(parsedGit.subcommand)
        ) {
          return false
        }
        continue
      }
      return false
    }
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

/**
 * Returns true only when a shell command is provably free of local filesystem,
 * environment, or process-state reads (e.g. literal `echo`, `printf`, `true`, `false`
 * without expansions, substitutions, redirections, assignments, or unquoted globs).
 * Used conservatively by Lethal Trifecta taint tracking so all other successful Bash
 * commands latch `privateDataRead = true`.
 */
function isZeroLocalReadBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return true
  const program = parseShellProgram(trimmed)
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

export { isReadOnlyProgram, isZeroLocalReadBashCommand, targetsSensitiveReadPath }
