import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Memories } from './memories'

it('user searches 2000 memories when the index is current, then the right note returns within budget', async ({
  bench
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'mico-memory-bench-'))
  const owner = new Memories({ directory })
  try {
    const projectId = 'scale-project'
    const writer = owner.openContext({ projectId })
    for (let index = 0; index < 2000; index++) {
      await writer.remember({
        scope: 'project',
        key: `bulk-note-${index}`,
        category: 'reference',
        summary:
          index === 1473
            ? 'Quantum flux capacitor calibration sequence.'
            : `Standard telemetry bucket number ${index}.`,
        content:
          index === 1473
            ? 'Calibrate flux capacitor at 88 megawatts before launch.'
            : `Routine archive log record ${index} for cluster partition ${index % 17}.`
      })
    }

    const reader = owner.openContext({ projectId })
    const search = () => reader.search({ query: 'quantum flux calibration' })
    expect((await search()).records[0]?.key).toBe('bulk-note-1473')
    const result = await bench('search 2000 project memories', search).run()
    expect(result.latency.p99).toBeLessThan(100)
  } finally {
    owner.close()
    await rm(directory, { recursive: true, force: true })
  }
})
