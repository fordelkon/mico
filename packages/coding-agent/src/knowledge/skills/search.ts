import type { HybridBm25Document } from '../search/hybrid-bm25'
import type { SkillMetadata } from './types'

export function toSkillBm25Document(skill: SkillMetadata): HybridBm25Document<SkillMetadata> {
  return {
    item: skill,
    id: skill.id,
    name: skill.name,
    identifiers: [skill.domain, ...(skill.tags ?? [])],
    description: skill.description,
    whenToUse: skill.whenToUse,
    whenNotToUse: skill.whenNotToUse,
    excludes: skill.excludes
  }
}
