import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { WorkspaceSnapshotStore } from './snapshot'

afterEach(removeTemporaryPaths)

it('user requests a checkpoint when the workspace is missing, then capture rejects an incomplete scan', async () => {
  const parent = await createTemporaryWorkspace('mico-snapshot-scan-')
  const cwd = join(parent, 'missing-root')
  const store = new WorkspaceSnapshotStore(cwd, { gitExecutable: join(parent, 'missing-git') })
  try {
    await expect(store.capture()).rejects.toMatchObject({ code: 'ENOENT', path: cwd })
  } finally {
    await store.dispose()
  }
})

it('user requests a memory checkpoint when a file exceeds 4 MiB, then capture fails without losing that file', async () => {
  const cwd = await createTemporaryWorkspace('mico-memory-snapshot-')
  const store = new WorkspaceSnapshotStore(cwd, { gitExecutable: join(cwd, 'missing-git') })
  const path = join(cwd, 'data.bin')
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 42)
  await writeFile(path, bytes)
  try {
    await expect(store.capture()).rejects.toThrow(/data\.bin.*4 MiB/)
    expect((await readFile(path)).equals(bytes)).toBe(true)
  } finally {
    await store.dispose()
  }
})

it('user rewinds without Git when a file is exactly 4 MiB, then original bytes return and new files disappear', async () => {
  const cwd = await createTemporaryWorkspace('mico-memory-rewind-')
  const store = new WorkspaceSnapshotStore(cwd, { gitExecutable: join(cwd, 'missing-git') })
  const path = join(cwd, 'data.bin')
  const bytes = Buffer.alloc(4 * 1024 * 1024, 42)
  await writeFile(path, bytes)
  try {
    const snapshot = await store.capture()
    expect(snapshot.backend).toBe('memory')
    await writeFile(path, 'changed')
    const added = join(cwd, 'added.txt')
    await writeFile(added, 'new')
    await store.restore(snapshot)
    expect((await readFile(path)).equals(bytes)).toBe(true)
    await expect(readFile(added)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await store.dispose()
  }
})
