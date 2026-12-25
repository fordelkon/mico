import type { BashCommandClassification, BashCommandIntent } from './contract'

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

const MAX_RECURSION_DEPTH = 6

const BASH_SEARCH_SEGMENTS = new Set(['grep', 'rg'])
const BASH_READ_SEGMENTS = new Set(['cat', 'head', 'tail', 'wc', 'jq', 'stat'])
const BASH_LIST_SEGMENTS = new Set(['ls', 'du', 'df'])
const BASH_NEUTRAL_SEGMENTS = new Set(['echo', 'printf'])
const BASH_GIT_READ_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'ls-files'])

const NETWORK_FETCH_PROGRAMS = new Set(['curl', 'wget', 'fetch', 'aria2c', 'http', 'xh', 'lynx'])
const INTERPRETER_PROGRAMS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'eval',
  'source',
  '.',
  'node',
  'deno',
  'bun',
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'php',
  'pwsh',
  'powershell',
  'osascript'
])
const SHELL_C_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'])

const DANGEROUS_ENV_EXACT_NAMES = new Set([
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXTERNAL_DIFF',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'ELECTRON_RUN_AS_NODE',
  'PERL5OPT',
  'RUBYOPT',
  'PAGER',
  'GIT_PAGER',
  'MANPAGER',
  'LESSOPEN',
  'LESSCLOSE',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'PYTHONPATH',
  'PYTHONSTARTUP'
])

const DANGEROUS_GIT_CONFIG_KEYS = new Set([
  'core.sshcommand',
  'core.fsmonitor',
  'core.pager',
  'core.editor',
  'core.askpass',
  'core.hookspath',
  'core.gitproxy',
  'diff.external',
  'gpg.program',
  'gpg.ssh.program',
  'uploadpack.packobjectshook'
])

const SENSITIVE_READ_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  'providers.db',
  'providers.db-wal',
  'providers.db-shm',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials'
])
const SENSITIVE_READ_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube'])
const SENSITIVE_SYSTEM_PATHS_RE =
  /^\/(?:private\/)?etc\/(?:passwd|shadow|master\.passwd|sudoers)(?:$|\/)|^\/proc(?:$|\/)/i

const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--list-cmds'
])

const SEARCH_VALUE_FLAGS = new Set([
  '-e',
  '--regexp',
  '-f',
  '--file',
  '-m',
  '--max-count',
  '-A',
  '--after-context',
  '-B',
  '--before-context',
  '-C',
  '--context',
  '-g',
  '--glob',
  '--iglob',
  '-t',
  '--type',
  '-T',
  '--type-not',
  '--type-add',
  '--type-clear',
  '--max-depth',
  '--max-filesize',
  '--max-columns',
  '--color',
  '--colors',
  '--sort',
  '--sortr',
  '--engine',
  '--encoding',
  '--label',
  '-d',
  '--directories',
  '--devices',
  '--binary-files',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--include'
])

const UNIVERSAL_CODE_LOAD_LONG_FLAGS = new Set([
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--config',
  '--plugin',
  '--preload',
  '--rulesdir',
  '--resolve-plugins-relative-to',
  '--setupFiles',
  '--globalSetup',
  '--eval',
  '--print',
  '--test-reporter'
])

const SHORT_CODE_LOAD_RUNNERS = new Set(['node', 'vitest', 'jest', 'eslint', 'oxlint', 'pytest'])

const INLINE_NETWORK_FETCH_RE =
  /\b(?:urllib(?:\.request)?\b|http\.client\b|requests\.(?:get|post|put|patch|request|Session)\b|httpx\.(?:get|post|put|request|Client)\b|aiohttp\b|fetch\s*\(|https?\.(?:get|request)\s*\(|Net::HTTP\b|open-uri\b|LWP::Simple\b|HTTP::Tiny\b|curl_exec\b)/i

const INLINE_DYNAMIC_EXEC_RE =
  /\b(?:exec|eval|compile)\s*\(|\b(?:subprocess|os\.system|os\.popen|child_process|vm\.runIn|Function\s*\(|system\s*\()/i

const INLINE_OUTBOUND_NET_RE =
  /\b(?:requests\.(?:post|put|patch|delete)\b|httpx\.(?:post|put|patch|delete)\b|method\s*[:=]\s*['"](?:POST|PUT|PATCH|DELETE)['"]|urllib\.request\.Request\([^)]*data=|socket\.connect\b|net\.connect\b|dgram\.createSocket\b|WebSocket\s*\()/i

const INLINE_ANY_NETWORK_RE =
  /\b(?:urllib(?:\.request)?\b|http\.client\b|http\.server\b|requests\.|httpx\.|aiohttp\b|socket\.|smtplib\b|ftplib\b|xmlrpc\b|fetch\s*\(|https?\.(?:get|request|Agent)\b|http2\.|net\.(?:connect|createConnection)\b|tls\.connect\b|dgram\.|dns\.(?:lookup|resolve)\b|WebSocket\s*\(|XMLHttpRequest\b|Net::HTTP\b|open-uri\b|LWP::|HTTP::Tiny\b|IO::Socket\b|curl_exec\b|fsockopen\b|file_get_contents\s*\(\s*['"]https?:|Invoke-WebRequest\b|Invoke-RestMethod\b|System\.Net\b)/i

const BASH_DEV_NET_RE = /\/dev\/(?:tcp|udp)\//i

const INPUT_REDIR_OPS = new Set(['<', '<<<', '<<', '<<-', '<>'])

const ZERO_LOCAL_READ_SEGMENTS = new Set(['echo', 'printf', 'true', 'false', ':'])
const UNQUOTED_GLOB_OR_TILDE_RE = /[*?[\]~]/

const CURL_OUTBOUND_LONG_FLAGS = new Set([
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-urlencode',
  '--data-ascii',
  '--json',
  '--form',
  '--form-string',
  '--upload-file',
  '--header',
  '--proxy-header',
  '--config',
  '--cookie',
  '--user',
  '--oauth2-bearer',
  '--user-agent',
  '--referer',
  '--url',
  '--url-query',
  '--get',
  '--aws-sigv4',
  '--mail-from',
  '--mail-rcpt',
  '--mail-auth'
])

const WGET_OUTBOUND_LONG_FLAGS = new Set([
  '--post-data',
  '--post-file',
  '--body-data',
  '--body-file',
  '--header',
  '--user-agent',
  '--referer',
  '--http-user',
  '--http-password',
  '--user',
  '--password',
  '--load-cookies',
  '--input-file'
])

const CLOUD_NETWORK_CLI_PROGRAMS = new Set(['aws', 'gcloud', 'gsutil', 'az'])

const BIDIRECTIONAL_NET_PROGRAMS = new Set([
  'ssh',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'dig',
  'nslookup',
  'host',
  'ftp',
  'tftp',
  'lftp',
  'whois',
  'sendmail',
  'mail',
  'mailx',
  'ping',
  'traceroute'
])

const GH_OUTBOUND_ACTIONS = new Set([
  'create',
  'comment',
  'edit',
  'merge',
  'close',
  'delete',
  'set',
  'upload',
  'run',
  'fork',
  'add',
  'review',
  'transfer',
  'reopen',
  'ready',
  'publish',
  'sync',
  'deploy'
])

const SCP_RSYNC_VALUE_FLAGS = new Set([
  '-P',
  '-i',
  '-F',
  '-S',
  '-J',
  '-o',
  '-c',
  '-l',
  '-e',
  '--rsh',
  '--config',
  '--exclude',
  '--include',
  '--exclude-from',
  '--include-from',
  '--files-from',
  '--filter',
  '--log-file',
  '--password-file',
  '--port',
  '--bwlimit'
])

const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  '-H',
  '--host',
  '--context',
  '--config',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey'
])

const PYTHON_NET_MODULES = new Set([
  'http.client',
  'http.server',
  'urllib',
  'urllib.request',
  'smtplib',
  'ftplib',
  'xmlrpc',
  'xmlrpc.client',
  'webbrowser'
])

const SCRIPT_INTERPRETER_PROGRAMS = new Set([
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'bun',
  'perl',
  'ruby',
  'php',
  'pwsh',
  'powershell'
])

const OPAQUE_SHELL_SCRIPT_PROGRAMS = new Set([
  ...SHELL_C_INTERPRETERS,
  'fish',
  'csh',
  'tcsh',
  'source',
  '.'
])

function isDangerousEnvName(name: string): boolean {
  if (DANGEROUS_ENV_EXACT_NAMES.has(name)) return true
  if (/^GIT_CONFIG_(?:KEY|VALUE)_[A-Za-z0-9_]+$/.test(name)) return true
  if (/^(?:NPM_CONFIG|npm_config)_[A-Za-z0-9_]+$/.test(name)) return true
  return false
}

function isDangerousGitConfigEntry(rawEntry: string): string | undefined {
  const eqIndex = rawEntry.indexOf('=')
  const key = (eqIndex >= 0 ? rawEntry.slice(0, eqIndex) : rawEntry).trim().toLowerCase()
  const value = eqIndex >= 0 ? rawEntry.slice(eqIndex + 1).trim() : ''
  if (!key) return undefined
  if (DANGEROUS_GIT_CONFIG_KEYS.has(key)) return key
  if (/^credential(?:\..+)?\.helper$/.test(key)) return key
  if (/^filter\.[^.]+\.(?:clean|smudge|process)$/.test(key)) return key
  if (/^merge\.[^.]+\.driver$/.test(key)) return key
  if (key.startsWith('alias.') && value.startsWith('!')) return key
  return undefined
}

function normalizeProgramName(raw: string): string {
  const slashIndex = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  const base = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

type AnsiCQuoteResult = { value: string; nextIndex: number; incomplete: boolean }
type BalancedGroupResult = { content: string; raw: string; nextIndex: number; incomplete: boolean }
type TokenizeShellResult = { tokens: ShellToken[]; incomplete: boolean }
type FetchDecodePresence = { hasFetch: boolean; hasDecode: boolean }

function decodeAnsiCQuoted(source: string, startIndex: number): AnsiCQuoteResult {
  let value = ''
  let index = startIndex
  while (index < source.length) {
    const ch = source[index]
    if (ch === "'") {
      return { value, nextIndex: index + 1, incomplete: false }
    }
    if (ch === '\\' && index + 1 < source.length) {
      const esc = source[index + 1]
      if (esc === 'n') {
        value += '\n'
        index += 2
      } else if (esc === 'r') {
        value += '\r'
        index += 2
      } else if (esc === 't') {
        value += '\t'
        index += 2
      } else if (esc === 'x' && index + 3 < source.length) {
        const hex = source.slice(index + 2, index + 4)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        } else {
          value += esc
          index += 2
        }
      } else {
        value += esc
        index += 2
      }
      continue
    }
    value += ch
    index += 1
  }
  return { value, nextIndex: index, incomplete: true }
}

/** Reads a balanced `(...)` group starting at the opening `(` at `openIndex`. */
function readBalancedParens(source: string, openIndex: number): BalancedGroupResult {
  let depth = 1
  let index = openIndex + 1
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
  const incomplete = depth !== 0
  const contentEnd = incomplete ? index : index - 1
  return {
    content: source.slice(openIndex + 1, contentEnd),
    raw: source.slice(openIndex, index),
    nextIndex: index,
    incomplete
  }
}

/** Reads a backtick command substitution starting at the opening `` ` `` at `openIndex`. */
function readBacktickSubstitution(source: string, openIndex: number): BalancedGroupResult {
  let index = openIndex + 1
  let content = ''
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\' && index + 1 < source.length) {
      const next = source[index + 1]
      if (next === '`' || next === '$' || next === '\\') {
        content += next
        index += 2
        continue
      }
    }
    if (ch === '`') {
      return {
        content,
        raw: source.slice(openIndex, index + 1),
        nextIndex: index + 1,
        incomplete: false
      }
    }
    content += ch
    index += 1
  }
  return {
    content,
    raw: source.slice(openIndex, index),
    nextIndex: index,
    incomplete: true
  }
}

function isWordTerminator(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '|' ||
    ch === '&' ||
    ch === ';' ||
    ch === '(' ||
    ch === ')' ||
    ch === '<' ||
    ch === '>'
  )
}

function tokenizeShellCommand(source: string): TokenizeShellResult {
  const tokens: ShellToken[] = []
  let index = 0
  let incomplete = false

  while (index < source.length) {
    const ch = source[index]

    if (ch === ' ' || ch === '\t') {
      index += 1
      continue
    }

    if (ch === '\r' || ch === '\n') {
      tokens.push({ kind: 'operator', value: '\n' })
      index += ch === '\r' && source[index + 1] === '\n' ? 2 : 1
      continue
    }

    if (ch === '#') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }

    // Two-character control operators.
    const two = source.slice(index, index + 2)
    if (two === '&&' || two === '||') {
      tokens.push({ kind: 'operator', value: two })
      index += 2
      continue
    }
    if (two === '|&') {
      tokens.push({ kind: 'operator', value: '|' })
      index += 2
      continue
    }
    if (
      two === '&>' ||
      two === '>&' ||
      two === '<&' ||
      two === '>>' ||
      two === '<>' ||
      two === '>|'
    ) {
      let op = two
      index += 2
      if (op === '&>' && source[index] === '>') {
        op = '&>>'
        index += 1
      }
      if (op === '>&' || op === '<&') {
        const startFd = index
        while (index < source.length && /[0-9-]/.test(source[index])) index += 1
        const inlineTarget = index > startFd ? source.slice(startFd, index) : undefined
        tokens.push(inlineTarget ? { kind: 'redir', op, inlineTarget } : { kind: 'redir', op })
      } else {
        tokens.push({ kind: 'redir', op })
      }
      continue
    }
    if (two === '<<') {
      let op = '<<'
      index += 2
      if (source[index] === '<') {
        op = '<<<'
        index += 1
      } else if (source[index] === '-') {
        op = '<<-'
        index += 1
      }
      tokens.push({ kind: 'redir', op })
      continue
    }

    if (ch === '|' || ch === ';' || ch === '&' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'operator', value: ch })
      index += 1
      continue
    }

    // Process substitution `<(...)` / `>(...)` is parsed as a word with embedded substitution.
    if ((ch === '<' || ch === '>') && source[index + 1] !== '(') {
      tokens.push({ kind: 'redir', op: ch })
      index += 1
      continue
    }

    // Leading numeric fd redirection such as `2>&1` or `2>/dev/null`.
    if (ch >= '0' && ch <= '9') {
      let digitEnd = index
      while (digitEnd < source.length && source[digitEnd] >= '0' && source[digitEnd] <= '9') {
        digitEnd += 1
      }
      const afterDigits = source[digitEnd]
      if ((afterDigits === '>' || afterDigits === '<') && source[digitEnd + 1] !== '(') {
        let opEnd = digitEnd + 1
        const opTwo = source.slice(digitEnd, digitEnd + 2)
        if (
          opTwo === '>>' ||
          opTwo === '>&' ||
          opTwo === '<&' ||
          opTwo === '<>' ||
          opTwo === '>|' ||
          opTwo === '<<'
        ) {
          opEnd = digitEnd + 2
          if (opTwo === '<<' && (source[opEnd] === '<' || source[opEnd] === '-')) {
            opEnd += 1
          }
        }
        const op = source.slice(digitEnd, opEnd)
        index = opEnd
        if (op === '>&' || op === '<&') {
          const startFd = index
          while (index < source.length && /[0-9-]/.test(source[index])) index += 1
          const inlineTarget = index > startFd ? source.slice(startFd, index) : undefined
          tokens.push(inlineTarget ? { kind: 'redir', op, inlineTarget } : { kind: 'redir', op })
        } else {
          tokens.push({ kind: 'redir', op })
        }
        continue
      }
    }

    // Read a complete shell word (concatenating adjacent quoted, escaped, and bare parts).
    const wordStart = index
    let value = ''
    let hasQuotes = false
    let hasExpansion = false
    const substitutions: string[] = []

    while (index < source.length) {
      const current = source[index]
      if ((current === '<' || current === '>') && source[index + 1] === '(') {
        const balanced = readBalancedParens(source, index + 1)
        if (balanced.incomplete) incomplete = true
        hasExpansion = true
        substitutions.push(balanced.content)
        value += `${current}${balanced.raw}`
        index = balanced.nextIndex
        continue
      }
      if (isWordTerminator(current)) break

      if (current === '\\') {
        hasQuotes = true
        if (index + 1 >= source.length) {
          value += '\\'
          index += 1
          break
        }
        if (source[index + 1] === '\n') {
          index += 2
          continue
        }
        value += source[index + 1]
        index += 2
        continue
      }

      if (current === "'") {
        hasQuotes = true
        index += 1
        while (index < source.length && source[index] !== "'") {
          value += source[index]
          index += 1
        }
        if (index >= source.length) {
          incomplete = true
        } else {
          index += 1
        }
        continue
      }

      if (current === '$' && source[index + 1] === "'") {
        hasQuotes = true
        const decoded = decodeAnsiCQuoted(source, index + 2)
        if (decoded.incomplete) incomplete = true
        value += decoded.value
        index = decoded.nextIndex
        continue
      }

      if (current === '"') {
        hasQuotes = true
        index += 1
        while (index < source.length && source[index] !== '"') {
          const inner = source[index]
          if (inner === '\\' && index + 1 < source.length) {
            const next = source[index + 1]
            if (next === '\n') {
              index += 2
              continue
            }
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next
              index += 2
              continue
            }
            value += inner + next
            index += 2
            continue
          }
          if (inner === '$' && source[index + 1] === '(') {
            hasExpansion = true
            if (source[index + 2] === '(') {
              const arith = readBalancedParens(source, index + 1)
              if (arith.incomplete) incomplete = true
              value += `$${arith.raw}`
              index = arith.nextIndex
            } else {
              const subst = readBalancedParens(source, index + 1)
              if (subst.incomplete) incomplete = true
              substitutions.push(subst.content)
              value += `$${subst.raw}`
              index = subst.nextIndex
            }
            continue
          }
          if (inner === '`') {
            hasExpansion = true
            const bt = readBacktickSubstitution(source, index)
            if (bt.incomplete) incomplete = true
            substitutions.push(bt.content)
            value += bt.raw
            index = bt.nextIndex
            continue
          }
          if (
            inner === '$' &&
            index + 1 < source.length &&
            /[A-Za-z_0-9{@*#?$!-]/.test(source[index + 1])
          ) {
            hasExpansion = true
          }
          value += inner
          index += 1
        }
        if (index >= source.length) {
          incomplete = true
        } else {
          index += 1
        }
        continue
      }

      if (current === '$' && source[index + 1] === '(') {
        hasExpansion = true
        if (source[index + 2] === '(') {
          const arith = readBalancedParens(source, index + 1)
          if (arith.incomplete) incomplete = true
          value += `$${arith.raw}`
          index = arith.nextIndex
        } else {
          const subst = readBalancedParens(source, index + 1)
          if (subst.incomplete) incomplete = true
          substitutions.push(subst.content)
          value += `$${subst.raw}`
          index = subst.nextIndex
        }
        continue
      }

      if (current === '`') {
        hasExpansion = true
        const bt = readBacktickSubstitution(source, index)
        if (bt.incomplete) incomplete = true
        substitutions.push(bt.content)
        value += bt.raw
        index = bt.nextIndex
        continue
      }

      if (
        current === '$' &&
        index + 1 < source.length &&
        /[A-Za-z_0-9{@*#?$!-]/.test(source[index + 1])
      ) {
        hasExpansion = true
      }

      value += current
      index += 1
    }

    tokens.push({
      kind: 'word',
      word: {
        raw: source.slice(wordStart, index),
        value,
        hasQuotes,
        hasExpansion,
        substitutions
      }
    })
  }

  return { tokens, incomplete }
}

function createEmptyCommand(): ShellSimpleCommand {
  return {
    assignments: [],
    words: [],
    redirections: [],
    substitutions: []
  }
}

function isCommandNonEmpty(cmd: ShellSimpleCommand): boolean {
  return (
    cmd.words.length > 0 ||
    cmd.assignments.length > 0 ||
    cmd.redirections.length > 0 ||
    cmd.substitutions.length > 0
  )
}

function parseShellProgram(source: string): ShellProgram {
  const { tokens, incomplete } = tokenizeShellCommand(source)
  const pipelines: ShellPipeline[] = []
  let hasControlFlowOrUnparsed = incomplete
  let hasBackground = false
  let hasTrailingOperator = false

  let currentCommands: ShellSimpleCommand[] = []
  let currentCmd = createEmptyCommand()
  let currentNegated = false
  let expectCommandAfterPipe = false
  let expectCommandAfterListOp = false

  const flushCommand = (): void => {
    if (isCommandNonEmpty(currentCmd)) {
      currentCommands.push(currentCmd)
      currentCmd = createEmptyCommand()
    }
  }

  const flushPipeline = (background: boolean): void => {
    flushCommand()
    if (currentCommands.length > 0) {
      pipelines.push({
        commands: currentCommands,
        negated: currentNegated,
        background
      })
      currentCommands = []
      currentNegated = false
    }
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'operator') {
      if (token.value === '|') {
        flushCommand()
        if (currentCommands.length === 0) hasControlFlowOrUnparsed = true
        expectCommandAfterPipe = true
        expectCommandAfterListOp = false
        continue
      }
      if (
        token.value === '&&' ||
        token.value === '||' ||
        token.value === ';' ||
        token.value === '\n'
      ) {
        if (expectCommandAfterPipe) hasTrailingOperator = true
        expectCommandAfterPipe = false
        expectCommandAfterListOp = token.value === '&&' || token.value === '||'
        flushPipeline(false)
        continue
      }
      if (token.value === '&') {
        hasBackground = true
        expectCommandAfterPipe = false
        expectCommandAfterListOp = false
        flushPipeline(true)
        continue
      }
      if (token.value === '(' || token.value === ')') {
        hasControlFlowOrUnparsed = true
        expectCommandAfterPipe = false
        expectCommandAfterListOp = false
        flushPipeline(false)
        continue
      }
      continue
    }

    if (token.kind === 'redir') {
      if (token.op === '<<' || token.op === '<<-') {
        hasControlFlowOrUnparsed = true
      }
      if (token.inlineTarget !== undefined) {
        currentCmd.redirections.push({
          op: token.op,
          target: {
            raw: token.inlineTarget,
            value: token.inlineTarget,
            hasQuotes: false,
            hasExpansion: false,
            substitutions: []
          }
        })
      } else {
        const nextToken = tokens[index + 1]
        if (nextToken && nextToken.kind === 'word') {
          index += 1
          currentCmd.redirections.push({ op: token.op, target: nextToken.word })
          if (nextToken.word.substitutions.length > 0) {
            currentCmd.substitutions.push(...nextToken.word.substitutions)
          }
        } else {
          currentCmd.redirections.push({ op: token.op })
          hasControlFlowOrUnparsed = true
        }
      }
      continue
    }

    // Word token
    expectCommandAfterPipe = false
    expectCommandAfterListOp = false
    const word = token.word
    if (word.substitutions.length > 0) {
      currentCmd.substitutions.push(...word.substitutions)
    }

    if (
      currentCmd.words.length === 0 &&
      currentCmd.assignments.length === 0 &&
      currentCommands.length === 0 &&
      word.raw === '!'
    ) {
      currentNegated = true
      continue
    }

    if (currentCmd.words.length === 0) {
      const assignMatch = ENV_ASSIGNMENT_RE.exec(word.value)
      if (assignMatch) {
        currentCmd.assignments.push({
          name: assignMatch[1],
          value: assignMatch[2],
          raw: word.raw,
          hasExpansion: word.hasExpansion
        })
        continue
      }
    }

    currentCmd.words.push(word)
  }

  if (expectCommandAfterPipe || expectCommandAfterListOp) {
    hasTrailingOperator = true
  }
  flushPipeline(false)

  return {
    pipelines,
    hasControlFlowOrUnparsed,
    hasBackground,
    hasTrailingOperator
  }
}

function unwrapSimpleCommand(cmd: ShellSimpleCommand): UnwrappedCommand {
  const assignments: ShellAssignment[] = [...cmd.assignments]
  const nestedCommands: string[] = []
  let cursor = 0
  let viaXargs = false
  const words = cmd.words

  while (cursor < words.length) {
    const rawProgram = words[cursor].value
    const program = normalizeProgramName(rawProgram)

    if (program === 'export' || program === 'declare' || program === 'typeset') {
      for (let i = cursor + 1; i < words.length; i += 1) {
        const arg = words[i]
        if (arg.value === '--' || arg.value.startsWith('-')) continue
        const match = ENV_ASSIGNMENT_RE.exec(arg.value)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: arg.raw,
            hasExpansion: arg.hasExpansion
          })
        }
      }
      break
    }

    if (program === 'env') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-S' || arg === '--split-string') {
          if (i + 1 < words.length) {
            nestedCommands.push(words[i + 1].value)
            i += 2
            continue
          }
          i += 1
          continue
        }
        if (arg.startsWith('--split-string=')) {
          nestedCommands.push(arg.slice('--split-string='.length))
          i += 1
          continue
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          nestedCommands.push(arg.slice(2))
          i += 1
          continue
        }
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        const match = ENV_ASSIGNMENT_RE.exec(arg)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: words[i].raw,
            hasExpansion: words[i].hasExpansion
          })
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'sudo') {
      let i = cursor + 1
      const sudoValueFlags = new Set(['-u', '-g', '-C', '-p', '-h', '-r', '-t', '-T', '-U'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (sudoValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        const match = ENV_ASSIGNMENT_RE.exec(arg)
        if (match) {
          assignments.push({
            name: match[1],
            value: match[2],
            raw: words[i].raw,
            hasExpansion: words[i].hasExpansion
          })
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'command') {
      let i = cursor + 1
      let isQueryOnly = false
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-v' || arg === '-V') {
          isQueryOnly = true
          break
        }
        if (arg === '-p') {
          i += 1
          continue
        }
        break
      }
      if (isQueryOnly) break
      cursor = i
      continue
    }

    if (program === 'nohup' || program === 'time' || program === 'builtin' || program === 'exec') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (program === 'exec' && arg === '-a') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'nice') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-n' || arg === '--adjustment') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'timeout') {
      let i = cursor + 1
      const timeoutValueFlags = new Set(['-s', '--signal', '-k', '--kill-after'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (timeoutValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        // Skip the duration positional argument.
        i += 1
        break
      }
      cursor = i
      continue
    }

    if (program === 'stdbuf') {
      let i = cursor + 1
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (arg === '-i' || arg === '-o' || arg === '-e') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    if (program === 'xargs') {
      viaXargs = true
      let i = cursor + 1
      const xargsValueFlags = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '-J'])
      while (i < words.length) {
        const arg = words[i].value
        if (arg === '--') {
          i += 1
          break
        }
        if (xargsValueFlags.has(arg)) {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i += 1
          continue
        }
        break
      }
      cursor = i
      continue
    }

    break
  }

  const rawProgram = words[cursor]?.value ?? ''
  const program = rawProgram ? normalizeProgramName(rawProgram) : ''
  const args = cursor < words.length ? words.slice(cursor + 1) : []

  // Recursively inspect `sh -c "<script>"` / `bash -lc "<script>"` bodies.
  if (SHELL_C_INTERPRETERS.has(program)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i].value
      if (arg === '--') break
      if (arg === '-c' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('c'))) {
        if (i + 1 < args.length) {
          nestedCommands.push(args[i + 1].value)
        }
        break
      }
    }
  }

  return { program, rawProgram, args, assignments, viaXargs, nestedCommands }
}

function isDecoderCommand(program: string, args: readonly ShellWord[]): boolean {
  if (program === 'uudecode') return true
  if (program === 'base64') {
    return args.some((arg) => {
      const v = arg.value
      return (
        v === '-d' || v === '-D' || v === '--decode' || (/^-[A-Za-z]+$/.test(v) && /[dD]/.test(v))
      )
    })
  }
  if (program === 'openssl') {
    const hasEncOrBase64 = args.some((arg) => arg.value === 'enc' || arg.value === 'base64')
    const hasDecode = args.some((arg) => arg.value === '-d' || arg.value === '-decode')
    return hasEncOrBase64 && hasDecode
  }
  if (program === 'xxd') {
    return args.some((arg) => {
      const v = arg.value
      return v === '-r' || v === '--revert' || (/^-[A-Za-z]+$/.test(v) && v.includes('r'))
    })
  }
  if (program === 'python' || program === 'python3' || program === 'python2') {
    const code = extractInlineScriptArg(args, '-c')
    return code !== undefined && /\b(?:b64decode|urlsafe_b64decode|fromhex)\b/.test(code)
  }
  return false
}

function extractInlineScriptArg(
  args: readonly ShellWord[],
  flag: '-c' | '-e' | '-E' | '-r'
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') break
    if (v === flag && i + 1 < args.length) return args[i + 1].value
    if (v.startsWith(flag) && v.length > 2) return v.slice(2)
  }
  return undefined
}

function hasInlineNetworkAndExec(program: string, args: readonly ShellWord[]): boolean {
  let code: string | undefined
  if (program === 'python' || program === 'python3' || program === 'python2') {
    code = extractInlineScriptArg(args, '-c')
  } else if (program === 'node' || program === 'perl' || program === 'ruby' || program === 'php') {
    code = extractInlineScriptArg(args, '-e')
  }
  if (!code) return false
  return INLINE_NETWORK_FETCH_RE.test(code) && INLINE_DYNAMIC_EXEC_RE.test(code)
}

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

type ParsedGitCommand = {
  configEntries: string[]
  subcommand?: string
  subArgs: ShellWord[]
  hasGlobalDirOrConfigOverride: boolean
}

function parseGitCommand(args: readonly ShellWord[]): ParsedGitCommand {
  const configEntries: string[] = []
  let hasGlobalDirOrConfigOverride = false
  let cursor = 0

  while (cursor < args.length) {
    const v = args[cursor].value
    if (v === '--') {
      cursor += 1
      break
    }
    if (v === '-c') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 < args.length) {
        configEntries.push(args[cursor + 1].value)
        cursor += 2
        continue
      }
      cursor += 1
      continue
    }
    if (v.startsWith('-c') && v.length > 2) {
      hasGlobalDirOrConfigOverride = true
      configEntries.push(v.slice(2))
      cursor += 1
      continue
    }
    if (v === '--config-env') {
      hasGlobalDirOrConfigOverride = true
      if (cursor + 1 < args.length) {
        configEntries.push(args[cursor + 1].value)
        cursor += 2
        continue
      }
      cursor += 1
      continue
    }
    if (v.startsWith('--config-env=')) {
      hasGlobalDirOrConfigOverride = true
      configEntries.push(v.slice('--config-env='.length))
      cursor += 1
      continue
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(v)) {
      hasGlobalDirOrConfigOverride = true
      cursor += 2
      continue
    }
    if (
      v.startsWith('--git-dir=') ||
      v.startsWith('--work-tree=') ||
      v.startsWith('--namespace=') ||
      v.startsWith('--super-prefix=') ||
      v.startsWith('--exec-path=')
    ) {
      hasGlobalDirOrConfigOverride = true
      cursor += 1
      continue
    }
    if (v.startsWith('-')) {
      cursor += 1
      continue
    }
    break
  }

  const subcommand = args[cursor]?.value
  const subArgs = cursor < args.length ? args.slice(cursor + 1) : []
  return { configEntries, subcommand, subArgs, hasGlobalDirOrConfigOverride }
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

  return undefined
}

function programContainsFetchOrDecode(source: string, depth: number): FetchDecodePresence {
  if (depth > MAX_RECURSION_DEPTH) return { hasFetch: false, hasDecode: false }
  const sub = parseShellProgram(source)
  let hasFetch = false
  let hasDecode = false
  for (const pipeline of sub.pipelines) {
    for (const cmd of pipeline.commands) {
      const unwrapped = unwrapSimpleCommand(cmd)
      if (NETWORK_FETCH_PROGRAMS.has(unwrapped.program)) hasFetch = true
      if (isDecoderCommand(unwrapped.program, unwrapped.args)) hasDecode = true
      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        const child = programContainsFetchOrDecode(nested, depth + 1)
        if (child.hasFetch) hasFetch = true
        if (child.hasDecode) hasDecode = true
      }
    }
  }
  return { hasFetch, hasDecode }
}

function detectDangerousProgram(
  program: ShellProgram,
  depth = 0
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
          const inner = programContainsFetchOrDecode(subst, depth + 1)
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
        if (isDangerousEnvName(assignment.name)) {
          envHijackHit ??= buildDangerResult(
            'env_binary_hijack',
            `Overrides execution-hijacking environment variable ${assignment.name} before running a command.`,
            'Run the command without overriding execution-hijacking environment variables.'
          )
        }
      }

      // 2b & 4. Git config hijack (`git -c core.sshCommand=...`) and destructive git history.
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
        const nestedDanger = detectDangerousProgram(parseShellProgram(nested), depth + 1)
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

function hasCodeLoadingFlag(
  args: readonly ShellWord[],
  runner: string,
  allowShortDashCAndR: boolean
): boolean {
  let afterDoubleDash = false
  for (const arg of args) {
    const v = arg.value
    if (v === '--') {
      afterDoubleDash = true
      continue
    }
    const eqIndex = v.indexOf('=')
    const flagName = eqIndex >= 0 ? v.slice(0, eqIndex) : v
    if (UNIVERSAL_CODE_LOAD_LONG_FLAGS.has(flagName)) {
      return true
    }
    const checkShortFlags = !allowShortDashCAndR || afterDoubleDash
    if (checkShortFlags) {
      if (v === '-r' || v === '-c' || v === '-e' || v === '-p') {
        return true
      }
      if (runner === 'pytest' && v === '-o') {
        return true
      }
      if (
        SHORT_CODE_LOAD_RUNNERS.has(runner) &&
        /^-[A-Za-z]+$/.test(v) &&
        /[rc]/.test(v.slice(1))
      ) {
        return true
      }
    }
  }
  return false
}

function isWorkspaceVerifyProgram(program: ShellProgram): boolean {
  if (
    program.pipelines.length !== 1 ||
    program.hasControlFlowOrUnparsed ||
    program.hasBackground ||
    program.hasTrailingOperator
  ) {
    return false
  }
  const pipeline = program.pipelines[0]
  if (pipeline.negated || pipeline.background || pipeline.commands.length !== 1) return false

  const cmd = pipeline.commands[0]
  if (
    cmd.assignments.length > 0 ||
    cmd.redirections.length > 0 ||
    cmd.substitutions.length > 0 ||
    cmd.words.length === 0
  ) {
    return false
  }
  if (cmd.words.some((word) => word.hasExpansion)) return false

  const rawHead = cmd.words[0].value
  if (rawHead.includes('/')) return false
  const head = rawHead.toLowerCase()
  const args = cmd.words.slice(1)

  const verifyScripts = new Set(['test', 'lint', 'typecheck', 'check', 'build'])
  const verifyExecBins = new Set(['vitest', 'jest', 'tsc', 'oxlint', 'eslint', 'biome'])

  if (head === 'pnpm') {
    let i = 0
    while (i < args.length) {
      const v = args[i].value
      if (v === '--filter' || v === '-F' || v === '--dir' || v === '-C') {
        if (i + 1 >= args.length) return false
        i += 2
        continue
      }
      if (v === '--workspace-root' || v === '-w') {
        i += 1
        continue
      }
      break
    }
    const sub = args[i]?.value.toLowerCase()
    if (!sub) return false
    if (sub === 'exec') {
      const bin = args[i + 1]?.value.toLowerCase()
      if (!bin || !verifyExecBins.has(bin)) return false
      return !hasCodeLoadingFlag(args.slice(i + 2), bin, bin === 'tsc')
    }
    const scriptIndex = sub === 'run' ? i + 1 : i
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !verifyScripts.has(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), 'pnpm', true)
  }

  if (head === 'npm' || head === 'yarn' || head === 'bun') {
    const first = args[0]?.value.toLowerCase()
    if (!first) return false
    const scriptIndex = first === 'run' ? 1 : 0
    const script = args[scriptIndex]?.value.toLowerCase()
    if (!script || !verifyScripts.has(script)) return false
    return !hasCodeLoadingFlag(args.slice(scriptIndex + 1), head, true)
  }

  if (head === 'npx' || head === 'bunx') {
    const bin = args[0]?.value.toLowerCase()
    if (!bin || !verifyExecBins.has(bin)) return false
    return !hasCodeLoadingFlag(args.slice(1), bin, bin === 'tsc')
  }

  if (head === 'node') {
    if (!args.some((arg) => arg.value === '--test')) return false
    return !hasCodeLoadingFlag(args, 'node', false)
  }

  if (
    head === 'vitest' ||
    head === 'jest' ||
    head === 'pytest' ||
    head === 'oxlint' ||
    head === 'eslint'
  ) {
    return !hasCodeLoadingFlag(args, head, false)
  }

  if (head === 'tsc') {
    return !hasCodeLoadingFlag(args, 'tsc', true)
  }

  if (head === 'cargo') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'check' && sub !== 'clippy') return false
    return !hasCodeLoadingFlag(args.slice(1), 'cargo', true)
  }

  if (head === 'go') {
    const sub = args[0]?.value.toLowerCase()
    if (sub !== 'test' && sub !== 'vet') return false
    return !hasCodeLoadingFlag(args.slice(1), 'go', true)
  }

  return false
}

/**
 * Zero-token deterministic POSIX shell intent classifier inspired by `nah` and `claude-bulkhead`.
 * Parses quotes, escapes, pipelines, redirections, command substitutions, and wrapper commands
 * to classify commands into `dangerous`, `read_only`, `workspace_verify`, or `standard`.
 */
function classifyBashCommandIntent(command: string): BashCommandIntentResult {
  const trimmed = command.trim()
  if (!trimmed) return { intent: 'read_only' }

  const program = parseShellProgram(trimmed)

  const dangerous = detectDangerousProgram(program)
  if (dangerous) return dangerous

  if (isReadOnlyProgram(program)) {
    return { intent: 'read_only' }
  }

  if (isWorkspaceVerifyProgram(program)) {
    return { intent: 'workspace_verify' }
  }

  return { intent: 'standard' }
}

/** Only parallelize simple, recognized commands without env-var hijacks or shell expansions. */
function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const program = parseShellProgram(trimmed)
  if (detectDangerousProgram(program)) return false
  return isReadOnlyProgram(program)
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

function isRemoteScpOperand(operand: string): boolean {
  // Exclude Windows drive letters like `C:\foo` and flags.
  if (operand.startsWith('-') || /^[A-Za-z]:[\\/]/.test(operand)) return false
  return /^[^/\\]+:/.test(operand)
}

function hasInputRedirection(redirections: readonly ShellRedirection[]): boolean {
  return redirections.some((redir) => INPUT_REDIR_OPS.has(redir.op))
}

function commandUsesDevNetPseudoDevice(cmd: ShellSimpleCommand): boolean {
  for (const redir of cmd.redirections) {
    if (redir.target && BASH_DEV_NET_RE.test(redir.target.value)) return true
  }
  for (const word of cmd.words) {
    if (BASH_DEV_NET_RE.test(word.value)) return true
  }
  for (const assignment of cmd.assignments) {
    if (BASH_DEV_NET_RE.test(assignment.value)) return true
  }
  return false
}

function isOutboundHttpMethod(value: string): boolean {
  const upper = value.toUpperCase()
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE'
}

function extractInlineCodeForInterpreter(
  prog: string,
  args: readonly ShellWord[]
): string | undefined {
  if (prog.startsWith('python')) return extractInlineScriptArg(args, '-c')
  if (prog === 'php') return extractInlineScriptArg(args, '-r')
  if (prog === 'perl' || prog === 'ruby') {
    return extractInlineScriptArg(args, '-e') ?? extractInlineScriptArg(args, '-E')
  }
  if (prog === 'pwsh' || prog === 'powershell') {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i].value
      if (v === '--') break
      if ((v === '-c' || /^-(?:command|c)$/i.test(v)) && i + 1 < args.length) {
        return args[i + 1].value
      }
    }
    return undefined
  }
  if (prog === 'deno') {
    if (args[0]?.value === 'eval' && args[1]) return args[1].value
    return undefined
  }
  // node / bun: -e, -p, --eval, --print (both space-separated and `=` forms)
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') break
    if ((v === '-e' || v === '-p' || v === '--eval' || v === '--print') && i + 1 < args.length) {
      return args[i + 1].value
    }
    if (v.startsWith('--eval=')) return v.slice('--eval='.length)
    if (v.startsWith('--print=')) return v.slice('--print='.length)
    if ((v.startsWith('-e') || v.startsWith('-p')) && v.length > 2 && !v.startsWith('--')) {
      return v.slice(2)
    }
  }
  return undefined
}

function extractPythonModuleName(args: readonly ShellWord[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') break
    if (v === '-m' && i + 1 < args.length) return args[i + 1].value
    if (v.startsWith('-m') && v.length > 2 && !v.startsWith('--')) return v.slice(2)
  }
  return undefined
}

function hasPositionalScriptOperand(prog: string, args: readonly ShellWord[]): boolean {
  const valueFlags = new Set([
    '-r',
    '--require',
    '--import',
    '--loader',
    '--conditions',
    '-C',
    '-I',
    '-W',
    '-X',
    '-m',
    '-c',
    '-e',
    '-p',
    '-f',
    '-d'
  ])
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (v === '--') return i + 1 < args.length
    if (v === '-') return true
    if (prog === 'deno' || prog === 'bun') {
      if (v === 'run' || v === 'eval') return i + 1 < args.length
    }
    if (v.startsWith('-')) {
      if (valueFlags.has(v)) i += 1
      continue
    }
    return true
  }
  return false
}

function extractScpRsyncOperands(args: readonly ShellWord[]): string[] {
  const operands: string[] = []
  let endOfOptions = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i].value
    if (!endOfOptions && v === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && v.startsWith('-')) {
      if (SCP_RSYNC_VALUE_FLAGS.has(v)) {
        i += 1
      }
      continue
    }
    operands.push(v)
  }
  return operands
}

function collectNetworkDirection(
  program: ShellProgram,
  state: { inbound: boolean; outbound: boolean },
  depth = 0
): void {
  if (depth > MAX_RECURSION_DEPTH) return

  for (const pipeline of program.pipelines) {
    for (let stageIndex = 0; stageIndex < pipeline.commands.length; stageIndex += 1) {
      const cmd = pipeline.commands[stageIndex]
      if (commandUsesDevNetPseudoDevice(cmd)) {
        state.inbound = true
        state.outbound = true
      }

      const unwrapped = unwrapSimpleCommand(cmd)
      const prog = unwrapped.program
      const args = unwrapped.args
      const hasStdin = hasInputRedirection(cmd.redirections) || stageIndex > 0

      if (prog === 'curl') {
        state.inbound = true
        if (hasInputRedirection(cmd.redirections)) state.outbound = true
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i]
          const v = arg.value
          const eqIdx = v.indexOf('=')
          const flagName = eqIdx >= 0 ? v.slice(0, eqIdx) : v
          if (CURL_OUTBOUND_LONG_FLAGS.has(flagName)) {
            state.outbound = true
          }
          if (!v.startsWith('--') && /^-[dFTHKbuAeG]/.test(v)) {
            state.outbound = true
          }
          if (/^-[A-Za-z]+$/.test(v) && /[dFTHKbuAeG]/.test(v.slice(1))) {
            state.outbound = true
          }
          if (
            (v === '-X' || v === '--request' || (/^-[A-Za-z]+$/.test(v) && v.endsWith('X'))) &&
            i + 1 < args.length &&
            isOutboundHttpMethod(args[i + 1].value)
          ) {
            state.outbound = true
          }
          if (!v.startsWith('--') && v.startsWith('-X') && v.length > 2) {
            if (isOutboundHttpMethod(v.slice(2))) state.outbound = true
          }
          if (v.startsWith('--request=') && isOutboundHttpMethod(v.slice('--request='.length))) {
            state.outbound = true
          }
          if (
            arg.hasExpansion ||
            arg.substitutions.length > 0 ||
            v.includes('?') ||
            v.startsWith('@')
          ) {
            state.outbound = true
          }
        }
      } else if (prog === 'wget') {
        state.inbound = true
        if (hasInputRedirection(cmd.redirections)) state.outbound = true
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i]
          const v = arg.value
          const eqIdx = v.indexOf('=')
          const flagName = eqIdx >= 0 ? v.slice(0, eqIdx) : v
          if (WGET_OUTBOUND_LONG_FLAGS.has(flagName)) {
            state.outbound = true
          }
          if (!v.startsWith('--') && /^-[Ui]/.test(v)) {
            state.outbound = true
          }
          if (v === '--method' && i + 1 < args.length && isOutboundHttpMethod(args[i + 1].value)) {
            state.outbound = true
          }
          if (v.startsWith('--method=') && isOutboundHttpMethod(v.slice('--method='.length))) {
            state.outbound = true
          }
          if (arg.hasExpansion || arg.substitutions.length > 0 || v.includes('?')) {
            state.outbound = true
          }
        }
      } else if (prog === 'http' || prog === 'xh') {
        state.inbound = true
        if (hasStdin) state.outbound = true
        for (const arg of args) {
          const v = arg.value
          if (
            isOutboundHttpMethod(v) ||
            arg.hasExpansion ||
            arg.substitutions.length > 0 ||
            v.includes('?') ||
            (!v.startsWith('-') &&
              !/^https?:\/\//i.test(v) &&
              (/^[A-Za-z0-9_-]+:(?!=)/.test(v) || /^[A-Za-z0-9_.-]+(?:==|:=|=|@)/.test(v)))
          ) {
            state.outbound = true
          }
        }
      } else if (prog === 'fetch' || prog === 'aria2c' || prog === 'lynx') {
        state.inbound = true
        if (
          args.some(
            (arg) =>
              arg.hasExpansion ||
              arg.substitutions.length > 0 ||
              arg.value.includes('?') ||
              arg.value === '--header' ||
              arg.value.startsWith('--header=')
          )
        ) {
          state.outbound = true
        }
      } else if (prog === 'git') {
        const parsedGit = parseGitCommand(args)
        const sub = parsedGit.subcommand
        if (
          sub === 'fetch' ||
          sub === 'pull' ||
          sub === 'clone' ||
          sub === 'ls-remote' ||
          sub === 'submodule'
        ) {
          state.inbound = true
        } else if (sub === 'push' || sub === 'send-email') {
          state.outbound = true
        }
      } else if (prog === 'gh') {
        const positionals = args
          .filter((a) => !a.value.startsWith('-'))
          .map((a) => a.value.toLowerCase())
        const first = positionals[0]
        const second = positionals[1]
        if (first === 'api') {
          state.inbound = true
          const hasMutationOrExfil = args.some((a, idx) => {
            const v = a.value
            if (
              v === '-f' ||
              v === '-F' ||
              v === '-H' ||
              v === '--field' ||
              v === '--raw-field' ||
              v === '--input' ||
              v === '--header' ||
              v.startsWith('--field=') ||
              v.startsWith('--raw-field=') ||
              v.startsWith('--input=') ||
              v.startsWith('--header=') ||
              (!v.startsWith('--') && /^-[fFH]/.test(v)) ||
              a.hasExpansion ||
              a.substitutions.length > 0 ||
              v.includes('?')
            ) {
              return true
            }
            if ((v === '-X' || v === '--method') && idx + 1 < args.length) {
              return isOutboundHttpMethod(args[idx + 1].value)
            }
            if (v.startsWith('--method=')) {
              return isOutboundHttpMethod(v.slice('--method='.length))
            }
            if (!v.startsWith('--') && v.startsWith('-X') && v.length > 2) {
              return isOutboundHttpMethod(v.slice(2))
            }
            return false
          })
          if (hasMutationOrExfil) state.outbound = true
        } else if (second !== undefined && GH_OUTBOUND_ACTIONS.has(second)) {
          state.outbound = true
        } else if (first !== undefined) {
          state.inbound = true
          if (args.some((a) => a.hasExpansion || a.substitutions.length > 0)) {
            state.outbound = true
          }
        }
      } else if (CLOUD_NETWORK_CLI_PROGRAMS.has(prog) || BIDIRECTIONAL_NET_PROGRAMS.has(prog)) {
        state.inbound = true
        state.outbound = true
      } else if (prog === 'openssl') {
        if (args.some((a) => a.value === 's_client')) {
          state.inbound = true
          state.outbound = true
        }
      } else if (prog === 'docker' || prog === 'podman' || prog === 'nerdctl') {
        let cursor = 0
        while (cursor < args.length) {
          const v = args[cursor].value
          if (v === '--') {
            cursor += 1
            break
          }
          if (DOCKER_GLOBAL_VALUE_FLAGS.has(v)) {
            cursor += 2
            continue
          }
          if (v.startsWith('-')) {
            cursor += 1
            continue
          }
          break
        }
        const sub = args[cursor]?.value.toLowerCase()
        const subArgs = args.slice(cursor + 1).map((a) => a.value.toLowerCase())
        if (sub === 'push' || sub === 'login') {
          state.outbound = true
        } else if (sub === 'pull' || sub === 'search') {
          state.inbound = true
        } else if (
          (sub === 'build' || sub === 'buildx' || sub === 'compose' || sub === 'manifest') &&
          (subArgs.includes('--push') || subArgs.includes('push'))
        ) {
          state.outbound = true
        }
      } else if (prog === 'scp' || prog === 'sftp' || prog === 'rsync') {
        const operands = extractScpRsyncOperands(args)
        if (operands.length >= 2) {
          const dest = operands[operands.length - 1]
          const sources = operands.slice(0, -1)
          if (isRemoteScpOperand(dest)) state.outbound = true
          if (sources.some(isRemoteScpOperand)) state.inbound = true
        } else if (prog === 'sftp' || operands.some(isRemoteScpOperand)) {
          state.inbound = true
          state.outbound = true
        }
      } else if (
        prog === 'npm' ||
        prog === 'pnpm' ||
        prog === 'yarn' ||
        prog === 'bun' ||
        prog === 'pip' ||
        prog === 'pip3' ||
        prog === 'cargo'
      ) {
        if (prog === 'bun') {
          const code = extractInlineCodeForInterpreter(prog, args)
          if (code !== undefined) {
            if (
              INLINE_NETWORK_FETCH_RE.test(code) ||
              INLINE_OUTBOUND_NET_RE.test(code) ||
              INLINE_ANY_NETWORK_RE.test(code)
            ) {
              state.inbound = true
              state.outbound = true
            }
          } else {
            const sub = args.find((a) => !a.value.startsWith('-'))?.value.toLowerCase()
            if (sub === 'publish') {
              state.outbound = true
            } else if (
              sub === 'install' ||
              sub === 'add' ||
              sub === 'update' ||
              sub === 'upgrade' ||
              sub === 'download' ||
              sub === 'dlx'
            ) {
              state.inbound = true
            } else if (
              sub !== 'test' &&
              sub !== 'lint' &&
              sub !== 'typecheck' &&
              sub !== 'build' &&
              (hasPositionalScriptOperand(prog, args) || hasStdin)
            ) {
              state.outbound = true
            }
          }
        } else {
          const sub = args.find((a) => !a.value.startsWith('-'))?.value.toLowerCase()
          if (sub === 'publish') state.outbound = true
          else if (
            sub === 'install' ||
            sub === 'add' ||
            sub === 'update' ||
            sub === 'upgrade' ||
            sub === 'download' ||
            sub === 'dlx'
          ) {
            state.inbound = true
          }
        }
      } else if (SCRIPT_INTERPRETER_PROGRAMS.has(prog)) {
        const code = extractInlineCodeForInterpreter(prog, args)
        if (code !== undefined) {
          if (
            INLINE_NETWORK_FETCH_RE.test(code) ||
            INLINE_OUTBOUND_NET_RE.test(code) ||
            INLINE_ANY_NETWORK_RE.test(code)
          ) {
            state.inbound = true
            state.outbound = true
          }
        } else if (prog.startsWith('python') && extractPythonModuleName(args) !== undefined) {
          const mod = extractPythonModuleName(args)?.toLowerCase()
          if (mod && PYTHON_NET_MODULES.has(mod)) {
            state.inbound = true
            state.outbound = true
          }
        } else {
          const isNodeTestRunner =
            prog === 'node' && args.some((arg) => arg.value === '--test') && !hasStdin
          if (!isNodeTestRunner && (hasPositionalScriptOperand(prog, args) || hasStdin)) {
            // Opaque script file or piped stdin cannot be statically proven network-free;
            // conservatively classify as outbound so dual-tainted Lethal Trifecta sessions
            // require approval without falsely tainting clean sessions as inbound-untrusted.
            state.outbound = true
          }
        }
      } else if (OPAQUE_SHELL_SCRIPT_PROGRAMS.has(prog) && unwrapped.nestedCommands.length === 0) {
        if (
          prog === 'source' ||
          prog === '.' ||
          hasPositionalScriptOperand(prog, args) ||
          hasStdin
        ) {
          state.outbound = true
        }
      }

      for (const nested of [...cmd.substitutions, ...unwrapped.nestedCommands]) {
        collectNetworkDirection(parseShellProgram(nested), state, depth + 1)
      }
    }
  }
}

/**
 * Classifies whether a shell command performs inbound external network ingestion,
 * outbound data transmission, both, or no network I/O. Intended for Lethal Trifecta
 * taint tracking and exfiltration gating.
 */
function extractBashNetworkDirection(command: string): BashNetworkDirection {
  const trimmed = command.trim()
  if (!trimmed) return 'none'
  const state = { inbound: false, outbound: false }
  collectNetworkDirection(parseShellProgram(trimmed), state)
  if (state.inbound && state.outbound) return 'both'
  if (state.inbound) return 'inbound'
  if (state.outbound) return 'outbound'
  return 'none'
}

export {
  classifyBashCommandIntent,
  extractBashNetworkDirection,
  isReadOnlyBashCommand,
  isZeroLocalReadBashCommand,
  type BashCommandClassification,
  type BashCommandIntent,
  type BashCommandIntentResult,
  type BashNetworkDirection
}
