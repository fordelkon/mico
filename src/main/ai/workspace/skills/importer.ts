import { randomUUID } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  checkSkillCollisionAgainstCatalog,
  createSkillSnapshot,
  gradeSkillTrust,
  lintSkillDocument,
  MAX_SKILL_DOCUMENT_BYTES,
  parseSkillDocument
} from '@mico/coding-agent/knowledge'
import {
  type SkillCollision,
  type SkillLintWarning,
  type SkillTrustFinding,
  type SkillTrustGrade,
  unsafeKnowledgeReason
} from '@mico/protocol'
import { SkillNameSchema } from '@mico/protocol/schemas'
import type {
  SkillImportPreview,
  SkillValidateRequest,
  SkillValidationResult
} from '@shared/ipc/schemas/skill-settings'
import { isPathStrictlyInside } from '../paths'
import {
  deriveFallbackSkillName,
  isEnoentError,
  readBoundedUtf8File,
  readSkillResources,
  type SkillResource
} from './fs'

export type PendingSkillImport = {
  token: string
  projectId: string
  resources: SkillResource[]
}

const TRUST_SEVERITY_TO_GRADE = {
  caution: 'CAUTION',
  unsafe: 'UNSAFE',
  reject: 'REJECT'
} as const satisfies Record<'caution' | 'unsafe' | 'reject', SkillTrustGrade>

export function formatSkillValidationFailure(validation: SkillValidationResult): string {
  if (validation.parseError) return validation.parseError
  if (validation.safetyError) return validation.safetyError
  if (validation.trustGrade === 'REJECT') {
    const details = validation.trustFindings
      .filter((finding) => finding.severity === 'REJECT')
      .map((finding) => `${finding.rule}: ${finding.message}`)
      .join('; ')
    return details
      ? `Skill blocked by trust policy (REJECT): ${details}`
      : 'Skill blocked by trust policy (REJECT).'
  }
  const blockingLint = validation.lintWarnings.filter((warning) => warning.severity === 'error')
  if (blockingLint.length > 0) {
    return `Skill validation failed: ${blockingLint.map((w) => `[${w.rule}] ${w.message}`).join(' ')}`
  }
  return 'Skill failed validation.'
}

export async function validateWorkspaceSkill(
  request: SkillValidateRequest,
  rootPath: string,
  userHome: string,
  options: { readonly requireExactName?: boolean } = {}
): Promise<SkillValidationResult> {
  const trimmedName = request.name.trim()
  const content = request.content

  const trust = gradeSkillTrust(content)
  const trustFindings: SkillTrustFinding[] = trust.findings.slice(0, 32).map((finding) => ({
    rule: finding.rule.slice(0, 64),
    severity: TRUST_SEVERITY_TO_GRADE[finding.severity],
    message: finding.message.slice(0, 512)
  }))

  const rawSafetyError = unsafeKnowledgeReason([trimmedName, content])
  const safetyError = rawSafetyError ? rawSafetyError.slice(0, 512) : undefined

  let parseError: string | undefined
  let normalizedName: string | undefined
  let lintWarnings: SkillLintWarning[] = []
  let collisions: SkillCollision[] = []
  let bodyLines = content.length === 0 ? 0 : content.split(/\r?\n/).length

  const invalidRequestedName = options.requireExactName
    ? !SkillNameSchema.safeParse(request.name).success
    : trimmedName.length > 0 && !SkillNameSchema.safeParse(trimmedName).success

  if (options.requireExactName && invalidRequestedName) {
    parseError = 'Skill name must be 1-64 lowercase letters, digits, dots, underscores, or hyphens.'
  } else if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_DOCUMENT_BYTES) {
    parseError = `Skill text exceeds the ${Math.ceil(MAX_SKILL_DOCUMENT_BYTES / 1024)} KiB limit.`
  } else if (content.includes('\0')) {
    parseError = 'Skill text must not contain NUL bytes.'
  } else if (content.trim().length === 0) {
    parseError = 'SKILL.md content cannot be empty.'
  }

  if (!parseError) {
    try {
      const parsed = parseSkillDocument(content, trimmedName)
      bodyLines = parsed.bodyLines
      if (SkillNameSchema.safeParse(parsed.name).success) {
        normalizedName = parsed.name
      }
      const folderName = trimmedName || parsed.name
      lintWarnings = lintSkillDocument(parsed, { folderName })
        .slice(0, 64)
        .map((warning) => ({
          rule: warning.rule.slice(0, 64),
          severity: warning.severity,
          message: warning.message.slice(0, 512)
        }))

      const snapshot = await createSkillSnapshot(rootPath, userHome, undefined, { lazyBody: true })
      const existing = snapshot.skills
        .filter((skill) => skill.id !== request.excludeSkillId)
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse
        }))
      collisions = checkSkillCollisionAgainstCatalog(
        {
          id: `draft:${parsed.name}`,
          name: parsed.name,
          description: parsed.description,
          whenToUse: parsed.whenToUse
        },
        existing
      ).slice(0, 32)
    } catch (error) {
      parseError = (error instanceof Error ? error.message : 'Invalid SKILL.md format.').slice(
        0,
        512
      )
    }
  }

  if (!parseError && invalidRequestedName) {
    parseError = 'Skill name must be 1-64 lowercase letters, digits, dots, underscores, or hyphens.'
  }

  if (!parseError && normalizedName && trimmedName && normalizedName !== trimmedName) {
    parseError = 'Match the skill name to the name in the SKILL.md frontmatter.'
  }
  const hasBlockingLint = lintWarnings.some((warning) => warning.severity === 'error')
  const valid = !parseError && !safetyError && trust.grade !== 'REJECT' && !hasBlockingLint

  const result: SkillValidationResult = {
    valid,
    trustGrade: trust.grade,
    trustFindings,
    lintWarnings,
    collisions,
    bodyLines
  }
  if (normalizedName !== undefined) result.normalizedName = normalizedName
  if (parseError !== undefined) result.parseError = parseError
  if (safetyError !== undefined) result.safetyError = safetyError
  return result
}

export async function previewWorkspaceSkillImport(
  projectId: string,
  rootPath: string,
  userHome: string,
  sourcePath: string
): Promise<{ preview: SkillImportPreview; pendingImport?: PendingSkillImport }> {
  const canonicalSource = await realpath(sourcePath)
  const sourceStat = await stat(canonicalSource)

  let canonicalFile: string
  let rawFallbackName: string
  if (sourceStat.isDirectory()) {
    const candidateFile = join(canonicalSource, 'SKILL.md')
    try {
      canonicalFile = await realpath(candidateFile)
    } catch (error) {
      if (error instanceof Error && isEnoentError(error)) {
        throw new Error('Selected folder does not contain a SKILL.md file.')
      }
      throw error
    }
    if (!isPathStrictlyInside(canonicalSource, canonicalFile)) {
      throw new Error('SKILL.md inside the selected folder escapes the folder boundary.')
    }
    if ((await lstat(candidateFile)).isSymbolicLink()) {
      throw new Error('Select a folder containing a regular SKILL.md file instead of a link.')
    }
    rawFallbackName = basename(canonicalSource)
  } else if (sourceStat.isFile()) {
    if (!canonicalSource.toLowerCase().endsWith('.md')) {
      throw new Error('Select a skill folder containing SKILL.md or a Markdown (.md) file.')
    }
    canonicalFile = canonicalSource
    const fileBase = basename(canonicalSource)
    rawFallbackName =
      fileBase.toLowerCase() === 'skill.md'
        ? basename(dirname(canonicalSource))
        : fileBase.replace(/\.md$/i, '')
  } else {
    throw new Error('Selected path must be a regular Markdown file or skill directory.')
  }

  const content = await readBoundedUtf8File(canonicalFile, MAX_SKILL_DOCUMENT_BYTES)
  const derivedName = deriveFallbackSkillName(rawFallbackName)
  let name = derivedName
  let body = content
  try {
    const parsed = parseSkillDocument(content, derivedName)
    name = parsed.name
    body = parsed.body
  } catch {
    // Preserve derived name and full content so validateWorkspaceSkill surfaces the exact parse error.
  }

  const validation = await validateWorkspaceSkill({ projectId, name, content }, rootPath, userHome)
  const resources = sourceStat.isDirectory() ? await readSkillResources(canonicalSource) : []
  const preview: NonNullable<SkillImportPreview> = {
    name: validation.normalizedName ?? name,
    content,
    body,
    validation
  }
  if (resources.length) {
    const token = randomUUID()
    preview.importToken = token
    preview.resourceCount = resources.length
    return { preview, pendingImport: { token, projectId, resources } }
  }
  return { preview }
}
