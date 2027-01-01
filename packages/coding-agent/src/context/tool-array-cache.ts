import type { ChatProviderTool } from '@mico/ai-providers'

interface CachedToolArrayEntry<T> {
  readonly snapshot: readonly ChatProviderTool[]
  readonly names: readonly string[]
  readonly descriptions: readonly string[]
  readonly schemas: ReadonlyArray<ChatProviderTool['inputSchema']>
  readonly value: T
}

interface ToolArrayCache<T> {
  getOrCompute(
    tools: readonly ChatProviderTool[],
    compute: (snapshot: readonly ChatProviderTool[]) => T
  ): T
}

function matchesCachedToolArray<T>(
  tools: readonly ChatProviderTool[],
  cached: CachedToolArrayEntry<T>
): boolean {
  if (cached.snapshot.length !== tools.length) return false
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i]
    if (
      tool !== cached.snapshot[i] ||
      tool.name !== cached.names[i] ||
      tool.description !== cached.descriptions[i] ||
      tool.inputSchema !== cached.schemas[i]
    ) {
      return false
    }
  }
  return true
}

/**
 * Creates a two-level `WeakMap` cache keyed by both the `ChatProviderTool[]` array
 * reference and its first tool element so shallow-cloned tool arrays still hit the cache
 * while validating element identity and field snapshots (`name`, `description`, `inputSchema`).
 */
function createToolArrayCache<T>(): ToolArrayCache<T> {
  const byRef = new WeakMap<readonly ChatProviderTool[], CachedToolArrayEntry<T>>()
  const byFirstTool = new WeakMap<ChatProviderTool, CachedToolArrayEntry<T>>()

  return {
    getOrCompute(
      tools: readonly ChatProviderTool[],
      compute: (snapshot: readonly ChatProviderTool[]) => T
    ): T {
      const refEntry = byRef.get(tools)
      if (refEntry !== undefined && matchesCachedToolArray(tools, refEntry)) {
        return refEntry.value
      }

      const first = tools[0]
      if (first !== undefined) {
        const firstEntry = byFirstTool.get(first)
        if (firstEntry !== undefined && matchesCachedToolArray(tools, firstEntry)) {
          byRef.set(tools, firstEntry)
          return firstEntry.value
        }
      }

      const snapshot = [...tools]
      const value = compute(snapshot)
      const entry: CachedToolArrayEntry<T> = {
        snapshot,
        names: snapshot.map((tool) => tool.name),
        descriptions: snapshot.map((tool) => tool.description),
        schemas: snapshot.map((tool) => tool.inputSchema),
        value
      }
      byRef.set(tools, entry)
      if (first !== undefined) {
        byFirstTool.set(first, entry)
      }
      return value
    }
  }
}

export { createToolArrayCache }
export type { ToolArrayCache }
