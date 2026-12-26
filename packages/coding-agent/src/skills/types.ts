import type {
  SkillCollision,
  SkillDocument,
  SkillLintWarning,
  SkillSource,
  SkillTrustFinding,
  SkillTrustGrade
} from '@mico/protocol'
import type { SkillFileStatIdentity } from './files'

interface SkillMetadata {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source: SkillSource
  readonly baseDirectory: string
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly trustGrade?: SkillTrustGrade
  readonly trustFindings?: readonly SkillTrustFinding[]
  readonly lintWarnings?: readonly SkillLintWarning[]
  readonly collisions?: readonly SkillCollision[]
  readonly bodyLines?: number
  readonly canonicalPath?: string
  readonly contentHash?: string
  readonly statIdentity?: SkillFileStatIdentity
}

interface SkillDiagnostic {
  readonly source: SkillSource
  readonly path: string
  readonly message: string
}

interface SkillSnapshot {
  readonly skills: readonly SkillMetadata[]
  readonly diagnostics: readonly SkillDiagnostic[]
  load(idOrName: string): Promise<string>
  loadForUser(id: string, selection?: { displayName: string }): Promise<string>
  readResource(idOrName: string, relativePath: string): Promise<string>
  readDocument(id: string): SkillDocument
  loadDocument?(id: string): Promise<SkillDocument>
  readSkillBody(idOrName: string): Promise<string>
}

type SkillTrustPolicy = 'reject-only' | 'block-unsafe' | 'safe-only'

interface SkillPreferences {
  readonly manualOnly?: boolean
  readonly suggestExtraction?: boolean
  readonly trustPolicy?: SkillTrustPolicy
  readonly disabledSources: readonly SkillSource[]
  readonly disabledSkills: readonly string[]
  readonly favorites?: readonly string[]
}

interface SkillSnapshotOptions {
  /** Skip retaining SKILL.md bodies in memory; load individual bodies lazily on demand. */
  readonly lazyBody?: boolean
  /** Bypass the cross-call stat-gate cache (forces fresh file reads). */
  readonly bypassCache?: boolean
}

interface DiscoveryDiagnostic extends SkillDiagnostic {
  readonly rejectedCanonicalDocument?: string
}

interface RegisteredSkill {
  readonly canonicalDocument: string
  readonly metadata: SkillMetadata
  readonly lexicalDirectory: string
  readonly bodyOffset: number
  readonly contentHash: string
  readonly statIdentity: SkillFileStatIdentity
  readonly document?: string
}

export type {
  DiscoveryDiagnostic,
  RegisteredSkill,
  SkillDiagnostic,
  SkillMetadata,
  SkillPreferences,
  SkillSnapshot,
  SkillSnapshotOptions,
  SkillTrustPolicy
}
