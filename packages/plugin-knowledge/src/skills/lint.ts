import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  type SkillCollision,
  type SkillLintWarning
} from '@mico/protocol'
import { splitNegativeClauses, tokenizeDocument } from '@mico/coding-agent/primitives'
import type { ParsedSkillDocument } from './document'

const RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH = 512
const MAX_SKILL_BODY_LINES = 500
const DEFAULT_SKILL_COLLISION_THRESHOLD = 0.45

const USE_WHEN_PATTERN =
  /(?:\b(?:use\s+(?:when|for|this|to)|when\s+(?:the\s+user|asked|working|building|fixing|reviewing|debugging|writing|deploying|migrating|editing|creating|updating|running)|apply\s+(?:when|for)|for\s+(?:reviewing|building|debugging|fixing|writing|testing|deploying|migrating|checking|designing|auditing|handling|managing)|trigger(?:ed)?\s+(?:when|by|on)|before\s+\w+|after\s+\w+)\b|适用(?:于)?|用于|当.+?时|在.+?时)/i

const VERIFICATION_DIRECTIVE_PATTERN =
  /\b(?:must\s+(?:verify|check|confirm|validate|run\s+all|re-?verify|double-?check)|always\s+(?:verify|check|confirm|validate|run\s+all|re-?run)|double-?check|re-?verify|verify\s+(?:every|all|each)|confirm\s+(?:every|all|each)|ensure\s+all\s+tests\s+pass)\b/gi

const VERIFICATION_HEADING_PATTERN =
  /^#{1,4}\s+.*(?:verification|checklist|validation|pre-?flight|quality\s+gate|before\s+finishing)/im

interface LintSkillOptions {
  readonly folderName?: string
  readonly rawDescriptionLength?: number
}

interface CollisionCandidate {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
}

function countChecklistBulletsUnderVerification(body: string): number {
  const match = VERIFICATION_HEADING_PATTERN.exec(body)
  if (!match) return 0
  const afterHeading = body.slice(match.index + match[0].length)
  const lines = afterHeading.split(/\r?\n/)
  let bullets = 0
  for (const line of lines) {
    if (/^#{1,4}\s+/.test(line)) break
    if (/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?\S/.test(line)) bullets += 1
  }
  return bullets
}

/**
 * 6-rule static skill quality linter:
 * 1. `name-matches-folder`
 * 2. `desc-max-length`
 * 3. `desc-has-use-when`
 * 4. `desc-has-negative-trigger`
 * 5. `body-max-lines` (<= 500 lines)
 * 6. `excessive-verification` (arXiv:2608.11888 over-verification guard)
 */
function lintSkillDocument(
  parsed: Pick<
    ParsedSkillDocument,
    | 'name'
    | 'description'
    | 'rawDescriptionLength'
    | 'whenToUse'
    | 'whenNotToUse'
    | 'excludes'
    | 'body'
    | 'bodyLines'
  >,
  options: LintSkillOptions = {}
): SkillLintWarning[] {
  const warnings: SkillLintWarning[] = []
  const rawLength = options.rawDescriptionLength ?? parsed.rawDescriptionLength

  if (options.folderName && options.folderName !== parsed.name) {
    warnings.push({
      rule: 'name-matches-folder',
      severity: 'warning',
      message: `Skill name "${parsed.name}" does not match folder name "${options.folderName}".`
    })
  }

  if (rawLength > MAX_SKILL_DESCRIPTION_LENGTH) {
    warnings.push({
      rule: 'desc-max-length',
      severity: 'error',
      message: `Description length (${rawLength}) exceeds the ${MAX_SKILL_DESCRIPTION_LENGTH}-character catalog limit.`
    })
  } else if (rawLength > RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH) {
    warnings.push({
      rule: 'desc-max-length',
      severity: 'warning',
      message: `Description length (${rawLength}) exceeds the recommended ${RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH} characters; keep trigger summaries concise.`
    })
  }

  const hasUseWhen = Boolean(parsed.whenToUse?.trim()) || USE_WHEN_PATTERN.test(parsed.description)
  if (!hasUseWhen) {
    warnings.push({
      rule: 'desc-has-use-when',
      severity: 'warning',
      message:
        'Description lacks an explicit "use when" applicability trigger; state when the skill should activate.'
    })
  }

  const split = splitNegativeClauses(parsed.description)
  const hasNegativeTrigger =
    split.negative.length > 0 ||
    Boolean(parsed.whenNotToUse?.trim()) ||
    Boolean(parsed.excludes && parsed.excludes.length > 0)
  if (!hasNegativeTrigger) {
    warnings.push({
      rule: 'desc-has-negative-trigger',
      severity: 'warning',
      message:
        'Description lacks a negative trigger ("Do not use for..." or excludes/when-not-to-use) to prevent false activation.'
    })
  }

  if (parsed.bodyLines > MAX_SKILL_BODY_LINES) {
    warnings.push({
      rule: 'body-max-lines',
      severity: 'error',
      message: `SKILL.md body has ${parsed.bodyLines} lines (limit ${MAX_SKILL_BODY_LINES}); move long reference material into references/.`
    })
  }

  const directiveMatches = parsed.body.match(VERIFICATION_DIRECTIVE_PATTERN) ?? []
  const checklistBullets = countChecklistBulletsUnderVerification(parsed.body)
  if (directiveMatches.length >= 4 || checklistBullets >= 6) {
    warnings.push({
      rule: 'excessive-verification',
      severity: 'warning',
      message:
        'Skill body contains an excessive verification checklist that can induce redundant re-checking; scope checks to modified behavior.'
    })
  }

  return warnings
}

function buildStrippedPositiveTermCounts(skill: CollisionCandidate): Map<string, number> {
  // Strip negative-trigger clauses FIRST (Anthropic-Cybersecurity-Skills) so
  // "Do not use for X, use sibling-Y instead" never falsely collides with sibling-Y.
  const positiveDesc = splitNegativeClauses(skill.description).positive
  const combined = [skill.name, positiveDesc, skill.whenToUse ?? ''].filter(Boolean).join(' ')
  const tokens = tokenizeDocument(combined)
  const counts = new Map<string, number>()
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  return counts
}

function buildTfIdfVectors(
  termMaps: readonly Map<string, number>[]
): Array<{ readonly weights: Map<string, number>; readonly norm: number }> {
  const n = termMaps.length
  const df = new Map<string, number>()
  for (const map of termMaps) {
    for (const term of map.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1)
    }
  }

  return termMaps.map((map) => {
    const weights = new Map<string, number>()
    let sumSq = 0
    for (const [term, tf] of map.entries()) {
      const idf = Math.log((n + 1) / ((df.get(term) ?? 0) + 1)) + 1
      const w = (1 + Math.log(tf)) * idf
      weights.set(term, w)
      sumSq += w * w
    }
    return { weights, norm: Math.sqrt(sumSq) }
  })
}

function cosineSimilarity(
  a: { readonly weights: Map<string, number>; readonly norm: number },
  b: { readonly weights: Map<string, number>; readonly norm: number }
): number {
  if (a.norm === 0 || b.norm === 0) return 0
  const [smaller, larger] =
    a.weights.size <= b.weights.size ? [a.weights, b.weights] : [b.weights, a.weights]
  let dot = 0
  for (const [term, wA] of smaller.entries()) {
    const wB = larger.get(term)
    if (wB !== undefined) dot += wA * wB
  }
  return dot / (a.norm * b.norm)
}

/**
 * Computes stripped-positive TF-IDF cosine collisions across a skill catalog.
 * Returns a map from `skill.id` to colliding peers with `similarity >= threshold`.
 */
function detectSkillCollisions(
  skills: readonly CollisionCandidate[],
  threshold = DEFAULT_SKILL_COLLISION_THRESHOLD
): Map<string, SkillCollision[]> {
  const result = new Map<string, SkillCollision[]>()
  if (skills.length < 2) return result

  const termMaps = skills.map(buildStrippedPositiveTermCounts)
  const vectors = buildTfIdfVectors(termMaps)

  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const similarity = cosineSimilarity(vectors[i], vectors[j])
      if (similarity < threshold) continue
      const rounded = Math.min(1, Math.round(similarity * 1000) / 1000)
      const left = skills[i]
      const right = skills[j]

      const leftList = result.get(left.id) ?? []
      leftList.push({ otherSkillId: right.id, otherSkillName: right.name, similarity: rounded })
      result.set(left.id, leftList)

      const rightList = result.get(right.id) ?? []
      rightList.push({ otherSkillId: left.id, otherSkillName: left.name, similarity: rounded })
      result.set(right.id, rightList)
    }
  }

  for (const list of result.values()) {
    list.sort((a, b) => b.similarity - a.similarity || a.otherSkillId.localeCompare(b.otherSkillId))
  }
  return result
}

/** Checks a proposed skill against an existing catalog for stripped-positive TF-IDF collisions. */
function checkSkillCollisionAgainstCatalog(
  candidate: CollisionCandidate,
  existing: readonly CollisionCandidate[],
  threshold = DEFAULT_SKILL_COLLISION_THRESHOLD
): SkillCollision[] {
  if (existing.length === 0) return []
  const filtered = existing.filter((item) => item.id !== candidate.id)
  if (filtered.length === 0) return []
  const all = [candidate, ...filtered]
  const detected = detectSkillCollisions(all, threshold)
  return detected.get(candidate.id) ?? []
}

export {
  DEFAULT_SKILL_COLLISION_THRESHOLD,
  MAX_SKILL_BODY_LINES,
  RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH,
  checkSkillCollisionAgainstCatalog,
  detectSkillCollisions,
  lintSkillDocument
}
export type { CollisionCandidate, LintSkillOptions }
