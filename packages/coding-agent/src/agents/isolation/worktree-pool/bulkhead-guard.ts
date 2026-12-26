import * as z from 'zod'
import type { ToolInterceptors } from '../../../tools/execution/interceptors'

const BashCommandInputSchema = z.object({
  command: z.string()
})

interface ShellToken {
  readonly value: string
  readonly quoted: boolean
  readonly isEnvAssignment: boolean
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'nice'])
const BROAD_KILL_BINARIES = new Set(['pkill', 'killall', 'killall5'])
const SHELL_INVOKERS = new Set(['sh', 'bash', 'zsh', 'dash'])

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

const BLOCKED_GIT_CONFIG_EXACT_KEYS = new Set([
  'core.hookspath',
  'core.fsmonitor',
  'core.sshcommand',
  'core.attributesfile',
  'diff.external',
  'credential.helper',
  'include.path'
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

/**
 * Splits a shell command string into unquoted pipeline/list segments (separated by `&&`, `||`, `;`, `|`, `\n`),
 * also extracting inner `$(...)` and backtick command substitutions for bulkhead inspection.
 */
function extractCommandSegments(command: string): ShellToken[][] {
  const segments: ShellToken[][] = []
  let currentSegment: ShellToken[] = []
  let currentToken = ''
  let currentQuoted = false
  let seenUnquotedEquals = false
  let quotedBeforeEquals = false
  let hasToken = false
  let inSingle = false
  let inDouble = false
  let escaped = false
  const nestedCommands: string[] = []

  const flushToken = (): void => {
    if (hasToken) {
      currentSegment.push({
        value: currentToken,
        quoted: currentQuoted,
        isEnvAssignment:
          seenUnquotedEquals && !quotedBeforeEquals && ENV_ASSIGNMENT_RE.test(currentToken)
      })
      currentToken = ''
      currentQuoted = false
      seenUnquotedEquals = false
      quotedBeforeEquals = false
      hasToken = false
    }
  }

  const flushSegment = (): void => {
    flushToken()
    if (currentSegment.length > 0) {
      segments.push(currentSegment)
      currentSegment = []
    }
  }

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]
    if (escaped) {
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      currentToken += ch
      hasToken = true
      escaped = false
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false
      } else {
        currentToken += ch
        hasToken = true
      }
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = true
      currentQuoted = true
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = !inDouble
      currentQuoted = true
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      hasToken = true
      continue
    }
    if (ch === '$' && command[index + 1] === '(') {
      let depth = 1
      let cursor = index + 2
      while (cursor < command.length && depth > 0) {
        if (command[cursor] === '(') depth += 1
        else if (command[cursor] === ')') depth -= 1
        cursor += 1
      }
      nestedCommands.push(command.slice(index + 2, cursor - 1))
      index = cursor - 1
      continue
    }
    if (ch === '`') {
      const closeIndex = command.indexOf('`', index + 1)
      if (closeIndex > index) {
        nestedCommands.push(command.slice(index + 1, closeIndex))
        index = closeIndex
        continue
      }
    }
    if (!inDouble) {
      if (ch === ';' || ch === '\n' || ch === '|') {
        if (ch === '|' && command[index + 1] === '|') index += 1
        flushSegment()
        continue
      }
      if (ch === '&' && command[index + 1] === '&') {
        index += 1
        flushSegment()
        continue
      }
      if (/\s/.test(ch)) {
        flushToken()
        continue
      }
      if (ch === '=' && !seenUnquotedEquals) {
        seenUnquotedEquals = true
      }
    }
    currentToken += ch
    hasToken = true
  }
  flushSegment()

  for (const nested of nestedCommands) {
    segments.push(...extractCommandSegments(nested))
  }
  return segments
}

function findBlockedGitEnvAssignment(token: ShellToken): string | null {
  if (!token.isEnvAssignment) return null
  const eqIndex = token.value.indexOf('=')
  const envName = token.value.slice(0, eqIndex).toUpperCase()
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
  if (!rawKey) return null
  const normalized = rawKey.toLowerCase()
  if (BLOCKED_GIT_CONFIG_EXACT_KEYS.has(normalized)) return rawKey
  if (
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
    if (arg.startsWith('-')) {
      continue
    }
    positionals.push(arg)
  }

  if (hasReadOnlyFlag) return false
  if (positionals.length === 0) return false
  const firstPositional = positionals[0].toLowerCase()
  if (GIT_CONFIG_MUTATING_SUBCOMMANDS.has(firstPositional)) return true
  if (GIT_CONFIG_READ_ONLY_SUBCOMMANDS.has(firstPositional)) return false
  return positionals.length >= 2
}

interface StrippedCommandSegment {
  readonly effective: ShellToken[]
  readonly blockedGitEnv: string | null
}

function stripEnvAndWrappers(tokens: readonly ShellToken[]): StrippedCommandSegment {
  let cursor = 0
  let blockedGitEnv: string | null = null
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token.isEnvAssignment) {
      blockedGitEnv ??= findBlockedGitEnvAssignment(token)
      cursor += 1
      continue
    }
    const base = token.value.split('/').pop() ?? token.value
    if (!token.quoted && SHELL_WRAPPERS.has(base)) {
      cursor += 1
      continue
    }
    break
  }
  return { effective: tokens.slice(cursor), blockedGitEnv }
}

function inspectBulkheadHazardInSegment(tokens: readonly ShellToken[]): string | null {
  const { effective, blockedGitEnv } = stripEnvAndWrappers(tokens)
  if (blockedGitEnv !== null) {
    return `Bulkhead guard blocked Git environment override "${blockedGitEnv}" inside a worker sandbox because it can redirect repository admin paths or inject hooks/config. Safe alternative: run git commands directly against the assigned worktree without overriding Git admin environment variables.`
  }
  if (effective.length === 0) return null
  const first = effective[0]
  const cmdName = (first.value.split('/').pop() ?? first.value).toLowerCase()

  // Inspect nested `sh -c "..."` / `bash -c "..."` payloads recursively.
  if (SHELL_INVOKERS.has(cmdName)) {
    for (let index = 1; index < effective.length - 1; index += 1) {
      if (effective[index].value === '-c' || effective[index].value === '-lc') {
        const nestedHazard = detectBulkheadBashHazard(effective[index + 1].value)
        if (nestedHazard !== null) return nestedHazard
      }
    }
    return null
  }

  if (BROAD_KILL_BINARIES.has(cmdName)) {
    return `Bulkhead guard blocked "${cmdName}" because broad process kills can terminate sibling worktree processes. Safe alternative: target a specific worker-owned PID using "kill <pid>" instead of "${cmdName}".`
  }

  if (cmdName === 'kill') {
    const args = effective.slice(1).map((token) => token.value)
    // Detect `kill -9 -1`, `kill -KILL -1`, `kill -TERM 0`, `kill -- -1`, etc.
    const targetsAll = args.some((arg, index) => {
      if (arg === '-1' && index > 0) return true
      if (arg === '0' && index > 0) return true
      if (arg === '-1' && args.length === 1) return true
      return false
    })
    if (targetsAll) {
      return 'Bulkhead guard blocked broad "kill" targeting process group 0 or all processes (-1), which can terminate sibling worktrees. Safe alternative: send a signal to one explicit worker-owned PID ("kill <pid>").'
    }
  }

  if (cmdName === 'git') {
    // Inspect global git flags (`-C <dir>`, `-c k=v`, `--config-env`, `--git-dir`, `--work-tree`).
    let cursor = 1
    while (cursor < effective.length) {
      const arg = effective[cursor].value
      if (
        arg === '--git-dir' ||
        arg.startsWith('--git-dir=') ||
        arg === '--work-tree' ||
        arg.startsWith('--work-tree=')
      ) {
        const flagName = arg.split('=')[0]
        return `Bulkhead guard blocked "${flagName}" inside a worker sandbox because overriding Git admin directories can tamper with the main repository or sibling worktrees. Safe alternative: run git commands directly inside the assigned worktree without "${flagName}".`
      }
      if (arg === '-c' || arg === '--config-env') {
        const spec = effective[cursor + 1]?.value ?? ''
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git ${arg} ${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 2
        continue
      }
      if (arg.startsWith('-c') && arg.length > 2) {
        const spec = arg.slice(2)
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git -c ${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 1
        continue
      }
      if (arg.startsWith('--config-env=')) {
        const spec = arg.slice('--config-env='.length)
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git --config-env=${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 1
        continue
      }
      if (arg === '-C') {
        cursor += 2
        continue
      }
      if (arg.startsWith('-')) {
        cursor += 1
        continue
      }
      break
    }
    const subcommand = effective[cursor]?.value.toLowerCase()
    const subArgs = effective.slice(cursor + 1).map((token) => token.value)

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

/**
 * Inspects a Bash command string for cross-worktree bulkhead hazards (`pkill`/`killall`,
 * broad `git add -A`/`.`, or worktree management mutations). Returns a block reason or `null`.
 */
function detectBulkheadBashHazard(command: string): string | null {
  const segments = extractCommandSegments(command)
  for (const segment of segments) {
    const hazard = inspectBulkheadHazardInSegment(segment)
    if (hazard !== null) return hazard
  }
  return null
}

/**
 * `claude-bulkhead`-inspired `beforeToolCall` guard preventing cross-worktree hazards in `Bash`
 * (`pkill`/`killall` broad kills, `git add -A`/`git add .` without explicit paths) while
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
