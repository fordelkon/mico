import type { ShellWord } from './syntax/types'

const BASH_SEARCH_SEGMENTS = new Set(['grep', 'rg'])
const BASH_READ_SEGMENTS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'jq',
  'stat',
  'file',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'comm',
  'nl',
  'shasum',
  'sha256sum',
  'md5',
  'md5sum'
])
const BASH_LIST_SEGMENTS = new Set(['ls', 'du', 'df', 'tree'])
const BASH_NEUTRAL_SEGMENTS = new Set([
  'echo',
  'printf',
  'pwd',
  'which',
  'type',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'uname',
  'date',
  'id',
  'whoami'
])
const BASH_GIT_READ_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'ls-files',
  'rev-parse',
  'describe',
  'merge-base',
  'shortlog',
  'blame',
  'ls-tree',
  'cat-file',
  'rev-list',
  'diff-tree',
  'name-rev',
  'check-ignore',
  'count-objects',
  'diff-index',
  'diff-files',
  'for-each-ref',
  'show-ref',
  'show-branch',
  'whatchanged'
])
const SAFE_VERIFY_PIPE_FILTERS = new Set([
  'head',
  'tail',
  'grep',
  'rg',
  'wc',
  'cut',
  'sort',
  'uniq',
  'tr'
])
const VERIFY_SCRIPT_RE =
  /^(?:test|lint|typecheck|check|build|verify|format:check)(?:[:-][a-z0-9:_-]+)?$/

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

const SHORT_CODE_LOAD_RUNNERS = new Set(['node', 'vitest', 'jest', 'eslint', 'oxlint'])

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

const KUBECTL_GLOBAL_VALUE_FLAGS = new Set<string>([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '-s',
  '--server',
  '--token',
  '--as',
  '--as-group',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '--cache-dir',
  '-v',
  '--v'
])

type CliGlobalFlagSpec = {
  readonly valueFlags: ReadonlySet<string>
  readonly strictValueFlags?: ReadonlySet<string>
  readonly valueFlagPrefixes?: readonly string[]
  readonly knownBoolFlags?: ReadonlySet<string>
  readonly allowPlusToolchain?: boolean
}

const CLI_GLOBAL_FLAG_SPECS = new Map<string, CliGlobalFlagSpec>([
  [
    'pnpm',
    {
      valueFlags: new Set(['--filter', '-F', '--dir', '-C']),
      valueFlagPrefixes: ['--filter=', '--dir='],
      knownBoolFlags: new Set([
        '--workspace-root',
        '-w',
        '-r',
        '--recursive',
        '-s',
        '--silent',
        '--if-present'
      ])
    }
  ],
  [
    'npm',
    {
      valueFlags: new Set(['-w', '--workspace', '--prefix', '-C']),
      valueFlagPrefixes: ['--workspace=', '--prefix='],
      knownBoolFlags: new Set(['--workspaces', '-ws', '--if-present', '--silent', '-s'])
    }
  ],
  [
    'yarn',
    {
      valueFlags: new Set(['--cwd', '--filter', 'workspace']),
      strictValueFlags: new Set(['--cwd', 'workspace']),
      knownBoolFlags: new Set(['--silent', '-s'])
    }
  ],
  [
    'bun',
    {
      valueFlags: new Set(['--cwd', '--filter']),
      valueFlagPrefixes: ['--filter=']
    }
  ],
  [
    'cargo',
    {
      valueFlags: new Set(['-C', '--manifest-path']),
      allowPlusToolchain: true
    }
  ],
  ['docker', { valueFlags: DOCKER_GLOBAL_VALUE_FLAGS }],
  ['podman', { valueFlags: DOCKER_GLOBAL_VALUE_FLAGS }],
  ['nerdctl', { valueFlags: DOCKER_GLOBAL_VALUE_FLAGS }],
  ['kubectl', { valueFlags: KUBECTL_GLOBAL_VALUE_FLAGS }],
  ['terraform', { valueFlags: new Set(['-chdir']) }],
  ['tofu', { valueFlags: new Set(['-chdir']) }]
])

/**
 * Skips leading global flags before a CLI subcommand (`pnpm`, `npm`, `yarn`, `bun`, `cargo`,
 * `docker`/`podman`/`nerdctl`, `kubectl`, `terraform`/`tofu`, etc.).
 * - Non-strict mode (default, for security/network/destructive detection): skips `--`,
 *   known value flags, and unknown `-*` flags so unknown flags cannot evade classification.
 * - Strict mode (for auto-approved verification allowlists): skips only explicitly
 *   allowlisted global flags and returns `-1` if a value flag is missing its argument.
 */
function skipCliGlobalFlags(
  program: string,
  args: readonly ShellWord[],
  options?: { readonly strict?: boolean }
): number {
  const spec = CLI_GLOBAL_FLAG_SPECS.get(program)
  const strict = options?.strict === true
  let cursor = 0

  while (cursor < args.length) {
    const v = args[cursor].value
    if (strict) {
      const valueFlags = spec?.strictValueFlags ?? spec?.valueFlags
      if (valueFlags?.has(v)) {
        if (cursor + 1 >= args.length) return -1
        cursor += 2
        continue
      }
      if (spec?.valueFlagPrefixes?.some((prefix) => v.startsWith(prefix))) {
        cursor += 1
        continue
      }
      if (spec?.knownBoolFlags?.has(v)) {
        cursor += 1
        continue
      }
      break
    }

    if (v === '--') {
      cursor += 1
      break
    }
    if (spec?.allowPlusToolchain && v.startsWith('+')) {
      cursor += 1
      continue
    }
    if (spec?.valueFlags.has(v)) {
      cursor += 2
      continue
    }
    if (v.startsWith('-')) {
      cursor += 1
      continue
    }
    break
  }

  return cursor
}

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

function isBenignGitInlineConfig(rawEntry: string): boolean {
  if (isDangerousGitConfigEntry(rawEntry) !== undefined) return false
  const eqIndex = rawEntry.indexOf('=')
  const key = (eqIndex >= 0 ? rawEntry.slice(0, eqIndex) : rawEntry).trim().toLowerCase()
  if (!key) return false
  if (key === 'include.path' || /^includeif\..+\.path$/.test(key)) return false
  return true
}

function normalizeProgramName(raw: string): string {
  const slashIndex = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  const base = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw
  return base.replace(/\.exe$/i, '')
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

export {
  BASH_DEV_NET_RE,
  BASH_GIT_READ_SUBCOMMANDS,
  BASH_LIST_SEGMENTS,
  BASH_NEUTRAL_SEGMENTS,
  BASH_READ_SEGMENTS,
  BASH_SEARCH_SEGMENTS,
  BIDIRECTIONAL_NET_PROGRAMS,
  CLOUD_NETWORK_CLI_PROGRAMS,
  CURL_OUTBOUND_LONG_FLAGS,
  extractInlineScriptArg,
  GH_OUTBOUND_ACTIONS,
  hasInlineNetworkAndExec,
  INLINE_ANY_NETWORK_RE,
  INLINE_NETWORK_FETCH_RE,
  INLINE_OUTBOUND_NET_RE,
  INPUT_REDIR_OPS,
  INTERPRETER_PROGRAMS,
  isBenignGitInlineConfig,
  isDangerousEnvName,
  isDangerousGitConfigEntry,
  isDecoderCommand,
  NETWORK_FETCH_PROGRAMS,
  normalizeProgramName,
  OPAQUE_SHELL_SCRIPT_PROGRAMS,
  PYTHON_NET_MODULES,
  SAFE_GIT_GLOBAL_BOOL_FLAGS,
  SAFE_VERIFY_PIPE_FILTERS,
  SCP_RSYNC_VALUE_FLAGS,
  SCRIPT_INTERPRETER_PROGRAMS,
  SEARCH_VALUE_FLAGS,
  SENSITIVE_READ_BASENAMES,
  SENSITIVE_READ_SEGMENTS,
  SENSITIVE_SYSTEM_PATHS_RE,
  SHELL_C_INTERPRETERS,
  SHORT_CODE_LOAD_RUNNERS,
  skipCliGlobalFlags,
  UNIVERSAL_CODE_LOAD_LONG_FLAGS,
  UNQUOTED_GLOB_OR_TILDE_RE,
  VERIFY_SCRIPT_RE,
  WGET_OUTBOUND_LONG_FLAGS,
  ZERO_LOCAL_READ_SEGMENTS
}
