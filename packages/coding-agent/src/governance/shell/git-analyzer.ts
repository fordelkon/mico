import { analyzeShellCommand } from './analyzed-command'
import { isDangerousGitConfigEntry } from './command-catalog'
import { tokenizeShellCommand } from './lexer'
import { parseGitCommand, unwrapSimpleCommand } from './parser'
import { isReadOnlyPipeline, isSafeReadOnlyGitSubcommand } from './read-analyzer'
import { isHarmlessRedirection, isSafeEnvAssignment } from './safe-constructs'
import type {
  BashCommandIntentResult,
  GitCommandAnalysis,
  GitWriteScope,
  ShellProgram,
  ShellRedirection,
  ShellSimpleCommand,
  ShellWord
} from './types'

const EMPTY_GIT_ANALYSIS: GitCommandAnalysis = {
  isPureGitCommand: false,
  writeScope: 'none',
  isRemote: false,
  hasPathOverride: false,
  subcommands: []
}

const HIGH_RISK_DANGER_RULES = new Set<string>([
  'env_binary_hijack',
  'network_pipe_exec',
  'encoded_pipe_exec'
])

const HEREDOC_CAT_MESSAGE_SUBCOMMANDS = new Set<string>(['commit', 'tag', 'merge', 'notes'])

const SAFE_GIT_GLOBAL_BOOL_FLAGS = new Set<string>([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--no-advice',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs'
])

const GIT_ALWAYS_CONFIG_SUBCOMMANDS = new Set<string>(['init', 'clone', 'sparse-checkout'])

const GIT_ALWAYS_METADATA_SUBCOMMANDS = new Set<string>([
  'add',
  'commit',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'reset',
  'restore',
  'rm',
  'mv',
  'clean',
  'am',
  'apply',
  'bisect',
  'gc',
  'prune',
  'repack',
  'fsck',
  'commit-tree',
  'update-index',
  'read-tree',
  'write-tree',
  'update-ref',
  'fetch',
  'pull'
])

const GIT_READ_OR_METADATA_SUBCOMMANDS = new Set<string>([
  'notes',
  'reflog',
  'tag',
  'stash',
  'symbolic-ref'
])

const GIT_READ_OR_CONFIG_SUBCOMMANDS = new Set<string>([
  'config',
  'remote',
  'submodule',
  'worktree'
])

const GIT_REMOTE_ALWAYS_SUBCOMMANDS = new Set<string>([
  'push',
  'pull',
  'fetch',
  'clone',
  'ls-remote',
  'send-email'
])

const GIT_WRITE_SCOPE_RANK = {
  none: 0,
  metadata: 1,
  config: 2
} as const satisfies Record<GitWriteScope, number>

const HEREDOC_CAT_HEADER_RE =
  /^[ \t\r\n]*cat[ \t]+(<<-?)[ \t]*'([A-Za-z_][A-Za-z0-9_-]*)'[ \t]*\r?\n/

const DIRECT_HEREDOC_DELIM_RE = /^'([A-Za-z_][A-Za-z0-9_-]*)'/

const SHELL_WORD_BOUNDARY_RE = /[ \t\r\n;|&()<>#]/

const TRAILING_FD_RE = /(^|[ \t\r\n;|&()])(\d+)$/

type SafeHeredocCatMatch = {
  op: '<<' | '<<-'
  delimiter: string
  nextIndex: number
}

type HeredocPreprocessResult = {
  ok: boolean
  normalized: string
  heredocSentinel: string
}

type ParsedGitGlobalArgs = {
  subcommandWord?: ShellWord
  subArgs: ShellWord[]
  hasPathOverride: boolean
  hasUnsafeGlobalFlag: boolean
}

type GitAnalysisState = {
  isRemote: boolean
  hasPathOverride: boolean
  subcommands: string[]
}

function maxGitWriteScope(a: GitWriteScope, b: GitWriteScope): GitWriteScope {
  return GIT_WRITE_SCOPE_RANK[a] >= GIT_WRITE_SCOPE_RANK[b] ? a : b
}

function isClosingHeredocLine(line: string, op: '<<' | '<<-', delimiter: string): boolean {
  return op === '<<-' ? line.replace(/^\t+/, '') === delimiter : line === delimiter
}

/**
 * Matches ONLY a literal single-quoted `cat <<'TAG'\n...\nTAG` (or `<<-'TAG'`) command
 * substitution body with zero other commands, zero pipes, zero extra arguments, and zero
 * trailing statements after the FIRST matching closing delimiter line.
 */
function isSafeLiteralHeredocCatSubstitution(source: string): boolean {
  const headerMatch = HEREDOC_CAT_HEADER_RE.exec(source)
  if (!headerMatch) return false

  const op: '<<' | '<<-' = headerMatch[1] === '<<-' ? '<<-' : '<<'
  const delimiter = headerMatch[2]
  const rest = source.slice(headerMatch[0].length)
  const lines = rest.split(/\r?\n/)

  let closingLineIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (isClosingHeredocLine(lines[i], op, delimiter)) {
      closingLineIndex = i
      break
    }
  }
  if (closingLineIndex < 0) return false

  for (let i = closingLineIndex + 1; i < lines.length; i += 1) {
    if (!/^[ \t]*$/.test(lines[i])) return false
  }
  return true
}

/**
 * Matches `$(cat <<'TAG'\n...\nTAG\n)` starting at `$` (`openIndex`).
 * Stops at the FIRST closing delimiter line so injected commands after the delimiter
 * are never swallowed.
 */
function matchSafeLiteralHeredocCatAt(
  source: string,
  openIndex: number
): SafeHeredocCatMatch | undefined {
  if (source[openIndex] !== '$' || source[openIndex + 1] !== '(' || source[openIndex + 2] === '(') {
    return undefined
  }
  const contentStart = openIndex + 2
  const headerMatch = HEREDOC_CAT_HEADER_RE.exec(source.slice(contentStart))
  if (!headerMatch) return undefined

  const op: '<<' | '<<-' = headerMatch[1] === '<<-' ? '<<-' : '<<'
  const delimiter = headerMatch[2]
  let pos = contentStart + headerMatch[0].length

  while (pos < source.length) {
    const nlIdx = source.indexOf('\n', pos)
    const lineEnd = nlIdx >= 0 ? nlIdx : source.length
    const rawLine =
      lineEnd > pos && source[lineEnd - 1] === '\r'
        ? source.slice(pos, lineEnd - 1)
        : source.slice(pos, lineEnd)
    const nextPos = nlIdx >= 0 ? nlIdx + 1 : source.length

    if (isClosingHeredocLine(rawLine, op, delimiter)) {
      let closePos = nextPos
      while (closePos < source.length && /[ \t\r\n]/.test(source[closePos])) {
        closePos += 1
      }
      if (source[closePos] === ')') {
        return { op, delimiter, nextIndex: closePos + 1 }
      }
      return undefined
    }
    pos = nextPos
  }
  return undefined
}

function scanBalancedCommandSubstitution(source: string, openParenIndex: number): number {
  let depth = 1
  let index = openParenIndex + 1
  let quote: "'" | '"' | null = null

  while (index < source.length && depth > 0) {
    const ch = source[index]
    if (quote === "'") {
      if (ch === "'") quote = null
      index += 1
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && index + 1 < source.length) {
        index += 2
        continue
      }
      if (ch === '"') quote = null
      index += 1
      continue
    }
    if (ch === '\\' && index + 1 < source.length) {
      index += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      index += 1
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    index += 1
  }
  return index
}

function scanBacktickVerbatim(source: string, openIndex: number): number {
  let index = openIndex + 1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\' && index + 1 < source.length) {
      index += 2
      continue
    }
    if (ch === '`') return index + 1
    index += 1
  }
  return index
}

/**
 * Preprocesses safe literal single-quoted heredocs before shell parsing:
 * 1. Collapses validated `$(cat <<'TAG'\n<body>\nTAG\n)` bodies to empty-body
 *    `$(cat <<'TAG'\nTAG\n)` so apostrophes, unmatched parens, or prose inside
 *    commit messages never corrupt lexing or cause false-positive danger hits while
 *    preserving the command-substitution AST shape for subcommand validation.
 * 2. Strips top-level direct single-quoted stdin heredocs (`<<'TAG'` / `<<-'TAG'`),
 *    verifying a matching closing delimiter line exists and replacing the redirection
 *    with an unspoofable `0<sentinel` accepted ONLY on stage-0 `git` commands.
 * Fails closed (`ok: false`) on unquoted/non-single-quoted, non-stdin-fd, or unclosed heredocs.
 */
function preprocessSafeLiteralHeredocs(source: string): HeredocPreprocessResult {
  let heredocSentinel = '__MICO_SAFE_LITERAL_HEREDOC__'
  while (source.includes(heredocSentinel)) {
    heredocSentinel += '_'
  }

  let out = ''
  let index = 0
  const pendingHeredocs: Array<{ op: '<<' | '<<-'; delimiter: string }> = []

  while (index < source.length) {
    const ch = source[index]

    // Single-quoted literal string: copy verbatim.
    if (ch === "'") {
      const end = source.indexOf("'", index + 1)
      if (end < 0) {
        out += source.slice(index)
        index = source.length
      } else {
        out += source.slice(index, end + 1)
        index = end + 1
      }
      continue
    }

    // ANSI-C `$'...'` literal string: copy verbatim respecting backslash escapes.
    if (ch === '$' && source[index + 1] === "'") {
      let cursor = index + 2
      while (cursor < source.length && source[cursor] !== "'") {
        cursor += source[cursor] === '\\' && cursor + 1 < source.length ? 2 : 1
      }
      const end = cursor < source.length ? cursor + 1 : source.length
      out += source.slice(index, end)
      index = end
      continue
    }

    // Double-quoted string: normalize validated `$(cat <<'TAG'\n...\nTAG\n)` inside.
    if (ch === '"') {
      out += '"'
      index += 1
      while (index < source.length) {
        const inner = source[index]
        if (inner === '\\' && index + 1 < source.length) {
          out += source.slice(index, index + 2)
          index += 2
          continue
        }
        if (inner === '"') {
          out += '"'
          index += 1
          break
        }
        if (inner === '$' && source[index + 1] === '(') {
          const matched = matchSafeLiteralHeredocCatAt(source, index)
          if (matched) {
            out += `$(cat ${matched.op}'${matched.delimiter}'\n${matched.delimiter}\n)`
            index = matched.nextIndex
            continue
          }
          const end = scanBalancedCommandSubstitution(source, index + 1)
          out += source.slice(index, end)
          index = end
          continue
        }
        if (inner === '`') {
          const end = scanBacktickVerbatim(source, index)
          out += source.slice(index, end)
          index = end
          continue
        }
        out += inner
        index += 1
      }
      continue
    }

    // Top-level command substitution `$(...)`.
    if (ch === '$' && source[index + 1] === '(') {
      const matched = matchSafeLiteralHeredocCatAt(source, index)
      if (matched) {
        out += `$(cat ${matched.op}'${matched.delimiter}'\n${matched.delimiter}\n)`
        index = matched.nextIndex
        continue
      }
      const end = scanBalancedCommandSubstitution(source, index + 1)
      out += source.slice(index, end)
      index = end
      continue
    }

    // Top-level backtick substitution.
    if (ch === '`') {
      const end = scanBacktickVerbatim(source, index)
      out += source.slice(index, end)
      index = end
      continue
    }

    // Top-level backslash escape (including line continuation).
    if (ch === '\\' && index + 1 < source.length) {
      out += source.slice(index, index + 2)
      index += 2
      continue
    }

    // Comment at word boundary: skip through end of line without consuming `\n`.
    if (ch === '#' && (index === 0 || /[ \t\r\n;|&()]/.test(source[index - 1]))) {
      const nlIdx = source.indexOf('\n', index)
      const end = nlIdx >= 0 ? nlIdx : source.length
      out += source.slice(index, end)
      index = end
      continue
    }

    // Top-level direct heredoc `<<` or `<<-` (explicitly excluding `<<<` here-string).
    if (ch === '<' && source[index + 1] === '<' && source[index + 2] !== '<') {
      const fdMatch = TRAILING_FD_RE.exec(out)
      if (fdMatch) {
        if (fdMatch[2] !== '0') {
          return { ok: false, normalized: source, heredocSentinel }
        }
        out = out.slice(0, out.length - fdMatch[2].length)
      }

      const op: '<<' | '<<-' = source[index + 2] === '-' ? '<<-' : '<<'
      let cursor = index + op.length
      while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) {
        cursor += 1
      }
      const delimMatch = DIRECT_HEREDOC_DELIM_RE.exec(source.slice(cursor))
      if (!delimMatch) {
        return { ok: false, normalized: source, heredocSentinel }
      }
      const delimiter = delimMatch[1]
      const afterDelim = cursor + delimMatch[0].length
      if (afterDelim < source.length && !SHELL_WORD_BOUNDARY_RE.test(source[afterDelim])) {
        return { ok: false, normalized: source, heredocSentinel }
      }

      pendingHeredocs.push({ op, delimiter })
      out += ` 0<${heredocSentinel} `
      index = afterDelim
      continue
    }

    // Newline triggers consumption of queued heredoc bodies on the following lines.
    if (ch === '\n' || ch === '\r') {
      index += ch === '\r' && source[index + 1] === '\n' ? 2 : 1
      out += '\n'

      if (pendingHeredocs.length > 0) {
        for (const pending of pendingHeredocs) {
          let closed = false
          while (index < source.length) {
            const nlIdx = source.indexOf('\n', index)
            const lineEnd = nlIdx >= 0 ? nlIdx : source.length
            const rawLine =
              lineEnd > index && source[lineEnd - 1] === '\r'
                ? source.slice(index, lineEnd - 1)
                : source.slice(index, lineEnd)
            index = nlIdx >= 0 ? nlIdx + 1 : source.length

            if (isClosingHeredocLine(rawLine, pending.op, pending.delimiter)) {
              closed = true
              break
            }
          }
          if (!closed) {
            return { ok: false, normalized: source, heredocSentinel }
          }
        }
        pendingHeredocs.length = 0
      }
      continue
    }

    out += ch
    index += 1
  }

  if (pendingHeredocs.length > 0) {
    return { ok: false, normalized: source, heredocSentinel }
  }

  return { ok: true, normalized: out, heredocSentinel }
}

function isValidatedLiteralHeredocRedir(redir: ShellRedirection, sentinel: string): boolean {
  return (
    redir.op === '<' &&
    redir.fd === '0' &&
    redir.target !== undefined &&
    !redir.target.hasQuotes &&
    !redir.target.hasExpansion &&
    redir.target.substitutions.length === 0 &&
    redir.target.value === sentinel
  )
}

function isBenignGitInlineConfig(rawEntry: string): boolean {
  if (isDangerousGitConfigEntry(rawEntry) !== undefined) return false
  const eqIndex = rawEntry.indexOf('=')
  const key = (eqIndex >= 0 ? rawEntry.slice(0, eqIndex) : rawEntry).trim().toLowerCase()
  if (!key) return false
  if (key === 'include.path' || /^includeif\..+\.path$/.test(key)) return false
  return true
}

function parseGitGlobalArgs(args: readonly ShellWord[]): ParsedGitGlobalArgs {
  let hasPathOverride = false
  let hasUnsafeGlobalFlag = false
  let cursor = 0

  while (cursor < args.length) {
    const word = args[cursor]
    const v = word.value
    if (v === '--') {
      cursor += 1
      break
    }
    if (!v.startsWith('-')) break

    if (word.hasExpansion || word.substitutions.length > 0) {
      hasUnsafeGlobalFlag = true
      cursor += 1
      continue
    }

    if (v === '-C') {
      if (cursor + 1 >= args.length) {
        hasPathOverride = true
        cursor += 1
        continue
      }
      const dirWord = args[cursor + 1]
      if (
        dirWord.hasExpansion ||
        dirWord.substitutions.length > 0 ||
        (dirWord.value !== '.' && dirWord.value !== './')
      ) {
        hasPathOverride = true
      }
      cursor += 2
      continue
    }
    if (v.startsWith('-C') && v.length > 2) {
      const dir = v.slice(2)
      if (dir !== '.' && dir !== './') {
        hasPathOverride = true
      }
      cursor += 1
      continue
    }

    if (v === '-c') {
      if (cursor + 1 >= args.length) {
        hasUnsafeGlobalFlag = true
        cursor += 1
        continue
      }
      const entryWord = args[cursor + 1]
      if (
        entryWord.hasExpansion ||
        entryWord.substitutions.length > 0 ||
        !isBenignGitInlineConfig(entryWord.value)
      ) {
        hasUnsafeGlobalFlag = true
      }
      cursor += 2
      continue
    }
    if (v.startsWith('-c') && v.length > 2) {
      if (!isBenignGitInlineConfig(v.slice(2))) {
        hasUnsafeGlobalFlag = true
      }
      cursor += 1
      continue
    }

    if (v === '--git-dir' || v === '--work-tree' || v === '--namespace' || v === '--super-prefix') {
      hasPathOverride = true
      cursor += cursor + 1 < args.length ? 2 : 1
      continue
    }
    if (
      v.startsWith('--git-dir=') ||
      v.startsWith('--work-tree=') ||
      v.startsWith('--namespace=') ||
      v.startsWith('--super-prefix=') ||
      v === '--exec-path' ||
      v.startsWith('--exec-path=') ||
      v === '--bare'
    ) {
      hasPathOverride = true
      cursor += 1
      continue
    }

    if (v === '--config-env' || v === '--list-cmds') {
      hasUnsafeGlobalFlag = true
      cursor += cursor + 1 < args.length ? 2 : 1
      continue
    }
    if (v.startsWith('--config-env=') || v.startsWith('--list-cmds=')) {
      hasUnsafeGlobalFlag = true
      cursor += 1
      continue
    }

    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(v)) {
      cursor += 1
      continue
    }

    hasUnsafeGlobalFlag = true
    cursor += 1
  }

  return {
    subcommandWord: args[cursor],
    subArgs: cursor < args.length ? args.slice(cursor + 1) : [],
    hasPathOverride,
    hasUnsafeGlobalFlag
  }
}

function replaceSafeHeredocCatsInWord(word: ShellWord, placeholder: string): string | null {
  if (word.substitutions.length === 0) return null
  if (!word.substitutions.every(isSafeLiteralHeredocCatSubstitution)) return null

  const raw = word.raw
  let stripped = ''
  let index = 0
  let inSingleQuote = false
  let inDoubleQuote = false

  while (index < raw.length) {
    const ch = raw[index]
    if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false
      stripped += ch
      index += 1
      continue
    }
    if (inDoubleQuote) {
      if (ch === '\\' && index + 1 < raw.length) {
        stripped += raw.slice(index, index + 2)
        index += 2
        continue
      }
      if (ch === '"') {
        inDoubleQuote = false
        stripped += ch
        index += 1
        continue
      }
      if (ch === '$' && raw[index + 1] === '(') {
        const matched = matchSafeLiteralHeredocCatAt(raw, index)
        if (matched) {
          stripped += placeholder
          index = matched.nextIndex
          continue
        }
      }
      stripped += ch
      index += 1
      continue
    }
    if (ch === '\\' && index + 1 < raw.length) {
      stripped += raw.slice(index, index + 2)
      index += 2
      continue
    }
    if (ch === "'") {
      inSingleQuote = true
      stripped += ch
      index += 1
      continue
    }
    if (ch === '"') {
      inDoubleQuote = true
      stripped += ch
      index += 1
      continue
    }
    if (ch === '$' && raw[index + 1] === '(') {
      const matched = matchSafeLiteralHeredocCatAt(raw, index)
      if (matched) {
        stripped += placeholder
        index = matched.nextIndex
        continue
      }
    }
    stripped += ch
    index += 1
  }

  const { tokens, incomplete } = tokenizeShellCommand(stripped)
  if (incomplete || tokens.length !== 1 || tokens[0].kind !== 'word') return null
  const cleaned = tokens[0].word
  if (cleaned.hasExpansion || cleaned.substitutions.length > 0) return null
  return cleaned.value
}

function wordHasOnlySafeHeredocCatExpansions(word: ShellWord): boolean {
  return replaceSafeHeredocCatsInWord(word, 'x') !== null
}

function hasDisallowedGitSubArgs(sub: string, subArgs: readonly ShellWord[]): boolean {
  const allowHeredocCat = HEREDOC_CAT_MESSAGE_SUBCOMMANDS.has(sub)
  let endOfOptions = false

  for (const arg of subArgs) {
    if (arg.hasExpansion || arg.substitutions.length > 0) {
      if (!allowHeredocCat || !wordHasOnlySafeHeredocCatExpansions(arg)) {
        return true
      }
    }
    const v = arg.value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (
      !endOfOptions &&
      (v === '--ext-diff' || v === '--textconv' || v === '--output' || v.startsWith('--output='))
    ) {
      return true
    }
  }
  return false
}

function hasArbitraryExecGitSubcommand(sub: string, subArgs: readonly ShellWord[]): boolean {
  if (sub === 'rebase') {
    for (const arg of subArgs) {
      const v = arg.value
      if (v === '--') break
      if (
        v === '-x' ||
        v === '--exec' ||
        v.startsWith('--exec=') ||
        (!v.startsWith('--') && v.startsWith('-x')) ||
        (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('x'))
      ) {
        return true
      }
    }
    return false
  }
  if (sub === 'bisect') {
    const action = subArgs.find((arg) => !arg.value.startsWith('-'))?.value.toLowerCase()
    return action === 'run'
  }
  if (sub === 'submodule') {
    let cursor = 0
    while (
      cursor < subArgs.length &&
      (subArgs[cursor].value === '--quiet' || subArgs[cursor].value === '-q')
    ) {
      cursor += 1
    }
    return subArgs[cursor]?.value.toLowerCase() === 'foreach'
  }
  return false
}

function gitBranchTouchesConfig(subArgs: readonly ShellWord[]): boolean {
  for (const arg of subArgs) {
    const v = arg.value
    if (v === '--') break
    if (!v.startsWith('-')) continue
    if (
      v === '-d' ||
      v === '-D' ||
      v === '--delete' ||
      v === '-m' ||
      v === '-M' ||
      v === '--move' ||
      v === '-c' ||
      v === '-C' ||
      v === '--copy' ||
      v === '-u' ||
      v === '--set-upstream-to' ||
      v.startsWith('--set-upstream-to=') ||
      v === '--unset-upstream' ||
      v === '-t' ||
      v === '--track' ||
      v.startsWith('--track=') ||
      v === '--edit-description'
    ) {
      return true
    }
    if (!v.startsWith('--')) {
      if (v.startsWith('-u') && v.length > 2) return true
      if (/^-[A-Za-z]+$/.test(v) && /[dDmMcCut]/.test(v.slice(1))) return true
    }
  }
  return false
}

function gitCheckoutTouchesConfig(subArgs: readonly ShellWord[]): boolean {
  for (const arg of subArgs) {
    const v = arg.value
    if (v === '--') break
    if (!v.startsWith('-')) continue
    if (
      v === '-b' ||
      v === '-B' ||
      v === '--orphan' ||
      v === '-t' ||
      v === '--track' ||
      v.startsWith('--track=')
    ) {
      return true
    }
    if (!v.startsWith('--')) {
      if ((v.startsWith('-b') || v.startsWith('-B')) && v.length > 2) return true
      if (/^-[A-Za-z]+$/.test(v) && /[bBt]/.test(v.slice(1))) return true
    }
  }
  return false
}

function gitSwitchTouchesConfig(subArgs: readonly ShellWord[]): boolean {
  for (const arg of subArgs) {
    const v = arg.value
    if (v === '--') break
    if (!v.startsWith('-')) continue
    if (
      v === '-c' ||
      v === '-C' ||
      v === '--create' ||
      v.startsWith('--create=') ||
      v === '--force-create' ||
      v.startsWith('--force-create=') ||
      v === '--orphan' ||
      v === '-t' ||
      v === '--track' ||
      v.startsWith('--track=')
    ) {
      return true
    }
    if (!v.startsWith('--')) {
      if ((v.startsWith('-c') || v.startsWith('-C')) && v.length > 2) return true
      if (/^-[A-Za-z]+$/.test(v) && /[cCt]/.test(v.slice(1))) return true
    }
  }
  return false
}

function gitPushTouchesConfig(subArgs: readonly ShellWord[]): boolean {
  for (const arg of subArgs) {
    const v = arg.value
    if (v === '--') break
    if (!v.startsWith('-')) continue
    if (v === '-u' || v === '--set-upstream') return true
    if (/^-[A-Za-z]+$/.test(v) && v.slice(1).includes('u')) return true
  }
  return false
}

function isRemoteGitSubcommand(sub: string, subArgs: readonly ShellWord[]): boolean {
  if (GIT_REMOTE_ALWAYS_SUBCOMMANDS.has(sub)) return true
  if (sub === 'submodule') {
    return !isSafeReadOnlyGitSubcommand('submodule', subArgs)
  }
  return false
}

function classifyGitSubcommandScope(
  sub: string,
  subArgs: readonly ShellWord[]
): GitWriteScope | 'unknown' {
  if (isSafeReadOnlyGitSubcommand(sub, subArgs)) return 'none'
  if (sub === 'ls-remote' || sub === 'send-email') return 'none'

  if (GIT_ALWAYS_CONFIG_SUBCOMMANDS.has(sub)) return 'config'
  if (GIT_READ_OR_CONFIG_SUBCOMMANDS.has(sub)) return 'config'

  if (sub === 'branch') return gitBranchTouchesConfig(subArgs) ? 'config' : 'metadata'
  if (sub === 'checkout') return gitCheckoutTouchesConfig(subArgs) ? 'config' : 'metadata'
  if (sub === 'switch') return gitSwitchTouchesConfig(subArgs) ? 'config' : 'metadata'
  if (sub === 'push') return gitPushTouchesConfig(subArgs) ? 'config' : 'metadata'

  if (GIT_ALWAYS_METADATA_SUBCOMMANDS.has(sub)) return 'metadata'
  if (GIT_READ_OR_METADATA_SUBCOMMANDS.has(sub)) return 'metadata'

  return 'unknown'
}

function isPlainGitHead(cmd: ShellSimpleCommand): boolean {
  if (cmd.words.length === 0) return false
  const head = cmd.words[0]
  return (
    !head.hasExpansion &&
    !head.hasQuotes &&
    head.substitutions.length === 0 &&
    head.raw === 'git' &&
    head.value === 'git'
  )
}

function collectFallbackGitMetadata(cmd: ShellSimpleCommand, state: GitAnalysisState): void {
  const unwrapped = unwrapSimpleCommand(cmd)
  if (unwrapped.program !== 'git') return

  const globalInfo = parseGitGlobalArgs(unwrapped.args)
  if (globalInfo.hasPathOverride) state.hasPathOverride = true

  const sub = globalInfo.subcommandWord?.value.toLowerCase()
  if (!sub) return

  const scope = classifyGitSubcommandScope(sub, globalInfo.subArgs)
  if (scope !== 'unknown') {
    state.subcommands.push(sub)
  }
  if (isRemoteGitSubcommand(sub, globalInfo.subArgs)) {
    state.isRemote = true
  }
}

function analyzeGitProgram(
  program: ShellProgram,
  preprocessed: Pick<HeredocPreprocessResult, 'ok' | 'heredocSentinel'>,
  dangerous: BashCommandIntentResult | undefined
): GitCommandAnalysis {
  if (program.pipelines.length === 0) return EMPTY_GIT_ANALYSIS

  const isHighRiskDanger =
    dangerous?.matchedRule !== undefined && HIGH_RISK_DANGER_RULES.has(dangerous.matchedRule)

  let allPipelinesPure =
    preprocessed.ok &&
    !isHighRiskDanger &&
    !program.hasControlFlowOrUnparsed &&
    !program.hasBackground &&
    !program.hasTrailingOperator

  let sawGitCommand = false
  let maxScope: GitWriteScope = 'none'
  const state: GitAnalysisState = {
    isRemote: false,
    hasPathOverride: false,
    subcommands: []
  }

  for (const pipeline of program.pipelines) {
    if (pipeline.background || pipeline.commands.length === 0) {
      allPipelinesPure = false
      continue
    }

    // Case A: Harmless read-only pipeline (e.g. `git status`, `git diff --cached | head -n 50`).
    if (isReadOnlyPipeline(pipeline)) {
      for (const stage of pipeline.commands) {
        if (isPlainGitHead(stage)) {
          sawGitCommand = true
          const parsedGit = parseGitCommand(stage.words.slice(1))
          const sub = parsedGit.subcommand?.toLowerCase()
          if (sub) {
            state.subcommands.push(sub)
            if (isRemoteGitSubcommand(sub, parsedGit.subArgs)) {
              state.isRemote = true
            }
          }
        }
      }
      continue
    }

    // Case B: Stage 0 is a plain `git` command (with optional read-only downstream pipe filters).
    const firstCmd = pipeline.commands[0]
    if (isPlainGitHead(firstCmd)) {
      sawGitCommand = true
      const globalInfo = parseGitGlobalArgs(firstCmd.words.slice(1))
      if (globalInfo.hasPathOverride) {
        state.hasPathOverride = true
      }

      const subWord = globalInfo.subcommandWord
      const sub =
        subWord && !subWord.hasExpansion && !subWord.hasQuotes && subWord.substitutions.length === 0
          ? subWord.value.toLowerCase()
          : undefined

      const subScope = sub ? classifyGitSubcommandScope(sub, globalInfo.subArgs) : 'unknown'
      if (sub && subScope !== 'unknown') {
        state.subcommands.push(sub)
        if (isRemoteGitSubcommand(sub, globalInfo.subArgs)) {
          state.isRemote = true
        }
      }

      const envOk = firstCmd.assignments.every(isSafeEnvAssignment)
      const redirsOk = firstCmd.redirections.every(
        (redir) =>
          isHarmlessRedirection(redir) ||
          (preprocessed.heredocSentinel.length > 0 &&
            isValidatedLiteralHeredocRedir(redir, preprocessed.heredocSentinel))
      )
      const downstreamStages = pipeline.commands.slice(1)
      const downstreamOk =
        downstreamStages.length === 0 ||
        isReadOnlyPipeline({ commands: downstreamStages, negated: false, background: false })

      if (downstreamOk) {
        for (const stage of downstreamStages) {
          if (isPlainGitHead(stage)) {
            const parsedDownstream = parseGitCommand(stage.words.slice(1))
            const downSub = parsedDownstream.subcommand?.toLowerCase()
            if (downSub) {
              state.subcommands.push(downSub)
              if (isRemoteGitSubcommand(downSub, parsedDownstream.subArgs)) {
                state.isRemote = true
              }
            }
          }
        }
      }

      const subArgsOk =
        sub !== undefined &&
        !hasDisallowedGitSubArgs(sub, globalInfo.subArgs) &&
        !hasArbitraryExecGitSubcommand(sub, globalInfo.subArgs)

      if (
        !envOk ||
        !redirsOk ||
        !downstreamOk ||
        globalInfo.hasUnsafeGlobalFlag ||
        subScope === 'unknown' ||
        !subArgsOk
      ) {
        allPipelinesPure = false
      } else {
        maxScope = maxGitWriteScope(maxScope, subScope)
      }
      continue
    }

    // Case C: Non-Git mutating or obfuscated pipeline — fail closed for writeScope while still
    // recording remote/path metadata if any git command is present in the pipeline.
    allPipelinesPure = false
    for (const stage of pipeline.commands) {
      collectFallbackGitMetadata(stage, state)
    }
  }

  const isPureGitCommand = allPipelinesPure && sawGitCommand
  const writeScope: GitWriteScope = isPureGitCommand && !state.hasPathOverride ? maxScope : 'none'

  return {
    isPureGitCommand,
    writeScope,
    isRemote: state.isRemote,
    hasPathOverride: state.hasPathOverride,
    subcommands: state.subcommands
  }
}

/**
 * Deterministically analyzes a Bash command to determine whether it is a pure Git command,
 * the minimum `.git` write scope (`'none' | 'metadata' | 'config'`) required in a
 * `workspace-write` OS sandbox, whether it contacts a remote repository, and whether it
 * overrides the target repository path outside `cwd`.
 */
function analyzeGitCommandAccess(command: string): GitCommandAnalysis {
  return analyzeShellCommand(command).gitAccess
}

export {
  analyzeGitCommandAccess,
  analyzeGitProgram,
  EMPTY_GIT_ANALYSIS,
  isSafeLiteralHeredocCatSubstitution,
  preprocessSafeLiteralHeredocs,
  replaceSafeHeredocCatsInWord,
  type GitCommandAnalysis,
  type HeredocPreprocessResult
}
