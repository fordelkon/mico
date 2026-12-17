import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const DEFAULT_POSIX_FILE_MODE = 0o600

interface JsonDocumentOptions {
  /** POSIX file permission mode (ignored on Windows). Defaults to `0o600`. */
  mode?: number
}

/**
 * Persist a JSON document by writing a sibling temporary file and renaming it
 * into place, so readers never observe a partially written file.
 */
async function writeJsonAtomically<T>(
  filePath: string,
  value: T,
  mode: number | undefined
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  const applyMode = process.platform !== 'win32' && mode !== undefined
  try {
    await writeFile(
      temporaryPath,
      JSON.stringify(value),
      applyMode ? { encoding: 'utf8', flag: 'wx', mode } : { encoding: 'utf8', flag: 'wx' }
    )
    if (applyMode) {
      await chmod(temporaryPath, mode)
    }
    await rename(temporaryPath, filePath)
  } finally {
    // Cleanup must not replace the write failure that the caller needs to handle.
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

/** Serializes mutations of one document and publishes only committed snapshots. */
class JsonDocument<T> {
  readonly #mode: number | undefined
  #value: T
  #pending: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath: string,
    value: T,
    options?: JsonDocumentOptions
  ) {
    this.#value = structuredClone(value)
    this.#mode = options?.mode ?? DEFAULT_POSIX_FILE_MODE
  }

  get value(): T {
    return structuredClone(this.#value)
  }

  update(change: (current: T) => T): Promise<T> {
    const task = this.#pending.then(async () => {
      const next = structuredClone(change(this.value))
      await writeJsonAtomically(this.filePath, next, this.#mode)
      this.#value = next
      return this.value
    })
    // A failed mutation leaves the committed value intact and permits later retries.
    this.#pending = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }
}

export { JsonDocument }
export type { JsonDocumentOptions }
