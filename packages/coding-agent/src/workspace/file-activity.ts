import { realpath } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import { FilePathArgumentSchema } from './paths'
import { loadScopedGuidanceForPath } from './project-guidance'

// This path identifies observations only. Authorization still resolves and
// revalidates the target independently before any file operation.
async function relativeFile(cwd: string, filePath: string): Promise<string> {
  const root = resolve(cwd)
  const target = resolve(root, filePath)
  let path: string
  try {
    path = relative(await realpath(root), await realpath(target))
  } catch {
    path = relative(root, target)
  }
  return (path || filePath).split(sep).join('/').replace(/^\.\//, '')
}

interface ObservedFileChange {
  readonly filePath: string
  readonly relativePath: string
  readonly modified: boolean
}

/** Track successful file tools between checks and queue guidance for the next step. */
class FileActivity {
  private readonly modified = new Set<string>()
  private readonly pending: ChatProviderMessage[] = []

  constructor(
    private readonly discoverGuidance: boolean,
    private readonly loaded = new Set<string>()
  ) {}

  get unverifiedCount(): number {
    return this.modified.size
  }

  clearModifications(): void {
    this.modified.clear()
  }

  clearGuidance(): void {
    this.loaded.clear()
    this.pending.length = 0
  }

  takeGuidance(): ChatProviderMessage[] {
    return this.pending.splice(0)
  }

  async observe(
    cwd: string,
    tool: string,
    input: JsonObject
  ): Promise<ObservedFileChange | undefined> {
    if (tool !== 'Read' && tool !== 'Write' && tool !== 'Edit') return
    const filePath = FilePathArgumentSchema.safeParse(input).data?.file_path
    if (!filePath) return
    const path = await relativeFile(cwd, filePath)
    const modified = tool !== 'Read'
    if (modified) this.modified.add(path)
    if (this.discoverGuidance) {
      try {
        const entries = await loadScopedGuidanceForPath(cwd, filePath, this.loaded)
        for (const entry of entries) {
          // Another parallel read may have discovered the same guidance.
          if (this.loaded.has(entry.key)) continue
          this.loaded.add(entry.key)
          this.pending.push({
            role: 'user',
            parts: [{ type: 'text', text: entry.attributedMessageText }]
          })
        }
      } catch {
        // Missing guidance must not turn a completed file operation into a failure.
      }
    }
    return { filePath, relativePath: path, modified }
  }
}

export { FileActivity }
export type { ObservedFileChange }
