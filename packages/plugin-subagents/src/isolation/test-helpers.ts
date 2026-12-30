import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temporaryPaths: string[] = []

/** Creates a temporary workspace directory and tracks it for removal by `removeTemporaryPaths`. */
export async function createTemporaryWorkspace(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporaryPaths.push(path)
  return path
}

/** Removes tracked temporary workspaces with bounded retries on Windows directory handles. */
export async function removeTemporaryPaths(): Promise<void> {
  await Promise.all(
    temporaryPaths.splice(0).map((path) =>
      rm(path, {
        force: true,
        recursive: true,
        maxRetries: process.platform === 'win32' ? 10 : 0,
        retryDelay: 100
      })
    )
  )
}
