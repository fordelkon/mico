import { execFile, spawn } from 'node:child_process'
import { gitFailure } from './git-errors'

const GIT_TIMEOUT_MS = 5_000
const MAX_GIT_EXEC_BUFFER_BYTES = 4 * 1024 * 1024
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

const HARDENED_READONLY_GIT_FLAGS: readonly string[] = [
  '--literal-pathspecs',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat'
]

export type BoundedGitResult = {
  readonly buffer: Buffer
  readonly truncated: boolean
  readonly exitCode: number | null
}

function buildReadOnlyGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('GIT_')) continue
    env[key] = value
  }
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  return env
}

export function execGit(args: readonly string[], realRoot: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      [...HARDENED_READONLY_GIT_FLAGS, '-C', realRoot, ...args],
      {
        env: buildReadOnlyGitEnv(),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_EXEC_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (!error) return resolvePromise(stdout)
        if (args[0] === 'rev-parse' && !error.killed) {
          // --verify --quiet exits 1 for an unborn HEAD after writing the other fields.
          if (error.code === 1 && !stderr.trim()) return resolvePromise(stdout + '\n')
          if (error.code === 128 && /^fatal: not a git repository \(or any /i.test(stderr))
            return resolvePromise('')
        }
        rejectPromise(gitFailure(error.code, stderr, error.killed))
      }
    )
  })
}

export function spawnGitBounded(
  args: readonly string[],
  realRoot: string,
  maxBytes: number
): Promise<BoundedGitResult> {
  if (maxBytes <= 0) {
    return Promise.resolve({ buffer: Buffer.alloc(0), truncated: true, exitCode: 0 })
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...HARDENED_READONLY_GIT_FLAGS, '-C', realRoot, ...args], {
      env: buildReadOnlyGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    const chunks: Buffer[] = []
    let collectedBytes = 0
    let truncated = false
    let settled = false
    let stderr = ''

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectPromise(gitFailure('ETIMEDOUT', ''))
    }, GIT_TIMEOUT_MS)

    const finish = (error: Error | null, result?: BoundedGitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectPromise(error)
      else if (result) resolvePromise(result)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated || settled) return
      if (collectedBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - collectedBytes
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          collectedBytes += remaining
        }
        truncated = true
        child.stdout.destroy()
        child.kill('SIGTERM')
        return
      }
      chunks.push(chunk)
      collectedBytes += chunk.length
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString('utf8')
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (truncated) {
        finish(null, { buffer: Buffer.concat(chunks), truncated: true, exitCode: null })
      } else {
        finish(gitFailure(error.code, stderr))
      }
    })

    child.on('close', (code) => {
      if (!truncated && code !== 0) return finish(gitFailure(code, stderr))
      finish(null, {
        buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
        truncated,
        exitCode: code
      })
    })
  })
}

type GitWorkspace = { prefix: string; branch: string | null; hasHead: boolean }
const pendingProbes = new Map<string, Promise<GitWorkspace | null>>()

// Share only concurrent lookups. A refresh must see a new branch or a new repository.
export function probeGitWorkspace(realRoot: string): Promise<GitWorkspace | null> {
  const pending = pendingProbes.get(realRoot)
  if (pending) return pending
  const probe = execGit(
    [
      'rev-parse',
      '--is-inside-work-tree',
      '--show-prefix',
      '--abbrev-ref',
      '--verify',
      '--quiet',
      'HEAD'
    ],
    realRoot
  )
    .then((stdout) => {
      if (!stdout || stdout.startsWith('false\n')) return null
      const fields = stdout.replace(/\n$/, '').split('\n')
      if (fields.shift() !== 'true' || fields.length < 2) throw gitFailure(undefined, '')
      const head = fields.pop()
      return {
        prefix: fields.join('\n'),
        branch: head && head !== 'HEAD' ? head : null,
        hasHead: Boolean(head)
      }
    })
    .finally(() => pendingProbes.delete(realRoot))
  pendingProbes.set(realRoot, probe)
  return probe
}
