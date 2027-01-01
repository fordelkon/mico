import type { McpTool } from '../../ports/mcp'

const DEFAULT_MCP_L0_MAX_BYTES = 1_536

interface McpL0ServerDigest {
  readonly serverId: string
  readonly serverName: string
  readonly totalTools: number
  readonly readOnlyCount: number
  readonly writeCount: number
  readonly sampleTools: readonly string[]
}

interface McpL0ServerMap {
  readonly text: string
  readonly totalServers: number
  readonly totalTools: number
  readonly omittedServers: number
  readonly servers: readonly McpL0ServerDigest[]
}

/**
 * Pure fair water-filling L0 MCP server capability digest (`<= 1.5 KiB` default)
 * suitable for Ring-1 prompt injection, e.g.:
 * `github [24 tools: 18R/6W] — get_issue, list_prs, search_code (+21)`
 */
function buildL0McpServerMap(
  tools: readonly McpTool[],
  maxBytes = DEFAULT_MCP_L0_MAX_BYTES
): McpL0ServerMap {
  const budget = Math.max(128, Math.trunc(maxBytes) || 0)
  if (tools.length === 0) {
    return { text: '', totalServers: 0, totalTools: 0, omittedServers: 0, servers: [] }
  }

  const byServer = new Map<string, { serverId: string; serverName: string; tools: McpTool[] }>()
  for (const tool of tools) {
    const existing = byServer.get(tool.serverId)
    if (existing) {
      existing.tools.push(tool)
    } else {
      byServer.set(tool.serverId, {
        serverId: tool.serverId,
        serverName: tool.serverName,
        tools: [tool]
      })
    }
  }

  const grouped = [...byServer.values()]
    .map((group) => {
      const sortedTools = [...group.tools].sort((a, b) => a.name.localeCompare(b.name, 'en'))
      let readOnlyCount = 0
      for (const tool of sortedTools) {
        if (tool.annotations?.readOnlyHint === true) readOnlyCount += 1
      }
      return {
        serverId: group.serverId,
        serverName: group.serverName,
        tools: sortedTools,
        readOnlyCount,
        writeCount: sortedTools.length - readOnlyCount
      }
    })
    .sort(
      (a, b) =>
        a.serverName.localeCompare(b.serverName, 'en') || a.serverId.localeCompare(b.serverId)
    )

  const headerPrefix = (entry: (typeof grouped)[number]): string =>
    `${entry.serverName} [${entry.tools.length} ${entry.tools.length === 1 ? 'tool' : 'tools'}: ${entry.readOnlyCount}R/${entry.writeCount}W]`

  // Reserve complete headers and the discovery hint before sharing the sample budget.
  const active: typeof grouped = []
  const allocations: number[] = []
  let pool = budget + 1 // Last line has no trailing newline.
  for (const entry of grouped) {
    const compactBytes = Buffer.byteLength(headerPrefix(entry), 'utf8') + 1
    if (compactBytes > pool) continue
    active.push(entry)
    allocations.push(compactBytes)
    pool -= compactBytes
  }
  let footer = ''
  while (active.length < grouped.length) {
    const omitted = grouped.length - active.length
    footer = `[+${omitted} more MCP ${omitted === 1 ? 'server' : 'servers'}; use SearchMcpTools]`
    const footerBytes = Buffer.byteLength(footer) + 1
    if (footerBytes <= pool) {
      pool -= footerBytes
      break
    }
    active.pop()
    pool += allocations.pop()!
  }

  const fullNeeds = active.map((entry) => {
    const full = `${headerPrefix(entry)} — ${entry.tools.map((t) => t.name).join(', ')}`
    return Buffer.byteLength(full, 'utf8') + 1
  })

  // Water-filling allocation across active servers.
  const unsettled = new Set<number>(active.map((_, idx) => idx))
  while (unsettled.size > 0 && pool > 0) {
    const share = Math.floor(pool / unsettled.size)
    if (share <= 0) break
    let settledAny = false
    for (const idx of unsettled) {
      const needed = fullNeeds[idx] - allocations[idx]
      if (needed <= share) {
        allocations[idx] += needed
        pool -= needed
        unsettled.delete(idx)
        settledAny = true
      }
    }
    if (!settledAny) {
      for (const idx of unsettled) {
        allocations[idx] += share
        pool -= share
      }
      for (const idx of unsettled) {
        if (pool <= 0) break
        allocations[idx] += 1
        pool -= 1
      }
      break
    }
  }

  const lines: string[] = []
  const digests: McpL0ServerDigest[] = []
  for (let i = 0; i < active.length; i++) {
    const entry = active[i]
    const lineBudget = Math.max(0, allocations[i] - 1)
    const prefix = headerPrefix(entry)
    const sampleTools: string[] = []
    let line = prefix
    const sepPrefix = `${prefix} — `
    if (Buffer.byteLength(sepPrefix, 'utf8') + 4 <= lineBudget) {
      let current = sepPrefix
      for (let t = 0; t < entry.tools.length; t++) {
        const name = entry.tools[t].name
        const more = entry.tools.length - (t + 1)
        const suffix = more > 0 ? ` (+${more})` : ''
        const sep = sampleTools.length > 0 ? ', ' : ''
        const candidate = `${current}${sep}${name}${suffix}`
        if (Buffer.byteLength(candidate, 'utf8') > lineBudget) break
        current = `${current}${sep}${name}`
        sampleTools.push(name)
      }
      if (sampleTools.length > 0) {
        const remaining = entry.tools.length - sampleTools.length
        line = remaining > 0 ? `${current} (+${remaining})` : current
      }
    }
    lines.push(line)
    digests.push({
      serverId: entry.serverId,
      serverName: entry.serverName,
      totalTools: entry.tools.length,
      readOnlyCount: entry.readOnlyCount,
      writeCount: entry.writeCount,
      sampleTools
    })
  }

  if (footer) lines.push(footer)
  return {
    text: lines.join('\n'),
    totalServers: grouped.length,
    totalTools: tools.length,
    omittedServers: grouped.length - active.length,
    servers: digests
  }
}

export {
  buildL0McpServerMap,
  DEFAULT_MCP_L0_MAX_BYTES,
  type McpL0ServerDigest,
  type McpL0ServerMap
}
