import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { withFileMutationQueue } from './file-mutation-queue'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

describe('file mutation queue', () => {
  afterEach(() => removeTemporaryPaths())

  it('user queues concurrent edits when targeting the same file, then mutations execute strictly in order', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const filePath = join(cwd, 'shared.txt')
    await writeFile(filePath, 'initial')

    const events: string[] = []
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const first = withFileMutationQueue(filePath, async () => {
      events.push('first:start')
      firstEntered.resolve()
      await releaseFirst.promise
      events.push('first:end')
      return 'one'
    })

    await firstEntered.promise

    const second = withFileMutationQueue(filePath, async () => {
      events.push('second:start')
      events.push('second:end')
      return 'two'
    })

    // Flush microtasks so second has resolved its canonical key and reached the queue barrier.
    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['first:start'])

    releaseFirst.resolve()
    const results = await Promise.all([first, second])
    expect(results).toEqual(['one', 'two'])
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
  })

  it('user mutates a file and its symlink alias when running concurrently, then both share one queue', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const realPath = join(cwd, 'real.txt')
    const linkPath = join(cwd, 'alias.txt')
    await writeFile(realPath, 'data')
    await symlink(realPath, linkPath)

    const events: string[] = []
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const first = withFileMutationQueue(realPath, async () => {
      events.push('real:start')
      firstEntered.resolve()
      await releaseFirst.promise
      events.push('real:end')
    })

    await firstEntered.promise

    const second = withFileMutationQueue(linkPath, async () => {
      events.push('alias:start')
      events.push('alias:end')
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['real:start'])

    releaseFirst.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['real:start', 'real:end', 'alias:start', 'alias:end'])
  })

  it('user mutates differently cased aliases when the platform is case-insensitive, then mutations serialize cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const lowerPath = join(cwd, 'case-file.txt')
    const upperPath = join(cwd, 'CASE-FILE.TXT')

    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const secondEntered = Promise.withResolvers<void>()
    let secondStartedBeforeRelease = false
    let firstReleased = false
    const isCaseInsensitivePlatform = process.platform === 'darwin' || process.platform === 'win32'

    const first = withFileMutationQueue(lowerPath, async () => {
      firstEntered.resolve()
      await releaseFirst.promise
      firstReleased = true
    })

    await firstEntered.promise

    const second = withFileMutationQueue(upperPath, async () => {
      secondStartedBeforeRelease = !firstReleased
      secondEntered.resolve()
    })

    if (!isCaseInsensitivePlatform) await secondEntered.promise
    releaseFirst.resolve()
    await Promise.all([first, second])

    expect(secondStartedBeforeRelease).toBe(!isCaseInsensitivePlatform)
  })

  it('user mutates distinct files when running in parallel, then both proceed concurrently', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const pathA = join(cwd, 'a.txt')
    const pathB = join(cwd, 'b.txt')
    const bothStarted = Promise.withResolvers<void>()
    const active: string[] = []

    const run = (label: string, target: string) =>
      withFileMutationQueue(target, async () => {
        active.push(label)
        if (active.length === 2) bothStarted.resolve()
        await bothStarted.promise
        return label
      })

    const results = await Promise.all([run('a', pathA), run('b', pathB)])
    expect(results).toEqual(['a', 'b'])
    expect([...active].sort()).toEqual(['a', 'b'])
  })

  it('user encounters an error when a queued mutation fails, then later mutations on the same file still run', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const filePath = join(cwd, 'recover.txt')
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const failing = withFileMutationQueue(filePath, async () => {
      firstEntered.resolve()
      await releaseFirst.promise
      throw new Error('Disk failure')
    })

    await firstEntered.promise

    const following = withFileMutationQueue(filePath, async () => 'recovered')
    releaseFirst.resolve()

    await expect(failing).rejects.toThrow('Disk failure')
    await expect(following).resolves.toBe('recovered')
  })

  it('user writes concurrently to a missing file and its dangling symlink when mutating, then both share one canonical queue', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const targetPath = join(cwd, 'missing-target.txt')
    const danglingAlias = join(cwd, 'dangling-alias.txt')
    await symlink(targetPath, danglingAlias)

    const events: string[] = []
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const first = withFileMutationQueue(danglingAlias, async () => {
      events.push('alias:start')
      firstEntered.resolve()
      await releaseFirst.promise
      events.push('alias:end')
    })

    await firstEntered.promise

    const second = withFileMutationQueue(targetPath, async () => {
      events.push('target:start')
      events.push('target:end')
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['alias:start'])

    releaseFirst.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['alias:start', 'alias:end', 'target:start', 'target:end'])
  })

  it('user passes explicit canonicalPath or custom resolveKey when queuing mutations, then virtual aliases serialize cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-mutation-queue-')
    const canonical = join(cwd, 'shared-canonical.txt')
    const events: string[] = []
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()

    const first = withFileMutationQueue(
      join(cwd, 'virtual-a.txt'),
      async () => {
        events.push('a:start')
        firstEntered.resolve()
        await releaseFirst.promise
        events.push('a:end')
      },
      { canonicalPath: canonical }
    )

    await firstEntered.promise

    const second = withFileMutationQueue(
      join(cwd, 'virtual-b.txt'),
      async () => {
        events.push('b:start')
        events.push('b:end')
      },
      { resolveKey: () => canonical }
    )

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['a:start'])

    releaseFirst.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })
})
