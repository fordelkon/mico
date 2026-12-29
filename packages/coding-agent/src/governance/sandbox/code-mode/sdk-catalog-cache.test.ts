import { beforeEach, describe, expect, it } from 'vitest'

import type { CodeModeToolDescriptor } from '../../../ports/code-mode'
import { createHybridBm25Index, searchHybridBm25 } from '../../../search/hybrid-bm25'
import {
  clearCodeModeCatalogCache,
  getCodeModeCatalogCacheStats,
  isPreValidatedWorkerManifest,
  resolvePreparedCodeModeCatalog
} from './sdk-catalog-cache'
import { stripCodeModeTypeScript } from './ts-stripper'

const BASE_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a file from the workspace.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path']
    }
  },
  {
    name: 'github:list_issues',
    namespace: 'mcp',
    method: 'list_issues',
    description: 'List repository issues from GitHub.',
    readOnly: true,
    openWorld: true,
    inputSchema: {
      type: 'object',
      properties: { repo: { type: 'string' } },
      required: ['repo']
    },
    mcp: {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'GitHub',
      toolName: 'list_issues',
      schemaDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    }
  }
]

describe('SharedCodeModeSdkCatalog and PreparedBm25Index', () => {
  beforeEach(() => {
    clearCodeModeCatalogCache()
  })

  it('user resolves a catalog when active tools are unchanged, then cached revision and manifest are reused', () => {
    const first = resolvePreparedCodeModeCatalog(BASE_DESCRIPTORS, {
      includeAgents: ['spawn', 'list'],
      includeStore: true,
      includeDiscovery: true
    })
    const second = resolvePreparedCodeModeCatalog([...BASE_DESCRIPTORS], {
      includeAgents: ['spawn', 'list'],
      includeStore: true,
      includeDiscovery: true
    })

    expect(second).toBe(first)
    expect(second.revision).toBe(first.revision)
    expect(isPreValidatedWorkerManifest(first.workerManifest)).toBe(true)
    expect(getCodeModeCatalogCacheStats().hits).toBe(1)
    expect(getCodeModeCatalogCacheStats().misses).toBe(1)

    // Cloned MCP descriptor with identical schemaDigest shares the exact same catalog entry.
    const clonedMcp: CodeModeToolDescriptor = {
      ...BASE_DESCRIPTORS[1],
      inputSchema: structuredClone(BASE_DESCRIPTORS[1].inputSchema)
    }
    const third = resolvePreparedCodeModeCatalog([BASE_DESCRIPTORS[0], clonedMcp], {
      includeAgents: ['spawn', 'list'],
      includeStore: true,
      includeDiscovery: true
    })
    expect(third).toBe(first)
    expect(getCodeModeCatalogCacheStats().hits).toBe(2)

    // Changing MCP schemaDigest invalidates and bumps monotonic catalog revision.
    const updatedMcp: CodeModeToolDescriptor = {
      ...BASE_DESCRIPTORS[1],
      mcp: {
        ...BASE_DESCRIPTORS[1].mcp!,
        schemaDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      }
    }
    const fourth = resolvePreparedCodeModeCatalog([BASE_DESCRIPTORS[0], updatedMcp], {
      includeAgents: ['spawn', 'list'],
      includeStore: true,
      includeDiscovery: true
    })
    expect(fourth).not.toBe(first)
    expect(fourth.revision).toBeGreaterThan(first.revision)
  })

  it('user builds a catalog when schemas define lazy getters, then worker manifest skips reading properties', () => {
    const propertyReads: string[] = []
    const lazyDescriptor: CodeModeToolDescriptor = {
      name: 'CustomInspect',
      namespace: 'tools',
      method: 'customInspect',
      description: 'Inspect custom workspace state.',
      readOnly: true,
      inputSchema: {
        type: 'object',
        get properties() {
          propertyReads.push('CustomInspect')
          return { pattern: { type: 'string' } }
        },
        required: ['pattern']
      }
    }

    const catalog = resolvePreparedCodeModeCatalog([lazyDescriptor], {
      includeStore: true,
      includeDiscovery: true
    })
    expect(catalog.workerManifest.tools.map((tool) => tool.method)).toEqual(['customInspect'])
    const hybridSummary = catalog.getPromptSummary('hybrid')
    expect(hybridSummary.promptBlock).toContain('Return values:')
    expect(propertyReads).toEqual([])

    // Rendering compact signature evaluates properties on first lookup and caches subsequent lookups.
    const sig1 = catalog.getCompactSignature(catalog.descriptors[0])
    const readsAfterFirst = propertyReads.length
    expect(readsAfterFirst).toBeGreaterThan(0)
    const sig2 = catalog.getCompactSignature(catalog.descriptors[0])
    expect(sig1).toContain('pattern: string')
    expect(sig2).toBe(sig1)
    expect(propertyReads).toHaveLength(readsAfterFirst)
  })

  it('user changes collaboration settings when the registry is reused, then agent declarations match each mode', () => {
    const base = {
      includeAgents: ['spawn', 'send', 'wait', 'list'],
      managedDelegation: true
    } as const
    const catalog = resolvePreparedCodeModeCatalog(BASE_DESCRIPTORS, {
      ...base,
      coordination: true
    })
    const legacy = resolvePreparedCodeModeCatalog(BASE_DESCRIPTORS, {
      ...base,
      coordination: false
    })
    const foreground = resolvePreparedCodeModeCatalog(BASE_DESCRIPTORS, {
      ...base,
      includeAgents: ['spawn', 'send', 'list'],
      coordination: true,
      foregroundOnly: true
    })
    expect(legacy).not.toBe(catalog)
    expect(legacy.sdk.dts).not.toMatch(/assignmentId|followUp|shareFrom/)
    expect(foreground.sdk.dts).toContain('intent?: "resume"')
    expect(foreground.sdk.dts).not.toMatch(/background|detached|followUp|shareFrom|replyTo/)
    expect(catalog.sdk.dts).toContain('shareFrom?:')
    expect(catalog.sdk.dts).toContain('assignmentId?: string')
    expect(catalog.sdk.dts).toContain('followUp?: boolean')
    expect(catalog.sdk.dts).toContain('messages?: WorkerMessage[]')
    expect(catalog.sdk.dts).toContain('references?:')
    expect(catalog.sdk.dts).toContain('"coordinate"')
    expect(catalog.sdk.dts).toContain('"blocked"')
    const [spawn, send, wait] = catalog.syntheticDescriptors.filter(
      (item) => item.namespace === 'agents'
    )
    expect(catalog.getCompactSignature(spawn)).toContain('shareFrom')
    expect(catalog.getCompactSignature(send)).toContain('"reply"')
    expect(catalog.getCompactSignature(send)).toContain('messageId')
    expect(catalog.getCompactSignature(wait)).toContain('messages?')
    expect(catalog.getCompactSignature(wait)).not.toContain('timeoutMs')
  })

  it('user searches a prepared BM25 index when scripts repeat, then rankings and TS stripping match baselines', () => {
    const docs = [
      {
        item: 'read-file',
        id: 'tools.read',
        name: 'readFile',
        identifiers: ['tools', 'fs'],
        description: 'Read workspace files by path.',
        whenNotToUse: 'Do not use for remote HTTP URLs.'
      },
      {
        item: 'fetch-http',
        id: 'mcp.web.fetchUrl',
        name: 'fetchUrl',
        identifiers: ['mcp', 'web'],
        description: 'Fetch remote HTTP URLs.',
        excludes: ['local filesystem paths']
      }
    ]
    const index = createHybridBm25Index(docs)

    for (const query of [
      'read workspace file',
      'remote HTTP URLs',
      'readFile not remote',
      'nonexistent_xyz_token'
    ]) {
      expect(index.search(query)).toEqual(searchHybridBm25(docs, query))
    }

    const tsSource = 'const items: Array<{ id: number }> = [{ id: 1 }]; return items[0].id;'
    const strippedFirst = stripCodeModeTypeScript(tsSource)
    const strippedSecond = stripCodeModeTypeScript(tsSource)
    expect(strippedFirst.ok).toBe(true)
    expect(strippedSecond).toEqual(strippedFirst)

    const nonErasable = stripCodeModeTypeScript('enum Mode { Fast = 1 } return Mode.Fast;')
    expect(nonErasable.ok).toBe(false)
  })
})
