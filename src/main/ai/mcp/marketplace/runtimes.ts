import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type { McpAvailableRuntimes, McpRuntimeName } from '@shared/ipc/schemas/mcp'

const RUNTIME_NAMES: readonly McpRuntimeName[] = ['npx', 'uvx', 'docker', 'node', 'python3']
const MACOS_EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

type DetectRuntimesOptions = {
  readonly envPath?: string
  readonly platform?: NodeJS.Platform
  readonly extraDirs?: readonly string[]
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    await access(candidatePath, constants.X_OK)
    const info = await stat(candidatePath)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * Checks whether standard MCP runtimes (`npx`, `uvx`, `docker`, `node`, `python3`)
 * exist as executable files on `PATH` (plus common macOS Homebrew directories)
 * without spawning any child processes.
 */
async function detectAvailableRuntimes(
  options: DetectRuntimesOptions = {}
): Promise<McpAvailableRuntimes> {
  const platform = options.platform ?? process.platform
  const pathEnv = options.envPath ?? process.env.PATH ?? ''
  const pathDelimiter = platform === 'win32' ? ';' : delimiter
  const rawDirs = pathEnv
    .split(pathDelimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)

  const extraDirs =
    options.extraDirs !== undefined
      ? options.extraDirs
      : platform === 'darwin'
        ? MACOS_EXTRA_BIN_DIRS
        : []

  const searchDirs = [...new Set([...rawDirs, ...extraDirs])]
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : ['']

  const checkRuntime = async (runtime: McpRuntimeName): Promise<boolean> => {
    for (const dir of searchDirs) {
      for (const ext of extensions) {
        if (await isExecutableFile(join(dir, `${runtime}${ext}`))) {
          return true
        }
      }
    }
    return false
  }

  const [npx, uvx, docker, node, python3] = await Promise.all(
    RUNTIME_NAMES.map((runtime) => checkRuntime(runtime))
  )

  return { npx, uvx, docker, node, python3 }
}

export type { DetectRuntimesOptions }
export { detectAvailableRuntimes }
