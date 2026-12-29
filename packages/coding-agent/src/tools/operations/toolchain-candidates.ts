import { readdir, stat } from 'node:fs/promises'

// Cache directory names only. Every caller must still validate the current
// workspace, policy, links and binaries before using a candidate.
const MAX_DIRECTORIES = 128
const MAX_AGE_MS = 60_000
const snapshots = new Map<string, { stamp: string; expires: number; names: readonly string[] }>()

export function clearToolCandidatesCache(): void {
  snapshots.clear()
}

export async function toolCandidates(
  directory: string,
  refresh: boolean,
  binaries?: ReadonlySet<string>
): Promise<readonly string[] | undefined> {
  const info = await stat(directory, { bigint: true }).catch(() => undefined)
  if (!info?.isDirectory()) return undefined
  const key = (binaries ? 'bin:' : 'versions:') + directory
  const stamp = [info.dev, info.ino, info.ctimeNs, info.mtimeNs].join(':')
  const previous = snapshots.get(key)
  if (!refresh && previous?.stamp === stamp && previous.expires > performance.now()) {
    return previous.names
  }
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return undefined
  const names = binaries
    ? entries.map((entry) => entry.name.toLowerCase()).filter((name) => binaries.has(name))
    : entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  snapshots.delete(key)
  if (names.length <= 256) {
    if (snapshots.size >= MAX_DIRECTORIES) {
      const oldest = snapshots.keys().next()
      if (!oldest.done) snapshots.delete(oldest.value)
    }
    snapshots.set(key, { stamp, expires: performance.now() + MAX_AGE_MS, names })
  }
  return names
}
