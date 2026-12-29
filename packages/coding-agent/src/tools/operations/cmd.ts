// cmd caches the output code page at startup. Start a fresh shell after chcp,
// passing the command by delayed expansion so only the inner shell parses it.
function utf8CmdArgs(prepare = ''): string[] {
  return [
    '/d',
    '/v:on',
    '/s',
    '/c',
    `"${prepare}"!SystemRoot!\\System32\\chcp.com" 65001 >nul & "!ComSpec!" /d /v:off /s /c "set MICO_CMD=& !MICO_CMD!""`
  ]
}

const STATUS_FLAGS = new Set([
  '-s',
  '-b',
  '-sb',
  '-bs',
  '-z',
  '-u',
  '-uno',
  '-unormal',
  '-uall',
  '--short',
  '--branch',
  '--porcelain',
  '--porcelain=v1',
  '--porcelain=v2',
  '--untracked-files',
  '--untracked-files=no',
  '--untracked-files=normal',
  '--untracked-files=all',
  '--ignored',
  '--show-stash',
  '--no-ahead-behind'
])
const DIFF_FLAGS = new Set([
  '--cached',
  '--staged',
  '--stat',
  '--shortstat',
  '--numstat',
  '--name-only',
  '--name-status',
  '--summary',
  '--check',
  '--quiet',
  '--exit-code',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '-p',
  '--patch',
  '-z'
])

// The shell analyzer also accepts pipelines and Bash quoting. For a one-command
// MXC grant, accept only literal cmd.exe arguments and no revisions or helpers.
function classifyCmdGitInspection(command: string): 'status' | 'diff' | undefined {
  if (/[^a-zA-Z0-9_./= \t-]/.test(command)) return undefined
  const [program, ...args] = command.trim().split(/[ \t]+/)
  if (program !== 'git') return undefined
  if (args[0] === '--no-pager') args.shift()
  const action = args.shift()
  if (action !== 'status' && action !== 'diff') return undefined
  const allowed = action === 'status' ? STATUS_FLAGS : DIFF_FLAGS
  const separator = args.indexOf('--')
  if (separator !== -1) {
    // Two path operands can invoke no-index comparison. Accept at most one
    // literal workspace path and exclude Windows aliases for Git metadata.
    const paths = args.splice(separator).slice(1)
    if (paths.length > 1) return undefined
    if (
      paths[0]
        ?.split('/')
        .some((part) => !part || part.endsWith('.') || part.toLowerCase() === '.git')
    )
      return undefined
  }
  return args.every((arg) => allowed.has(arg)) ? action : undefined
}

// A Bash read-only pipeline or single-quoted message can contain a second
// command in cmd.exe. Every Windows stage must match a reviewed Git command.
function isCmdGitChain(command: string, gitCommands: number): boolean {
  const stages = command.split(/&&|\|\|/)
  return (
    stages.length === gitCommands &&
    stages.every((stage) => /^[ \t]*git[ \t]/.test(stage) && !/[\r\n%^&|<>]/.test(stage))
  )
}

export { classifyCmdGitInspection, isCmdGitChain, utf8CmdArgs }
