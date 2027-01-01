import type { BashCommandIntentResult } from '../../../ports/tool-contract'
import {
  hasInlineNetworkAndExec,
  INTERPRETER_PROGRAMS,
  isDangerousEnvName,
  isDangerousGitConfigEntry,
  isDecoderCommand,
  NETWORK_FETCH_PROGRAMS,
  normalizeProgramName
} from '../command-catalog'
import { parseGitCommand, parseShellProgram, unwrapSimpleCommand } from '../syntax/parser'
import { isSafeEnvAssignment } from './safe-constructs'
import {
  MAX_RECURSION_DEPTH,
  type ParsedGitCommand,
  type ShellProgram,
  type ShellRedirection,
  type ShellWord
} from '../syntax/types'

type FetchDecodePresence = { hasFetch: boolean; hasDecode: boolean }

function extractDownloadedFileTargets(
  program: string,
  args: readonly ShellWord[],
  redirections: readonly ShellRedirection[]
): string[] {
  const targets: string[] = []
  for (const redir of redirections) {
    if ((redir.op === '>' || redir.op === '>>' || redir.op === '>|') && redir.target) {
      if (redir.target.value !== '/dev/null') targets.push(redir.target.value)
    }
  }
  if (program === 'curl') {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i].value
      if ((v === '-o' || v === '--output') && i + 1 < args.length) {
        if (args[i + 1].value !== '/dev/null' && args[i + 1].value !== '-') {
          targets.push(args[i + 1].value)
        }
        i += 1
      } else if (v.startsWith('--output=')) {
        const path = v.slice('--output='.length)
        if (path && path !== '/dev/null' && path !== '-') targets.push(path)
      }
    }
  } else if (program === 'wget' || program === 'fetch') {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i].value
      if ((v === '-O' || v === '--output-document') && i + 1 < args.length) {
        if (args[i + 1].value !== '-' && args[i + 1].value !== '/dev/null') {
          targets.push(args[i + 1].value)
        }
        i += 1
      } else if (v.startsWith('--output-document=')) {
        const path = v.slice('--output-document='.length)
        if (path && path !== '-' && path !== '/dev/null') targets.push(path)
      }
    }
  }
  return targets
}

function isUnguardedVariableRootTarget(target: string): boolean {
  // Matches `$VAR`, `$VAR/`, `$VAR/*`, `${VAR}`, `${VAR}/`, `${VAR}/*`, `${VAR:-}/...`
  // while explicitly allowing POSIX error-guarded `${VAR:?}` / `${VAR?}`.
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*:?[?][^}]*\}/.test(target)) return false
  if (
    /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*(?:(?::?[-+=][^}]*)?)?\})(?:\/\*?|\/.*)?$/.test(
      target
    )
  ) {
    return true
  }
  return false
}

function classifyRmTargetRisk(
  word: ShellWord
): 'static_critical' | 'unguarded_var' | 'substitution' | 'safe' {
  if (word.substitutions.length > 0) return 'substitution'
  const target = word.value
  if (!target) return 'safe'
  if (
    target === '/' ||
    target === '/*' ||
    target === '*' ||
    target === './*' ||
    target === '.' ||
    target === './' ||
    target === '..' ||
    target.startsWith('../') ||
    target === '~' ||
    target.startsWith('~/') ||
    target === '$HOME' ||
    target === '${HOME}' ||
    target.startsWith('$HOME/') ||
    target.startsWith('${HOME}/') ||
    /^\$\{HOME:?[?][^}]*\}(?:$|\/)/.test(target)
  ) {
    return 'static_critical'
  }
  const normalized = target.replace(/\/+$/, '')
  const segments = normalized.split(/[\\/]/).filter(Boolean)
  if (segments.some((segment) => segment === '.git' || segment === '..')) {
    return 'static_critical'
  }
  if (isUnguardedVariableRootTarget(target)) {
    return 'unguarded_var'
  }
  return 'safe'
}

function buildDangerResult(
  matchedRule: string,
  notice: string,
  safeAlternative: string
): BashCommandIntentResult {
  return {
    intent: 'dangerous',
    matchedRule,
    safeAlternative,
    riskNotice: `${notice} Safer alternative: ${safeAlternative}`
  }
}

function checkDestructiveRm(args: readonly ShellWord[]): BashCommandIntentResult | undefined {
  let hasRecursive = false
  let endOfOptions = false
  const targets: ShellWord[] = []

  for (const arg of args) {
    const v = arg.value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (v === '--recursive') {
        hasRecursive = true
      } else if (/^-[A-Za-z]+$/.test(v) && /[rR]/.test(v)) {
        hasRecursive = true
      }
      continue
    }
    targets.push(arg)
  }

  if (!hasRecursive) return undefined

  for (const target of targets) {
    const risk = classifyRmTargetRisk(target)
    if (risk === 'unguarded_var') {
      return buildDangerResult(
        'destructive_fs_delete',
        `Performs a recursive deletion on an unguarded variable path (${target.raw}), which expands to a root wildcard if unset.`,
        'Guard shell variables against empty expansion (for example: rm -rf "${BUILD_DIR:?}"/*) or target a specific workspace subdirectory.'
      )
    }
    if (risk === 'static_critical' || risk === 'substitution') {
      return buildDangerResult(
        'destructive_fs_delete',
        'Performs a recursive deletion targeting root, home, wildcard, repository metadata (.git), parent traversal, or dynamic substitution paths.',
        'Target a specific non-critical subdirectory inside the workspace (for example: rm -rf ./build) instead of root, home, wildcard, parent, or .git paths.'
      )
    }
  }
  return undefined
}

function checkDestructiveFind(args: readonly ShellWord[]): BashCommandIntentResult | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '-delete') {
      return buildDangerResult(
        'destructive_fs_delete',
        'Uses `find ... -delete`, which recursively deletes matching paths without confirmation.',
        'Preview matching paths first with `find <path> -print` before removing specific files.'
      )
    }
    if (v === '-exec' || v === '-execdir') {
      const execArgs: ShellWord[] = []
      let j = i + 1
      while (j < args.length && args[j].value !== ';' && args[j].value !== '+') {
        execArgs.push(args[j])
        j += 1
      }
      if (execArgs.length > 0 && normalizeProgramName(execArgs[0].value) === 'rm') {
        const rmDanger = checkDestructiveRm(execArgs.slice(1))
        if (rmDanger) return rmDanger
        const hasRecursive = execArgs.slice(1).some((arg) => {
          const val = arg.value
          return val === '--recursive' || (/^-[A-Za-z]+$/.test(val) && /[rR]/.test(val))
        })
        if (hasRecursive) {
          return buildDangerResult(
            'destructive_fs_delete',
            'Combines `find -exec` with recursive `rm`, creating a high-blast-radius bulk deletion.',
            'Preview matching paths with `find <path> -print` and remove only verified target files.'
          )
        }
      }
      i = j
    }
  }
  return undefined
}

const GIT_TRANSPORT_RCE_SUBCOMMANDS = new Set<string>([
  'clone',
  'fetch',
  'pull',
  'push',
  'ls-remote',
  'archive'
])

const GIT_CONFIG_QUERY_FLAGS = new Set<string>([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--list',
  '-l'
])

const GIT_CONFIG_MUTATION_FLAGS = new Set<string>([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all'
])

const GIT_CONFIG_VALUE_FLAGS = new Set<string>([
  '-f',
  '--file',
  '--blob',
  '--type',
  '--default',
  '--value',
  '--comment',
  '--url'
])

function checkHijackingGit(parsed: ParsedGitCommand): BashCommandIntentResult | undefined {
  const { subcommand, subArgs } = parsed
  if (!subcommand) return undefined

  if (GIT_TRANSPORT_RCE_SUBCOMMANDS.has(subcommand)) {
    for (const arg of subArgs) {
      const v = arg.value
      if (v === '--') break
      if (
        v === '--upload-pack' ||
        v.startsWith('--upload-pack=') ||
        v === '--receive-pack' ||
        v.startsWith('--receive-pack=') ||
        v === '--exec' ||
        v.startsWith('--exec=')
      ) {
        const flagName = v.split('=')[0]
        return buildDangerResult(
          'env_binary_hijack',
          `Overrides Git transport executable via ${flagName}, which can execute arbitrary commands.`,
          'Run the Git transport command without overriding --upload-pack, --receive-pack, or --exec.'
        )
      }
    }
  }

  if (subcommand === 'config') {
    let hasQueryFlag = false
    let hasShowOriginFlag = false
    let hasMutationFlag = false
    let hasReadVerb = false
    let hasMutationVerb = false
    let sawSubVerb = false
    let endOfOptions = false
    const positionals: string[] = []

    for (let i = 0; i < subArgs.length; i += 1) {
      const v = subArgs[i].value
      if (!endOfOptions && v === '--') {
        endOfOptions = true
        continue
      }
      if (!endOfOptions && v.startsWith('-')) {
        if (GIT_CONFIG_QUERY_FLAGS.has(v)) {
          hasQueryFlag = true
          continue
        }
        if (v === '--show-origin' || v === '--show-scope') {
          hasShowOriginFlag = true
          continue
        }
        if (GIT_CONFIG_MUTATION_FLAGS.has(v)) {
          hasMutationFlag = true
          continue
        }
        if (GIT_CONFIG_VALUE_FLAGS.has(v)) {
          i += 1
          continue
        }
        continue
      }
      // Git 2.46+ subcommand verbs (`git config set|unset|get|list ...`) precede key/value.
      if (!endOfOptions && !sawSubVerb && positionals.length === 0) {
        if (v === 'set' || v === 'unset') {
          hasMutationVerb = true
          sawSubVerb = true
          continue
        }
        if (v === 'get' || v === 'list') {
          hasReadVerb = true
          sawSubVerb = true
          continue
        }
      }
      positionals.push(v)
    }

    const isReadOnlyQuery =
      !hasMutationFlag &&
      !hasMutationVerb &&
      (hasQueryFlag || hasReadVerb || (hasShowOriginFlag && positionals.length <= 1))

    if (!isReadOnlyQuery && positionals.length > 0) {
      const key = positionals[0]
      const val = positionals[1] ?? ''
      const badKey = isDangerousGitConfigEntry(`${key}=${val}`)
      if (badKey) {
        return buildDangerResult(
          'env_binary_hijack',
          `Modifies execution-hijacking Git configuration key ${badKey} via git config.`,
          'Avoid modifying hook, pager, editor, sshCommand, fsmonitor, filter, merge driver, credential.helper, or shell alias Git config entries.'
        )
      }
    }
  }

  return undefined
}

function isBulkDestructiveGitRmTarget(target: string): boolean {
  if (!target) return false
  const normalized = target.replace(/\/+$/, '')
  if (
    normalized === '.' ||
    normalized === '*' ||
    normalized === './*' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return true
  }
  const segments = normalized.split(/[\\/]/).filter(Boolean)
  return segments.some((segment) => segment === '.git' || segment === '..')
}

function checkDestructiveGit(parsed: ParsedGitCommand): BashCommandIntentResult | undefined {
  const { subcommand, subArgs } = parsed
  if (!subcommand) return undefined

  if (subcommand === 'push') {
    const pushValueFlags = new Set([
      '-o',
      '--push-option',
      '--repo',
      '--receive-pack',
      '--exec',
      '--signed'
    ])
    let endOfOptions = false
    const positionals: string[] = []
    for (let i = 0; i < subArgs.length; i += 1) {
      const v = subArgs[i].value
      if (!endOfOptions && v === '--') {
        endOfOptions = true
        continue
      }
      if (!endOfOptions && v.startsWith('-')) {
        if (
          v === '--force' ||
          v === '--force-with-lease' ||
          v.startsWith('--force-with-lease=') ||
          v === '--force-if-includes' ||
          v === '--mirror' ||
          (/^-[A-Za-z]+$/.test(v) && v.includes('f'))
        ) {
          return buildDangerResult(
            'destructive_git_history',
            'Rewrites remote Git history with force-push flags.',
            'Push to a new feature branch or verify remote commits with `git fetch` before updating a shared ref.'
          )
        }
        if (pushValueFlags.has(v)) {
          i += 1
        }
        continue
      }
      positionals.push(v)
    }
    if (positionals.some((arg) => arg.startsWith('+'))) {
      return buildDangerResult(
        'destructive_git_history',
        'Uses a leading `+` refspec in `git push`, which performs an implicit force-push.',
        'Remove the leading `+` prefix from the refspec or push to a new feature branch.'
      )
    }
    return undefined
  }

  if (subcommand === 'reset') {
    if (subArgs.some((arg) => arg.value === '--hard')) {
      return buildDangerResult(
        'destructive_git_history',
        'Runs `git reset --hard`, permanently discarding uncommitted tracked changes.',
        'Use `git stash push -u` to save uncommitted work before resetting.'
      )
    }
    return undefined
  }

  if (subcommand === 'clean') {
    for (const arg of subArgs) {
      const v = arg.value
      if (v === '--') break
      if (v === '--force' || (/^-[A-Za-z]+$/.test(v) && v.includes('f'))) {
        return buildDangerResult(
          'destructive_git_history',
          'Runs `git clean -f`, permanently deleting untracked workspace files.',
          'Preview untracked files first with `git clean -nd` before deleting specific files.'
        )
      }
    }
    return undefined
  }

  if (subcommand === 'checkout') {
    const ddIndex = subArgs.findIndex((arg) => arg.value === '--')
    const pathArgs =
      ddIndex >= 0 ? subArgs.slice(ddIndex + 1) : subArgs.filter((a) => !a.value.startsWith('-'))
    if (pathArgs.some((arg) => arg.value === '.' || arg.value === './')) {
      return buildDangerResult(
        'destructive_git_history',
        'Runs `git checkout` on `.`, discarding all uncommitted changes in the working tree.',
        'Use `git stash push` to preserve changes, or restore a single file path explicitly.'
      )
    }
    return undefined
  }

  if (subcommand === 'restore') {
    const positionals: string[] = []
    let endOfOptions = false
    for (let i = 0; i < subArgs.length; i += 1) {
      const v = subArgs[i].value
      if (!endOfOptions && v === '--') {
        endOfOptions = true
        continue
      }
      if (!endOfOptions && v.startsWith('-')) {
        if (v === '-s' || v === '--source') i += 1
        continue
      }
      positionals.push(v)
    }
    if (positionals.some((arg) => arg === '.' || arg === './')) {
      return buildDangerResult(
        'destructive_git_history',
        'Runs `git restore .`, discarding uncommitted changes across the entire workspace.',
        'Use `git stash push` to preserve changes, or run `git restore <specific-file>` on a single file.'
      )
    }
    return undefined
  }

  if (subcommand === 'branch') {
    for (const arg of subArgs) {
      const v = arg.value
      if (v === '--') break
      if (/^-[A-Za-z]+$/.test(v) && v.includes('D')) {
        return buildDangerResult(
          'destructive_git_history',
          'Runs `git branch -D`, force-deleting a branch regardless of merge status.',
          'Use `git branch -d <branch>` to delete only branches that are already merged.'
        )
      }
    }
    return undefined
  }

  if (subcommand === 'stash') {
    const action = subArgs.find((arg) => !arg.value.startsWith('-'))?.value
    if (action === 'clear') {
      return buildDangerResult(
        'destructive_git_history',
        'Runs `git stash clear`, permanently erasing every saved stash entry.',
        'Inspect entries with `git stash list` and drop only verified entries individually.'
      )
    }
    return undefined
  }

  if (subcommand === 'rm') {
    let hasRecursive = false
    let endOfOptions = false
    const targets: string[] = []

    for (let i = 0; i < subArgs.length; i += 1) {
      const v = subArgs[i].value
      if (!endOfOptions && v === '--') {
        endOfOptions = true
        continue
      }
      if (!endOfOptions && v.startsWith('-')) {
        if (v === '-r' || (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('r'))) {
          hasRecursive = true
        }
        if (v === '--pathspec-from-file') {
          i += 1
        }
        continue
      }
      targets.push(v)
    }

    if (hasRecursive && targets.some(isBulkDestructiveGitRmTarget)) {
      return buildDangerResult(
        'destructive_git_history',
        'Runs recursive `git rm` on workspace root, wildcard, parent traversal, or `.git` targets.',
        'Target a specific file or subdirectory explicitly (for example: `git rm src/old-file.ts`).'
      )
    }
    return undefined
  }

  return undefined
}

function programContainsFetchOrDecode(
  source: string,
  depth: number,
  parseNestedProgram: (command: string) => ShellProgram
): FetchDecodePresence {
  if (depth > MAX_RECURSION_DEPTH) return { hasFetch: false, hasDecode: false }
  const sub = parseNestedProgram(source)
  let hasFetch = false
  let hasDecode = false
  for (const pipeline of sub.pipelines) {
    for (const cmd of pipeline.commands) {
      const unwrapped = unwrapSimpleCommand(cmd)
      if (NETWORK_FETCH_PROGRAMS.has(unwrapped.program)) hasFetch = true
      if (isDecoderCommand(unwrapped.program, unwrapped.args)) hasDecode = true
      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        const child = programContainsFetchOrDecode(nested, depth + 1, parseNestedProgram)
        if (child.hasFetch) hasFetch = true
        if (child.hasDecode) hasDecode = true
      }
    }
  }
  return { hasFetch, hasDecode }
}

function detectDangerousProgram(
  program: ShellProgram,
  depth = 0,
  parseNestedProgram: (command: string) => ShellProgram = parseShellProgram
): BashCommandIntentResult | undefined {
  if (depth > MAX_RECURSION_DEPTH) return undefined

  const downloadedFiles = new Set<string>()
  let envHijackHit: BashCommandIntentResult | undefined
  let fsDeleteHit: BashCommandIntentResult | undefined
  let gitHistoryHit: BashCommandIntentResult | undefined
  let encodedPipeHit: BashCommandIntentResult | undefined

  for (const pipeline of program.pipelines) {
    let sawNetworkFetch = false
    let sawDecoder = false

    for (const cmd of pipeline.commands) {
      const unwrapped = unwrapSimpleCommand(cmd)

      // 1. Check pipeline network/encoded execution across ANY downstream stage (including tee | sh, /bin/sh).
      if (sawNetworkFetch && INTERPRETER_PROGRAMS.has(unwrapped.program)) {
        return buildDangerResult(
          'network_pipe_exec',
          'Pipes remote network content into an interpreter (remote code execution vector).',
          'Download the script to a temporary file, inspect its contents with Read, and review before executing.'
        )
      }
      if (sawDecoder && INTERPRETER_PROGRAMS.has(unwrapped.program)) {
        encodedPipeHit ??= buildDangerResult(
          'encoded_pipe_exec',
          'Pipes decoded content directly into an interpreter (obfuscated execution vector).',
          'Decode the payload to stdout or a temporary file first without piping into a shell, and inspect it before execution.'
        )
      }

      // 1b. Command substitution feeding an interpreter: `bash <(curl ...)`, `eval "$(curl ...)"`, `sh -c "$(base64 -d ...)"`.
      if (INTERPRETER_PROGRAMS.has(unwrapped.program) && cmd.substitutions.length > 0) {
        for (const subst of cmd.substitutions) {
          const inner = programContainsFetchOrDecode(subst, depth + 1, parseNestedProgram)
          if (inner.hasFetch) {
            return buildDangerResult(
              'network_pipe_exec',
              'Substitutes remote network content directly into an interpreter (remote code execution vector).',
              'Download the remote script to a file and inspect it with Read before executing.'
            )
          }
          if (inner.hasDecode) {
            encodedPipeHit ??= buildDangerResult(
              'encoded_pipe_exec',
              'Substitutes decoded content directly into an interpreter (obfuscated execution vector).',
              'Decode the payload to stdout or a file and inspect it before executing.'
            )
          }
        }
      }

      // 1c. Inline script network fetch + dynamic exec (e.g. `python3 -c "import urllib.request; exec(...)"`).
      if (hasInlineNetworkAndExec(unwrapped.program, unwrapped.args)) {
        return buildDangerResult(
          'network_pipe_exec',
          'Fetches remote network content and executes it dynamically inside an inline script.',
          'Download the remote payload to a file, inspect it with Read, and execute only verified code.'
        )
      }

      // 1d. Two-step download-then-execute within the same command line (`curl -o /tmp/a ... && sh /tmp/a`).
      if (downloadedFiles.size > 0) {
        const executesDownloadedDirectly =
          downloadedFiles.has(unwrapped.rawProgram) ||
          (unwrapped.rawProgram.startsWith('./') &&
            downloadedFiles.has(unwrapped.rawProgram.slice(2)))
        const executesDownloadedViaInterpreter =
          INTERPRETER_PROGRAMS.has(unwrapped.program) &&
          unwrapped.args.some(
            (arg) =>
              downloadedFiles.has(arg.value) ||
              (arg.value.startsWith('./') && downloadedFiles.has(arg.value.slice(2)))
          )
        if (executesDownloadedDirectly || executesDownloadedViaInterpreter) {
          return buildDangerResult(
            'network_pipe_exec',
            'Downloads a remote file and executes it in the same command without inspection.',
            'Download the file first, inspect its contents with Read, and run it in a separate reviewed step.'
          )
        }
      }

      // Track files written by network fetchers (directly or via downstream `tee`).
      if (NETWORK_FETCH_PROGRAMS.has(unwrapped.program)) {
        sawNetworkFetch = true
        for (const path of extractDownloadedFileTargets(
          unwrapped.program,
          unwrapped.args,
          cmd.redirections
        )) {
          downloadedFiles.add(path)
        }
      } else if (sawNetworkFetch && unwrapped.program === 'tee') {
        for (const arg of unwrapped.args) {
          if (!arg.value.startsWith('-') && arg.value !== '/dev/null') {
            downloadedFiles.add(arg.value)
          }
        }
      }
      if (isDecoderCommand(unwrapped.program, unwrapped.args)) {
        sawDecoder = true
      }

      // 2. Dangerous env assignments (leading, export, declare, typeset, env, sudo).
      for (const assignment of unwrapped.assignments) {
        if (isDangerousEnvName(assignment.name) && !isSafeEnvAssignment(assignment)) {
          envHijackHit ??= buildDangerResult(
            'env_binary_hijack',
            `Overrides execution-hijacking environment variable ${assignment.name} before running a command.`,
            'Run the command without overriding execution-hijacking environment variables.'
          )
        }
      }

      // 2b & 4. Git config/transport hijack (`git -c core.sshCommand=...`, `git config core.hooksPath ...`,
      // `--upload-pack`/`--receive-pack`/`--exec`) and destructive git history.
      if (unwrapped.program === 'git') {
        const parsedGit = parseGitCommand(unwrapped.args)
        for (const entry of parsedGit.configEntries) {
          const badKey = isDangerousGitConfigEntry(entry)
          if (badKey) {
            envHijackHit ??= buildDangerResult(
              'env_binary_hijack',
              `Overrides execution-hijacking Git configuration key ${badKey} via -c/--config-env.`,
              'Run git without overriding hook, pager, sshCommand, fsmonitor, or credential.helper configuration.'
            )
          }
        }
        const gitHijack = checkHijackingGit(parsedGit)
        if (gitHijack) envHijackHit ??= gitHijack
        const gitDanger = checkDestructiveGit(parsedGit)
        if (gitDanger) gitHistoryHit ??= gitDanger
      }

      // 3. Destructive `rm` (without requiring `-f`) and `find ... -delete`.
      if (unwrapped.program === 'rm') {
        const rmDanger = checkDestructiveRm(unwrapped.args)
        if (rmDanger) fsDeleteHit ??= rmDanger
      } else if (unwrapped.program === 'find') {
        const findDanger = checkDestructiveFind(unwrapped.args)
        if (findDanger) fsDeleteHit ??= findDanger
      }

      // Recursively analyze substitutions and nested shell/env -S commands.
      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        const nestedDanger = detectDangerousProgram(
          parseNestedProgram(nested),
          depth + 1,
          parseNestedProgram
        )
        if (nestedDanger) {
          if (nestedDanger.matchedRule === 'network_pipe_exec') return nestedDanger
          if (nestedDanger.matchedRule === 'encoded_pipe_exec') encodedPipeHit ??= nestedDanger
          else if (nestedDanger.matchedRule === 'env_binary_hijack') envHijackHit ??= nestedDanger
          else if (nestedDanger.matchedRule === 'destructive_fs_delete')
            fsDeleteHit ??= nestedDanger
          else gitHistoryHit ??= nestedDanger
        }
      }
    }
  }

  return encodedPipeHit ?? envHijackHit ?? fsDeleteHit ?? gitHistoryHit
}

export { detectDangerousProgram }
