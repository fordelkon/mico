import type { SkillCatalog } from '@mico/protocol'
import type { SkillMetadata, SkillSnapshot } from './types'
import { skillScope } from './roots'

interface SkillL0DomainCluster {
  readonly domain: string
  readonly count: number
  readonly sampleSlugs: readonly string[]
}

interface SkillL0DomainMap {
  readonly text: string
  readonly pinnedIds: readonly string[]
  readonly omittedCount: number
  readonly mode: 'empty' | 'full' | 'clustered'
  readonly domains: readonly SkillL0DomainCluster[]
}

interface ClusterLineFormatResult {
  readonly line: string
  readonly sampleSlugs: string[]
}

function inferSkillDomain(skill: Pick<SkillMetadata, 'domain' | 'name'>): string {
  if (skill.domain?.trim()) return skill.domain.trim().toLowerCase()
  const prefix = skill.name.split(/[-._]/)[0]?.toLowerCase() ?? ''
  return prefix.length >= 2 ? prefix : 'general'
}

function truncatePreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const end = Math.max(1, maxChars - 1)
  const last = text.charCodeAt(end - 1)
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end).trimEnd()}…`
}

function sliceUtf8Bounded(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let low = 0
  let high = Math.min(text.length, maxBytes)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const slice = text.slice(0, mid)
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) low = mid
    else high = mid - 1
  }
  const end =
    low > 0 &&
    low < text.length &&
    text.charCodeAt(low - 1) >= 0xd800 &&
    text.charCodeAt(low - 1) <= 0xdbff
      ? low - 1
      : low
  return text.slice(0, end)
}

function formatClusterLine(
  domain: string,
  items: readonly SkillMetadata[],
  limitBytes: number
): ClusterLineFormatResult {
  const prefix = `${domain}(${items.length}): `
  const prefixBytes = Buffer.byteLength(prefix, 'utf8')
  if (limitBytes <= prefixBytes + 4) {
    const compact = `${domain}(${items.length})`
    return { line: sliceUtf8Bounded(compact, limitBytes), sampleSlugs: [] }
  }
  const sampleSlugs: string[] = []
  let current = prefix
  for (let i = 0; i < items.length; i++) {
    const slug = items[i].name
    const moreCount = items.length - (i + 1)
    const suffix = moreCount > 0 ? ` (+${moreCount})` : ''
    const sep = sampleSlugs.length > 0 ? ', ' : ''
    const candidate = `${current}${sep}${slug}${suffix}`
    if (Buffer.byteLength(candidate, 'utf8') > limitBytes) break
    current = `${current}${sep}${slug}`
    sampleSlugs.push(slug)
  }
  const omittedInCluster = items.length - sampleSlugs.length
  if (sampleSlugs.length === 0) {
    const compact = `${domain}(${items.length})`
    return { line: sliceUtf8Bounded(compact, limitBytes), sampleSlugs: [] }
  }
  const finalLine = omittedInCluster > 0 ? `${current} (+${omittedInCluster})` : current
  return { line: finalLine, sampleSlugs }
}

/**
 * Pure fair water-filling L0 skill domain map replacing the binary 4 KiB cliff:
 * - If all model-invocable skills fit within `maxBytes`, pins every entry verbatim.
 * - Otherwise pins top project skills within a capped share and clusters remaining
 *   skills into fair water-filled `domain(count): slug1, slug2...` digest lines so
 *   no single giant domain starves smaller domains.
 */
function buildL0SkillDomainMap(
  skills: readonly SkillMetadata[],
  maxBytes = 4096,
  favoriteSet?: ReadonlySet<string>
): SkillL0DomainMap {
  const budget = Math.max(128, Math.trunc(maxBytes))
  const eligible = skills.filter((skill) => !skill.disableModelInvocation)
  if (eligible.length === 0) {
    return { text: '', pinnedIds: [], omittedCount: 0, mode: 'empty', domains: [] }
  }

  const fullRows = eligible.map(({ id, description }) => JSON.stringify({ id, description }))
  const fullText = fullRows.join('\n')
  if (Buffer.byteLength(fullText, 'utf8') <= budget) {
    return {
      text: fullText,
      pinnedIds: eligible.map((skill) => skill.id),
      omittedCount: 0,
      mode: 'full',
      domains: []
    }
  }

  const footer = `${eligible.length} skills. Use LoadSkill directly for a matching ID. Otherwise use SearchSkills.`
  const footerBytes = Buffer.byteLength(footer, 'utf8') + 1
  const availableBudget = Math.max(0, budget - footerBytes)

  // Pin top project skills using up to 40% of available budget so small project catalogs stay visible.
  const pinBudget = Math.floor(availableBudget * 0.4)
  const pinnedLines: string[] = []
  const pinnedIds: string[] = []
  const pinnedSet = new Set<string>()
  let pinnedBytes = 0

  const projectSkills = eligible.filter((skill) => skillScope(skill.source) === 'project')
  for (const skill of projectSkills) {
    const row = JSON.stringify({
      id: skill.id,
      description: truncatePreview(skill.description, 140)
    })
    const rowBytes = Buffer.byteLength(row, 'utf8') + 1
    if (pinnedBytes + rowBytes > pinBudget) break
    pinnedLines.push(row)
    pinnedIds.push(skill.id)
    pinnedSet.add(skill.id)
    pinnedBytes += rowBytes
  }

  // Group remaining unpinned skills by domain.
  const remaining = eligible.filter((skill) => !pinnedSet.has(skill.id))
  const grouped = new Map<string, SkillMetadata[]>()
  for (const skill of remaining) {
    const domain = inferSkillDomain(skill)
    const bucket = grouped.get(domain)
    if (bucket) bucket.push(skill)
    else grouped.set(domain, [skill])
  }

  const domainEntries = [...grouped.entries()]
    .map(([domain, items]) => ({
      domain,
      items: items.sort((a, b) => {
        if (favoriteSet && favoriteSet.size > 0) {
          const aFav = favoriteSet.has(a.id)
          const bFav = favoriteSet.has(b.id)
          if (aFav !== bFav) return aFav ? -1 : 1
        }
        return a.name.localeCompare(b.name, 'en')
      }),
      hasProject: items.some((item) => skillScope(item.source) === 'project')
    }))
    .sort((a, b) => {
      if (a.hasProject !== b.hasProject) return a.hasProject ? -1 : 1
      return a.domain.localeCompare(b.domain, 'en')
    })

  const digestBudget = Math.max(0, availableBudget - pinnedBytes)

  // Determine how many domains fit (each needs at least its compact `domain(N)` header + newline).
  const activeDomains: typeof domainEntries = []
  let minRequired = 0
  for (const entry of domainEntries) {
    const minLineBytes = Buffer.byteLength(`${entry.domain}(${entry.items.length})`, 'utf8') + 1
    if (minRequired + minLineBytes > digestBudget) break
    activeDomains.push(entry)
    minRequired += minLineBytes
  }

  const fullNeeds = activeDomains.map((entry) => {
    const full = `${entry.domain}(${entry.items.length}): ${entry.items.map((item) => item.name).join(', ')}`
    return Buffer.byteLength(full, 'utf8') + 1
  })

  // Water-filling allocation in bytes per active domain (including 1-byte newline).
  const allocations = Array.from({ length: activeDomains.length }, () => 0)
  const unsettled = new Set<number>(activeDomains.map((_, idx) => idx))
  let pool = digestBudget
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
      // Distribute tiny remainder bytes round-robin.
      for (const idx of unsettled) {
        if (pool <= 0) break
        allocations[idx] += 1
        pool -= 1
      }
      break
    }
  }

  const digestLines: string[] = []
  const domains: SkillL0DomainCluster[] = []
  for (let i = 0; i < activeDomains.length; i++) {
    const entry = activeDomains[i]
    const lineBudget = Math.max(0, allocations[i] - 1)
    if (lineBudget <= 0) continue
    const formatted = formatClusterLine(entry.domain, entry.items, lineBudget)
    digestLines.push(formatted.line)
    domains.push({
      domain: entry.domain,
      count: entry.items.length,
      sampleSlugs: formatted.sampleSlugs
    })
  }

  const parts = [...pinnedLines, ...digestLines, footer].filter(Boolean)
  let text = parts.join('\n')
  if (Buffer.byteLength(text, 'utf8') > budget) {
    text = sliceUtf8Bounded(text, budget)
  }

  return {
    text,
    pinnedIds,
    omittedCount: remaining.length,
    mode: 'clustered',
    domains
  }
}

function toCatalogEntry(skill: SkillMetadata): SkillCatalog['skills'][number] {
  const entry: SkillCatalog['skills'][number] = {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    source: skill.source,
    userInvocable: skill.userInvocable,
    disableModelInvocation: skill.disableModelInvocation
  }
  if (skill.whenToUse !== undefined) entry.whenToUse = skill.whenToUse
  if (skill.whenNotToUse !== undefined) entry.whenNotToUse = skill.whenNotToUse
  if (skill.excludes !== undefined) entry.excludes = [...skill.excludes]
  if (skill.domain !== undefined) entry.domain = skill.domain
  if (skill.tags !== undefined) entry.tags = [...skill.tags]
  if (skill.trustGrade !== undefined) entry.trustGrade = skill.trustGrade
  if (skill.trustFindings && skill.trustFindings.length > 0)
    entry.trustFindings = [...skill.trustFindings]
  if (skill.lintWarnings && skill.lintWarnings.length > 0)
    entry.lintWarnings = [...skill.lintWarnings]
  if (skill.collisions && skill.collisions.length > 0) entry.collisions = [...skill.collisions]
  if (skill.bodyLines !== undefined) entry.bodyLines = skill.bodyLines
  return entry
}

/** Renderer catalog deliberately omits native base directories and hidden skills. */
function skillCatalog(snapshot: SkillSnapshot): SkillCatalog {
  const catalog = skillSettingsCatalog(snapshot)
  return { ...catalog, skills: catalog.skills.filter(({ userInvocable }) => userInvocable) }
}

/** Browsing includes model-only skills without exposing filesystem access. */
function skillSettingsCatalog(snapshot: SkillSnapshot): SkillCatalog {
  return {
    skills: snapshot.skills.map(toCatalogEntry),
    diagnostics: snapshot.diagnostics.map(({ path, source, message }) => ({
      path,
      source,
      message: `Skill discovery notice for this entry: ${message} Review the reported issue, then refresh the catalog.`
    }))
  }
}

export { buildL0SkillDomainMap, skillCatalog, skillSettingsCatalog }
export type { SkillL0DomainCluster, SkillL0DomainMap }
