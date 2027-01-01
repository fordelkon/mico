import { lstat, realpath, stat } from 'node:fs/promises'

export type ToolInstallation = { name: string; root: string; bin: string }

type WatchedPathStamp = {
  readonly path: string
  readonly stamp: string
}

type Scan<T> = {
  readonly result: T
  readonly stamps: readonly WatchedPathStamp[]
  readonly expiresAt: number
}

const MAX_ENTRIES = 32
const TTL_MS = 30_000

async function capturePathStamp(target: string): Promise<WatchedPathStamp> {
  try {
    const info = await lstat(target, { bigint: true })
    if (info.isSymbolicLink()) {
      const linkTarget = await realpath(target).catch(() => '')
      const targetInfo = linkTarget
        ? await stat(linkTarget, { bigint: true }).catch(() => undefined)
        : undefined
      const targetPart = targetInfo
        ? `${targetInfo.dev}:${targetInfo.ino}:${targetInfo.mode}:${targetInfo.size}:${targetInfo.ctimeNs}:${targetInfo.mtimeNs}`
        : 'MISSING'
      return {
        path: target,
        stamp: `L:${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}->${linkTarget}:${targetPart}`
      }
    }
    return {
      path: target,
      stamp: `F:${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`
    }
  } catch {
    return { path: target, stamp: 'ENOENT' }
  }
}

async function validateWatchedStamps(stamps: readonly WatchedPathStamp[]): Promise<boolean> {
  const checks = await Promise.all(
    stamps.map(async (entry) => (await capturePathStamp(entry.path)).stamp === entry.stamp)
  )
  return checks.every(Boolean)
}

/** Each platform owns its own cache. A hit requires a fresh check of every watched path. */
export class ToolchainCache<T> {
  readonly #entries = new Map<string, Scan<T>>()

  clear(): void {
    this.#entries.clear()
  }

  async get(key: string, refresh: boolean): Promise<T | undefined> {
    const cached = this.#entries.get(key)
    if (!cached) return undefined
    if (refresh || cached.expiresAt <= performance.now()) {
      this.#entries.delete(key)
      return undefined
    }
    const valid = await validateWatchedStamps(cached.stamps)
    if (this.#entries.get(key) !== cached) return undefined
    this.#entries.delete(key)
    if (!valid) return undefined
    this.#entries.set(key, cached)
    return structuredClone(cached.result)
  }

  async set(key: string, watchedPaths: ReadonlySet<string>, result: T): Promise<void> {
    const stamps = await Promise.all([...watchedPaths].map(capturePathStamp))
    this.#entries.delete(key)
    if (this.#entries.size >= MAX_ENTRIES) {
      const oldest = this.#entries.keys().next()
      if (!oldest.done) this.#entries.delete(oldest.value)
    }
    this.#entries.set(key, {
      result: structuredClone(result),
      stamps,
      expiresAt: performance.now() + TTL_MS
    })
  }
}
