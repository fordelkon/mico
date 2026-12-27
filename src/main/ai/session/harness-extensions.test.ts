import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import { expect, it } from 'vitest'
import { HarnessExtensionCache } from './harness-extensions'

it('user blocks files when continuing a session, then the cached snapshot cannot disclose their names or scripts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-harness-'))
  try {
    await writeFile(
      join(cwd, 'package.json'),
      JSON.stringify({ scripts: { test: 'hidden-script' } })
    )
    await writeFile(join(cwd, 'private.ts'), 'export const hidden = 1')
    await writeFile(join(cwd, 'ordinary.ts'), 'export const allowed = 1')
    const cache = new HarnessExtensionCache({ resolveSpecCriticProvider: () => undefined })
    const settings = AgentSettingsSchema.parse({})
    const snapshot = async () => {
      const runner = await cache.getRunner(settings)
      if (!runner) throw new Error('Expected a workspace snapshot runner')
      await runner.runBeforeTurn({ sessionId: 'chat', promptText: 'Read', cwd })
      const result = await runner.runBeforeModelStep({
        sessionId: 'chat',
        step: 1,
        messages: [],
        toolsAllowed: true
      })
      return JSON.stringify(result.messages)
    }
    expect(await snapshot()).toContain('hidden-script')
    settings.sandbox.deniedReadPaths.push('private.ts', 'package.json')
    const restricted = await snapshot()
    expect(restricted).toContain('ordinary.ts')
    expect(restricted).not.toContain('private.ts')
    expect(restricted).not.toContain('package.json')
    expect(restricted).not.toContain('hidden-script')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
