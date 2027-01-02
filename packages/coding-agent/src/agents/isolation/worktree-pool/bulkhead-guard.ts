import * as z from 'zod'
import {
  isDangerousGitConfigEntry,
  normalizeProgramName
} from '../../../governance/shell/command-catalog'
import {
  parseGitCommand,
  parseShellProgram,
  unwrapSimpleCommand
} from '../../../governance/shell/syntax/parser'
import {
  MAX_RECURSION_DEPTH,
  type ShellSimpleCommand
} from '../../../governance/shell/syntax/types'
import type { ToolInterceptors } from '../../../ports/tool-contract'

const BashCommandInputSchema = z.object({
  command: z.string()
})

const BROAD_KILL_BINARIES = new Set(['pkill', 'killall', 'killall5'])

const BLOCKED_GIT_ENV_VAR_NAMES = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_SSH',
  'GIT_SSH_COMMAND'
])

const GIT_CONFIG_MUTATING_FLAGS = new Set([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
  '--append',
  '--comment',
  '--fixed-value'
])

const GIT_CONFIG_READ_ONLY_FLAGS = new Set([
  '--list',
  '-l',
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool'
])

const GIT_CONFIG_MUTATING_SUBCOMMANDS = new Set([
  'set',
  'unset',
  'rename-section',
  'remove-section',
  'edit'
])

const GIT_CONFIG_READ_ONLY_SUBCOMMANDS = new Set(['list', 'get'])
const GIT_CONFIG_FLAGS_WITH_VALUE = new Set(['-f', '--file', '--blob', '--default', '--type'])

const BLOCKED_GIT_WORKTREE_ACTIONS = new Set([
  'add',
  'remove',
  'prune',
  'move',
  'repair',
  'lock',
  'unlock'
])

function findBlockedGitEnvName(rawName: string): string | null {
  const envName = rawName.toUpperCase()
  if (
    BLOCKED_GIT_ENV_VAR_NAMES.has(envName) ||
    envName.startsWith('GIT_CONFIG_KEY_') ||
    envName.startsWith('GIT_CONFIG_VALUE_')
  ) {
    return envName
  }
  return null
}

function findBlockedGitConfigKey(rawConfigSpec: string): string | null {
  const eqIndex = rawConfigSpec.indexOf('=')
  const rawKey = (eqIndex >= 0 ? rawConfigSpec.slice(0, eqIndex) : rawConfigSpec).trim()
  const rawValue = eqIndex >= 0 ? rawConfigSpec.slice(eqIndex + 1).trim() : ''
  if (!rawKey) return null
  const normalized = rawKey.toLowerCase()
  // Allow benign non-interactive pager overrides such as `git -c core.pager=cat log`.
  if (normalized === 'core.pager' && (rawValue === '' || rawValue === 'cat')) return null
  if (
    isDangerousGitConfigEntry(rawConfigSpec) !== undefined ||
    normalized === 'core.attributesfile' ||
    normalized === 'include.path' ||
    normalized.startsWith('alias.') ||
    normalized.startsWith('filter.') ||
    normalized.startsWith('includeif.') ||
    normalized.startsWith('credential.')
  ) {
    return rawKey
  }
  return null
}

function isMutatingGitConfigInvocation(subArgs: readonly string[]): boolean {
  if (subArgs.length === 0) return false
  for (const arg of subArgs) {
    if (arg === '--') break
    if (GIT_CONFIG_MUTATING_FLAGS.has(arg) || arg.startsWith('--comment=')) {
      return true
    }
  }

  let hasReadOnlyFlag = false
  const positionals: string[] = []
  for (let index = 0; index < subArgs.length; index += 1) {
    const arg = subArgs[index]
    if (arg === '--') {
      positionals.push(...subArgs.slice(index + 1))
      break
    }
    if (GIT_CONFIG_READ_ONLY_FLAGS.has(arg)) {
      hasReadOnlyFlag = true
      continue
    }
    if (GIT_CONFIG_FLAGS_WITH_VALUE.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    positionals.push(arg)
  }

  if (hasReadOnlyFlag || positionals.length === 0) return false
  const firstPositional = positionals[0].toLowerCase()
  if (GIT_CONFIG_MUTATING_SUBCOMMANDS.has(firstPositional)) return true
  if (GIT_CONFIG_READ_ONLY_SUBCOMMANDS.has(firstPositional)) return false
  return positionals.length >= 2
}

function inspectSimpleCommand(cmd: ShellSimpleCommand, depth: number): string | null {
  for (const sub of cmd.substitutions) {
    const hazard = inspectBulkheadProgram(sub, depth + 1)
    if (hazard !== null) return hazard
  }

  const unwrapped = unwrapSimpleCommand(cmd)
  for (const assignment of unwrapped.assignments) {
    const blockedEnv = findBlockedGitEnvName(assignment.name)
    if (blockedEnv !== null) {
      return `Bulkhead guard blocked Git environment override "${blockedEnv}" inside a worker sandbox because it can redirect repository admin paths or inject hooks/config. Safe alternative: run git commands directly against the assigned worktree without overriding Git admin environment variables.`
    }
  }

  for (const nested of unwrapped.nestedCommands) {
    const hazard = inspectBulkheadProgram(nested, depth + 1)
    if (hazard !== null) return hazard
  }

  const cmdName = normalizeProgramName(unwrapped.rawProgram).toLowerCase()
  if (!cmdName) return null

  if (BROAD_KILL_BINARIES.has(cmdName)) {
    return `Bulkhead guard blocked "${cmdName}" because broad process kills can terminate sibling worktree processes. Safe alternative: target a specific worker-owned PID using "kill <pid>" instead of "${cmdName}".`
  }

  if (cmdName === 'kill') {
    const args = unwrapped.args.map((word) => word.value)
    // Detect `kill -9 -1`, `kill -KILL -1`, `kill -TERM 0`, `kill -- -1`, `kill -1`, `kill 0`, etc.
    const targetsAll = args.some(
      (arg, index) => (arg === '-1' || arg === '0') && (index > 0 || args.length === 1)
    )
    if (targetsAll) {
      return 'Bulkhead guard blocked broad "kill" targeting process group 0 or all processes (-1), which can terminate sibling worktrees. Safe alternative: send a signal to one explicit worker-owned PID ("kill <pid>").'
    }
  }

  if (cmdName === 'git') {
    const parsedGit = parseGitCommand(unwrapped.args)
    const globalArgCount =
      unwrapped.args.length -
      parsedGit.subArgs.length -
      (parsedGit.subcommand !== undefined ? 1 : 0)

    for (let index = 0; index < globalArgCount; index += 1) {
      const arg = unwrapped.args[index].value
      if (arg === '--') break
      if (arg === '-C' || arg === '-c' || arg === '--config-env') {
        index += 1
        continue
      }
      if (
        arg === '--git-dir' ||
        arg.startsWith('--git-dir=') ||
        arg === '--work-tree' ||
        arg.startsWith('--work-tree=')
      ) {
        const flagName = arg.split('=')[0]
        return `Bulkhead guard blocked "${flagName}" inside a worker sandbox because overriding Git admin directories can tamper with the main repository or sibling worktrees. Safe alternative: run git commands directly inside the assigned worktree without "${flagName}".`
      }
    }

    for (const entry of parsedGit.configEntries) {
      const blockedKey = findBlockedGitConfigKey(entry)
      if (blockedKey !== null) {
        return `Bulkhead guard blocked "git -c ${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
      }
    }

    const subcommand = parsedGit.subcommand?.toLowerCase()
    const subArgs = parsedGit.subArgs.map((word) => word.value)

    if (subcommand === 'config' && isMutatingGitConfigInvocation(subArgs)) {
      return 'Bulkhead guard blocked mutating "git config" inside a worker sandbox because repository config is shared with the main repository and can alter hooks or behavior across worktrees. Safe alternative: inspect configuration read-only with "git config --get <key>" or "git config --list".'
    }

    if (subcommand === 'add') {
      const hasAllFlag = subArgs.some(
        (arg) => arg === '-A' || arg === '--all' || arg === '-u' || arg === '--update'
      )
      const hasDotTarget = subArgs.some((arg) => arg === '.' || arg === './' || arg === ':/')
      const explicitPaths = subArgs.filter(
        (arg) => !arg.startsWith('-') && arg !== '.' && arg !== './' && arg !== ':/'
      )
      if (
        hasAllFlag &&
        (explicitPaths.length === 0 || subArgs.includes('-A') || subArgs.includes('--all'))
      ) {
        return 'Bulkhead guard blocked broad "git add -A/--all/-u" staging. Safe alternative: stage explicit workspace-relative file paths (for example, "git add path/to/file.ts").'
      }
      if (hasDotTarget) {
        return 'Bulkhead guard blocked broad "git add ." staging. Safe alternative: stage explicit workspace-relative file paths (for example, "git add path/to/file.ts").'
      }
    }

    if (subcommand === 'worktree') {
      const worktreeAction = subArgs[0]?.toLowerCase()
      if (worktreeAction !== undefined && BLOCKED_GIT_WORKTREE_ACTIONS.has(worktreeAction)) {
        return `Bulkhead guard blocked "git worktree ${worktreeAction}" from inside a worker sandbox. Safe alternative: leave worktree lifecycle management to the coordinator WorktreePool.`
      }
    }
  }

  return null
}

function inspectBulkheadProgram(command: string, depth: number): string | null {
  if (depth > MAX_RECURSION_DEPTH) {
    return 'Bulkhead guard blocked deeply nested shell invocation inside a worker sandbox. Safe alternative: run the command directly without deep shell nesting.'
  }
  const program = parseShellProgram(command)
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      const hazard = inspectSimpleCommand(cmd, depth)
      if (hazard !== null) return hazard
    }
  }
  return null
}

/**
 * Inspects a Bash command string for cross-worktree bulkhead hazards (`pkill`/`killall`,
 * broad `git add -A`/`.`, Git admin/hook overrides, or worktree management mutations).
 * Returns a block reason or `null`.
 */
function detectBulkheadBashHazard(command: string): string | null {
  return inspectBulkheadProgram(command, 0)
}

/**
 * `claude-bulkhead`-inspired `beforeToolCall` guard preventing cross-worktree hazards in `Bash`
 * (`pkill`/`killall` broad kills, `git add -A`/`git add .`, Git admin overrides) while
 * returning actionable safe alternatives.
 */
function createBulkheadGuardInterceptor(): ToolInterceptors {
  return {
    beforeToolCall(context) {
      if (context.toolName !== 'Bash') {
        return { action: 'allow' }
      }
      const parsed = BashCommandInputSchema.safeParse(context.input)
      if (!parsed.success) {
        return { action: 'allow' }
      }
      const hazard = detectBulkheadBashHazard(parsed.data.command)
      if (hazard !== null) {
        return { action: 'block', reason: hazard }
      }
      return { action: 'allow' }
    }
  }
}

export { createBulkheadGuardInterceptor, detectBulkheadBashHazard }
