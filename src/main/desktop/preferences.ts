import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import { type Preferences, PreferencesSchema } from '@shared/ipc/schemas/preferences'

class PreferencesStore {
  private constructor(private readonly document: JsonDocument<Preferences>) {}

  static async open(directory: string): Promise<PreferencesStore> {
    const path = join(directory, 'settings.json')
    try {
      const parsed = PreferencesSchema.parse(JSON.parse(await readFile(path, 'utf8')))
      return new PreferencesStore(new JsonDocument(path, parsed))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      const defaults = PreferencesSchema.parse({
        desktop: {},
        skills: {},
        agents: {},
        workspace: {}
      })
      return new PreferencesStore(new JsonDocument(path, defaults))
    }
  }

  get(): Preferences {
    return this.document.value
  }

  update(patch: Partial<Preferences>): Promise<Preferences> {
    return this.document.update((current) => PreferencesSchema.parse({ ...current, ...patch }))
  }
}

export { PreferencesStore }
