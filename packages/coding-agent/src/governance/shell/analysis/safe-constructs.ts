import { isDangerousEnvName, normalizeProgramName, skipCliGlobalFlags } from '../command-catalog'
import { parseGitCommand, parseShellProgram, unwrapSimpleCommand } from '../syntax/parser'
import {
  MAX_RECURSION_DEPTH,
  type ShellAssignment,
  type ShellProgram,
  type ShellRedirection,
  type ShellSimpleCommand,
  type ShellWord
} from '../syntax/types'

const SAFE_ENV_VAR_NAMES = new Set<string>([
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'TERM',
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_ENV',
  'VITEST',
  'RUST_BACKTRACE',
  'RUST_LOG',
  'PYTHONDONTWRITEBYTECODE',
  'PYTHONUNBUFFERED',
  'DEBUG',
  'PAGER',
  'GIT_PAGER'
])

/** Non-executing pager values allowed when assigning PAGER or GIT_PAGER. */
const SAFE_PAGER_VALUES = new Set<string>(['', 'cat', 'true'])

const ALWAYS_DESTRUCTIVE_PROGRAMS = new Set<string>([
  'rm',
  'rmdir',
  'mv',
  'dd',
  'mkfs',
  'shred',
  'chmod',
  'chown',
  'kill',
  'pkill',
  'killall',
  'sudo',
  'su'
])

const DOCKER_DESTRUCTIVE_PARENTS = new Set<string>([
  'system',
  'container',
  'image',
  'volume',
  'network',
  'builder',
  'buildx'
])

const KUBECTL_DESTRUCTIVE_SUBCOMMANDS = new Set<string>(['delete', 'apply', 'patch'])

/**
 * Permits ONLY harmless stdout/stderr fd duplications/closes (`2>&1`, `1>&2`, `>&2`, `2>&-`,
 * `1>&-`) and literal `/dev/null` output sinks (`>/dev/null`, `2>/dev/null`, `1>/dev/null`,
 * `&>/dev/null`). Rejects file writes, input redirections, heredocs, and substitutions.
 */
function isHarmlessRedirection(redir: ShellRedirection): boolean {
  const target = redir.target
  if (!target || target.hasExpansion || target.substitutions.length > 0) {
    return false
  }

  const fd = redir.fd
  if (redir.op === '>&') {
    if (fd !== undefined && fd !== '1' && fd !== '2') return false
    if (target.hasQuotes) return false
    return target.value === '1' || target.value === '2' || target.value === '-'
  }

  if (redir.op === '&>' || redir.op === '&>>') {
    if (fd !== undefined) return false
    return target.value === '/dev/null'
  }

  if (redir.op === '>' || redir.op === '>>' || redir.op === '>|') {
    if (fd !== undefined && fd !== '1' && fd !== '2') return false
    return target.value === '/dev/null'
  }

  return false
}

/**
 * Permits ONLY literal (no expansion, no substitution) assignments to an explicit allowlist of
 * benign display/test/runtime env vars while rejecting dynamic-linker and execution-hijacking vars.
 */
function isSafeEnvAssignment(assignment: ShellAssignment): boolean {
  if (assignment.hasExpansion || (assignment.substitutions?.length ?? 0) > 0) {
    return false
  }
  if (assignment.name === 'PAGER' || assignment.name === 'GIT_PAGER') {
    return SAFE_PAGER_VALUES.has(assignment.value)
  }
  if (
    assignment.name.startsWith('LD_') ||
    assignment.name.startsWith('DYLD_') ||
    isDangerousEnvName(assignment.name)
  ) {
    return false
  }
  return SAFE_ENV_VAR_NAMES.has(assignment.name)
}

function hasSafeModifiers(cmd: ShellSimpleCommand): boolean {
  return cmd.assignments.every(isSafeEnvAssignment) && cmd.redirections.every(isHarmlessRedirection)
}

function hasLiteralWords(cmd: ShellSimpleCommand): boolean {
  return (
    cmd.substitutions.length === 0 &&
    cmd.words.every((word) => !word.hasExpansion && word.substitutions.length === 0)
  )
}

/** Read and verification allowlists require an unquoted program name. */
function isStaticCommand(cmd: ShellSimpleCommand): boolean {
  return (
    cmd.words.length > 0 && !cmd.words[0].hasQuotes && hasSafeModifiers(cmd) && hasLiteralWords(cmd)
  )
}

function isDestructiveGitCommand(args: readonly ShellWord[]): boolean {
  const parsed = parseGitCommand(args)
  const sub = parsed.subcommand?.toLowerCase()
  if (!sub) return false

  if (
    sub === 'push' ||
    sub === 'reset' ||
    sub === 'clean' ||
    sub === 'restore' ||
    sub === 'rebase'
  ) {
    return true
  }

  if (sub === 'checkout') {
    return parsed.subArgs.some((arg) => {
      const v = arg.value
      return v === '--' || v === '-f' || v === '--force' || v === '.' || v === './'
    })
  }

  if (sub === 'branch') {
    for (const arg of parsed.subArgs) {
      const v = arg.value
      if (v === '--') break
      if (
        v === '-d' ||
        v === '-D' ||
        v === '--delete' ||
        (/^-[A-Za-z]+$/.test(v) && /[dD]/.test(v.slice(1)))
      ) {
        return true
      }
    }
    return false
  }

  if (sub === 'stash') {
    const action = parsed.subArgs.find((arg) => !arg.value.startsWith('-'))?.value.toLowerCase()
    return action === 'drop' || action === 'clear'
  }

  return false
}

function isDestructiveDockerCommand(program: string, args: readonly ShellWord[]): boolean {
  const cursor = skipCliGlobalFlags(program, args)
  const sub = args[cursor]?.value.toLowerCase()
  if (!sub) return false
  if (sub === 'rm' || sub === 'rmi' || sub === 'prune' || sub === 'push') return true

  const rest = args.slice(cursor + 1)
  const sub2 = rest.find((arg) => !arg.value.startsWith('-'))?.value.toLowerCase()
  if (
    DOCKER_DESTRUCTIVE_PARENTS.has(sub) &&
    (sub2 === 'prune' || sub2 === 'rm' || sub2 === 'rmi')
  ) {
    return true
  }
  if (
    (sub === 'build' || sub === 'buildx' || sub === 'compose' || sub === 'manifest') &&
    rest.some((arg) => {
      const v = arg.value.toLowerCase()
      return v === '--push' || v === 'push'
    })
  ) {
    return true
  }
  return false
}

function isDestructiveKubectlCommand(args: readonly ShellWord[]): boolean {
  const cursor = skipCliGlobalFlags('kubectl', args)
  const sub = args[cursor]?.value.toLowerCase()
  return sub !== undefined && KUBECTL_DESTRUCTIVE_SUBCOMMANDS.has(sub)
}

function isDestructivePublishCommand(program: string, args: readonly ShellWord[]): boolean {
  const cursor = skipCliGlobalFlags(program, args)
  const sub = args[cursor]?.value.toLowerCase()
  if (sub === 'publish' || sub === 'unpublish') return true
  if (program === 'yarn' && sub === 'npm') {
    const next = args
      .slice(cursor + 1)
      .find((arg) => !arg.value.startsWith('-'))
      ?.value.toLowerCase()
    return next === 'publish'
  }
  return false
}

function isDestructiveTerraformCommand(program: string, args: readonly ShellWord[]): boolean {
  const cursor = skipCliGlobalFlags(program, args)
  const sub = args[cursor]?.value.toLowerCase()
  return sub === 'destroy' || sub === 'apply'
}

function isDestructiveGhCommand(args: readonly ShellWord[]): boolean {
  const positionals = args
    .filter((arg) => !arg.value.startsWith('-'))
    .map((arg) => arg.value.toLowerCase())
  const first = positionals[0]
  const second = positionals[1]
  return (first === 'pr' && second === 'merge') || (first === 'repo' && second === 'delete')
}

function isDestructiveFindCommand(args: readonly ShellWord[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '-delete') return true
    if (v === '-exec' || v === '-execdir') {
      const execProg = args[i + 1]?.value
      if (execProg) {
        const normalized = normalizeProgramName(execProg)
        if (ALWAYS_DESTRUCTIVE_PROGRAMS.has(normalized) || normalized.startsWith('mkfs.')) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * Detects destructive shell commands that MUST NEVER be covered by blanket allow grants.
 */
function isDestructiveBashProgram(program: ShellProgram, depth = 0): boolean {
  if (depth > MAX_RECURSION_DEPTH) return false

  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      const unwrapped = unwrapSimpleCommand(cmd)
      if (unwrapped.viaPrivilegeEscalation) return true
      const prog = unwrapped.program
      const args = unwrapped.args

      if (ALWAYS_DESTRUCTIVE_PROGRAMS.has(prog) || prog.startsWith('mkfs.')) {
        return true
      }
      if (prog === 'git' && isDestructiveGitCommand(args)) return true
      if (
        (prog === 'docker' || prog === 'podman' || prog === 'nerdctl') &&
        isDestructiveDockerCommand(prog, args)
      ) {
        return true
      }
      if (prog === 'kubectl' && isDestructiveKubectlCommand(args)) return true
      if (
        (prog === 'npm' ||
          prog === 'pnpm' ||
          prog === 'yarn' ||
          prog === 'bun' ||
          prog === 'cargo') &&
        isDestructivePublishCommand(prog, args)
      ) {
        return true
      }
      if ((prog === 'terraform' || prog === 'tofu') && isDestructiveTerraformCommand(prog, args)) {
        return true
      }
      if (prog === 'gh' && isDestructiveGhCommand(args)) return true
      if (prog === 'find' && isDestructiveFindCommand(args)) return true

      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        if (isDestructiveBashProgram(parseShellProgram(nested), depth + 1)) {
          return true
        }
      }
    }
  }

  return false
}

function isDestructiveBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  return isDestructiveBashProgram(parseShellProgram(trimmed))
}

export {
  hasLiteralWords,
  hasSafeModifiers,
  isDestructiveBashCommand,
  isDestructiveBashProgram,
  isHarmlessRedirection,
  isSafeEnvAssignment,
  isStaticCommand,
  SAFE_ENV_VAR_NAMES
}
