const SKILL_SOURCES = [
  'project-agents',
  'project-claude',
  'project-gemini',
  'project-cursor',
  'project-github',
  'project-skills',
  'user-agents',
  'user-claude',
  'user-config-agents',
  'user-codex',
  'user-cursor',
  'user-gemini'
] as const

/** Recognized project-relative skill roots in canonical shadow-precedence order (POSIX paths). */
const PROJECT_SKILL_ROOT_SPECS = [
  { source: 'project-agents', directory: '.agents/skills' },
  { source: 'project-claude', directory: '.claude/skills' },
  { source: 'project-gemini', directory: '.gemini/skills' },
  { source: 'project-cursor', directory: '.cursor/skills' },
  { source: 'project-github', directory: '.github/skills' },
  { source: 'project-skills', directory: 'skills' }
] as const

const MAX_SKILL_DESCRIPTION_LENGTH = 1024

const SKILL_TRUST_GRADES = ['SAFE', 'CAUTION', 'UNSAFE', 'REJECT'] as const
const SKILL_LINT_SEVERITIES = ['warning', 'error'] as const

type SkillSource = (typeof SKILL_SOURCES)[number]
type SkillTrustGrade = (typeof SKILL_TRUST_GRADES)[number]
type SkillLintSeverity = (typeof SKILL_LINT_SEVERITIES)[number]

type ChatSkillInvocationPart = {
  type: 'data-skill-invocation'
  data: {
    skillId: string
    name: string
    arguments: string
  }
}

type SkillCatalogRequest = {
  projectId?: string
}

type SkillDocumentRequest = {
  projectId: string
  skillId: string
}

type SkillDocument = {
  content: string
  body: string
}

type SkillTrustFinding = {
  rule: string
  severity: SkillTrustGrade
  message: string
}

type SkillLintWarning = {
  rule: string
  severity: SkillLintSeverity
  message: string
}

type SkillCollision = {
  otherSkillId: string
  otherSkillName: string
  similarity: number
}

type SkillCatalogEntry = {
  id: string
  name: string
  description: string
  source: SkillSource
  userInvocable: boolean
  disableModelInvocation: boolean
  whenToUse?: string
  whenNotToUse?: string
  excludes?: string[]
  domain?: string
  tags?: string[]
  trustGrade?: SkillTrustGrade
  trustFindings?: SkillTrustFinding[]
  lintWarnings?: SkillLintWarning[]
  collisions?: SkillCollision[]
  bodyLines?: number
}

type SkillCatalogDiagnostic = {
  path: string
  message: string
  source: SkillSource
}

type SkillCatalog = {
  skills: SkillCatalogEntry[]
  diagnostics: SkillCatalogDiagnostic[]
}

export type {
  ChatSkillInvocationPart,
  SkillCatalog,
  SkillCatalogDiagnostic,
  SkillCatalogEntry,
  SkillCatalogRequest,
  SkillCollision,
  SkillDocument,
  SkillDocumentRequest,
  SkillLintSeverity,
  SkillLintWarning,
  SkillSource,
  SkillTrustFinding,
  SkillTrustGrade
}
export {
  MAX_SKILL_DESCRIPTION_LENGTH,
  PROJECT_SKILL_ROOT_SPECS,
  SKILL_LINT_SEVERITIES,
  SKILL_SOURCES,
  SKILL_TRUST_GRADES
}
