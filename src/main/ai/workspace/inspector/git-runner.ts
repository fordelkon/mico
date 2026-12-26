import { execFile, spawn } from 'node:child_process'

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
      (error, stdout) => {
        if (error) rejectPromise(error)
        else resolvePromise(stdout)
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

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectPromise(new Error(`Git command timed out after ${GIT_TIMEOUT_MS}ms.`))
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

    child.stderr.on('data', () => {
      // Drain stderr so git never stalls on a full pipe.
    })

    child.on('error', (error) => {
      if (truncated) {
        finish(null, { buffer: Buffer.concat(chunks), truncated: true, exitCode: null })
      } else {
        finish(error)
      }
    })

    child.on('close', (code) => {
      finish(null, {
        buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
        truncated,
        exitCode: code
      })
    })
  })
}

export async function isInsideGitWorkTree(realRoot: string): Promise<boolean> {
  try {
    const stdout = await execGit(['rev-parse', '--is-inside-work-tree'], realRoot)
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

export async function hasGitHead(realRoot: string): Promise<boolean> {
  try {
    await execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], realRoot)
    return true
  } catch {
    return false
  }
}
