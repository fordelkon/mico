import type { SkillCatalog, SkillSource, SkillTrustGrade } from '@mico/coding-agent/contracts'
import type { SkillTrustPolicy, SkillWritableSource } from '@shared/ipc/schemas/skill-settings'

type Skill = SkillCatalog['skills'][number]

const SKILL_SOURCES: readonly SkillSource[] = [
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
]

const WORKSPACE_SOURCES: readonly SkillSource[] = SKILL_SOURCES.filter((item) =>
  item.startsWith('project-')
)
const USER_SOURCES: readonly SkillSource[] = SKILL_SOURCES.filter(
  (item) => !item.startsWith('project-')
)

const sourceLabels = {
  'project-agents': 'Workspace (.agents)',
  'project-claude': 'Workspace (.claude)',
  'project-gemini': 'Workspace (.gemini)',
  'project-cursor': 'Workspace (.cursor)',
  'project-github': 'Workspace (.github)',
  'project-skills': 'Workspace (skills)',
  'user-agents': 'User (.agents)',
  'user-claude': 'User (.claude)',
  'user-config-agents': 'User (.config/agents)',
  'user-codex': 'User (.codex)',
  'user-cursor': 'User (.cursor)',
  'user-gemini': 'User (.gemini)'
} satisfies Record<SkillSource, string>

const sourceShortLabels = {
  'project-agents': 'Project .agents',
  'project-claude': 'Project .claude',
  'project-gemini': 'Project .gemini',
  'project-cursor': 'Project .cursor',
  'project-github': 'Project .github',
  'project-skills': 'Project skills',
  'user-agents': 'User .agents',
  'user-claude': 'Claude Code',
  'user-config-agents': 'Config .agents',
  'user-codex': 'Codex CLI',
  'user-cursor': 'User Cursor',
  'user-gemini': 'User Gemini'
} satisfies Record<SkillSource, string>

const sourceDisplayPaths = {
  'project-agents': '.agents/skills',
  'project-claude': '.claude/skills',
  'project-gemini': '.gemini/skills',
  'project-cursor': '.cursor/skills',
  'project-github': '.github/skills',
  'project-skills': 'skills',
  'user-agents': '~/.agents/skills',
  'user-claude': '~/.claude/skills',
  'user-config-agents': '~/.config/agents/skills',
  'user-codex': '~/.codex/skills',
  'user-cursor': '~/.cursor/skills',
  'user-gemini': '~/.gemini/skills'
} satisfies Record<SkillSource, string>

const EXCEPTION_TRUST_BADGE = {
  CAUTION: { label: 'Caution', variant: 'warning' },
  UNSAFE: { label: 'Unsafe', variant: 'destructive' },
  REJECT: { label: 'Reject', variant: 'destructive' }
} as const satisfies Record<
  Exclude<SkillTrustGrade, 'SAFE'>,
  { label: string; variant: 'warning' | 'destructive' }
>

function isWritableSource(source: SkillSource): source is SkillWritableSource {
  return source === 'project-agents' || source === 'user-agents'
}

function isBlockedByTrustPolicy(
  grade: SkillTrustGrade | undefined,
  policy: SkillTrustPolicy
): boolean {
  if (!grade) return false
  if (grade === 'REJECT') return true
  if (policy === 'block-unsafe' && grade === 'UNSAFE') return true
  if (policy === 'safe-only' && grade !== 'SAFE') return true
  return false
}

function skillNeedsReview(skill: Skill): boolean {
  return (
    (skill.lintWarnings?.length ?? 0) > 0 ||
    (skill.collisions?.length ?? 0) > 0 ||
    (skill.trustGrade !== undefined && skill.trustGrade !== 'SAFE')
  )
}

function loadError(message: string, subject: string): string {
  const detail = message ? ` ${message}` : ''
  return `${subject} could not be loaded.${detail} Retry, or refresh the catalog if the files have changed.`
}

function slugifySkillName(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 64)
}

interface SkillFormDraft {
  name: string
  source: SkillWritableSource
  description: string
  domain: string
  tags: string
  whenToUse: string
  whenNotToUse: string
  excludes: string
  userInvocable: boolean
  disableModelInvocation: boolean
  body: string
}

function createEmptySkillFormDraft(source: SkillWritableSource = 'project-agents'): SkillFormDraft {
  return {
    name: '',
    source,
    description: '',
    domain: '',
    tags: '',
    whenToUse: '',
    whenNotToUse: '',
    excludes: '',
    userInvocable: true,
    disableModelInvocation: false,
    body: ''
  }
}

const PLAIN_YAML_SCALAR_RE = /^[A-Za-z0-9][A-Za-z0-9 _./()-]*$/

function formatYamlScalar(value: string): string {
  if (
    value.length > 0 &&
    !value.includes(': ') &&
    !value.endsWith(':') &&
    !value.includes('#') &&
    !/^(?:true|false|null|yes|no|on|off|~|\d+(?:\.\d+)?)$/i.test(value) &&
    PLAIN_YAML_SCALAR_RE.test(value)
  ) {
    return value
  }
  return JSON.stringify(value)
}

function parseListInput(raw: string, lowercase = false): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[,\n]/)) {
    const cleaned = lowercase ? part.trim().toLowerCase() : part.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

function serializeSkillFormToMarkdown(draft: SkillFormDraft): string {
  const lines: string[] = ['---']
  lines.push(`name: ${formatYamlScalar(draft.name.trim())}`)
  lines.push(`description: ${formatYamlScalar(draft.description.trim())}`)

  const domain = draft.domain.trim().toLowerCase()
  if (domain) {
    lines.push(`domain: ${formatYamlScalar(domain)}`)
  }

  const tags = parseListInput(draft.tags, true)
  if (tags.length > 0) {
    lines.push('tags:')
    for (const tag of tags) {
      lines.push(`  - ${formatYamlScalar(tag)}`)
    }
  }

  const whenToUse = draft.whenToUse.trim()
  if (whenToUse) {
    lines.push(`when-to-use: ${formatYamlScalar(whenToUse)}`)
  }

  const whenNotToUse = draft.whenNotToUse.trim()
  if (whenNotToUse) {
    lines.push(`when-not-to-use: ${formatYamlScalar(whenNotToUse)}`)
  }

  const excludes = parseListInput(draft.excludes)
  if (excludes.length > 0) {
    lines.push('excludes:')
    for (const item of excludes) {
      lines.push(`  - ${formatYamlScalar(item)}`)
    }
  }

  if (!draft.userInvocable) {
    lines.push('user-invocable: false')
  }
  if (draft.disableModelInvocation) {
    lines.push('disable-model-invocation: true')
  }

  lines.push('---')
  const normalizedBody = draft.body.replace(/\r\n/g, '\n')
  return normalizedBody.length > 0
    ? `${lines.join('\n')}\n${normalizedBody}`
    : `${lines.join('\n')}\n`
}

const yamlFields = {
  name: 'name',
  description: 'description',
  domain: 'domain',
  tags: 'tags',
  excludes: 'excludes',
  whenToUse: 'when-to-use',
  whenNotToUse: 'when-not-to-use',
  userInvocable: 'user-invocable',
  disableModelInvocation: 'disable-model-invocation'
} satisfies Record<Exclude<keyof SkillFormDraft, 'source' | 'body'>, string>

/** Preserve unedited YAML verbatim, including extensions, comments, and invocation restrictions. */
function updateSkillMarkdownField(
  content: string,
  draft: SkillFormDraft,
  field: keyof SkillFormDraft
): string {
  if (field === 'source') return content
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) return serializeSkillFormToMarkdown(draft)
  if (field === 'body') return match[0] + (match[0].endsWith('\n') ? '' : '\n') + draft.body

  const yamlKey = yamlFields[field]
  const lines = match[1].split(/\r?\n/)
  const isField = (line: string): boolean =>
    line.startsWith(yamlKey + ':') ||
    ((field === 'whenToUse' || field === 'whenNotToUse') && line.startsWith(field + ':'))
  const nextLines = serializeSkillFormToMarkdown({ ...draft, body: '' }).split('\n')
  const start = nextLines.findIndex(isField)
  const replacement: string[] = []
  if (start >= 0) {
    replacement.push(nextLines[start])
    for (let i = start + 1; i < nextLines.length && /^\s/.test(nextLines[i]); i += 1) {
      replacement.push(nextLines[i])
    }
  }
  const index = lines.findIndex(isField)
  if (index >= 0) {
    let end = index + 1
    while (end < lines.length && /^\s/.test(lines[end])) end += 1
    lines.splice(index, end - index, ...replacement)
  } else {
    lines.push(...replacement)
  }
  const newline = content.startsWith('---\r\n') ? '\r\n' : '\n'
  return (
    ['---', ...lines, '---'].join(newline) +
    (match[0].endsWith('\n') ? newline : '') +
    content.slice(match[0].length)
  )
}

function decodeYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_match, code: string) => {
        if (code.startsWith('u')) return String.fromCharCode(Number.parseInt(code.slice(1), 16))
        switch (code) {
          case 'n':
            return '\n'
          case 'r':
            return '\r'
          case 't':
            return '\t'
          case 'b':
            return '\b'
          case 'f':
            return '\f'
          default:
            return code
        }
      })
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  return trimmed
}

function parseInlineYamlList(raw: string): string[] | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return []
  return inner
    .split(',')
    .map((entry) => decodeYamlScalar(entry))
    .filter(Boolean)
}

function parseMarkdownToSkillForm(
  content: string,
  fallbackName: string,
  source: SkillWritableSource
): SkillFormDraft | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) {
    if (/^---\r?\n/.test(content)) return null
    const firstLine = content.split(/\r?\n/).find((line) => line.trim()) ?? ''
    return {
      ...createEmptySkillFormDraft(source),
      name: fallbackName,
      description: firstLine.trim(),
      body: content
    }
  }

  const frontmatter = match[1]
  const body = content.slice(match[0].length)
  const fields = new Map<string, string | string[]>()
  const lines = frontmatter.split(/\r?\n/)

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    index += 1
    if (!line.trim() || /^\s*#/.test(line)) continue
    const keyMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!keyMatch) return null
    const key = keyMatch[1]
    const rest = keyMatch[2].trim()

    if (rest === '' || rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const blockLines: string[] = []
      const listItems: string[] = []
      let isBlockList = false
      while (index < lines.length && (/^\s+/.test(lines[index]) || lines[index].trim() === '')) {
        const sub = lines[index]
        index += 1
        const listMatch = /^\s*-\s+(.*)$/.exec(sub)
        if (rest === '' && listMatch) {
          isBlockList = true
          listItems.push(decodeYamlScalar(listMatch[1]))
        } else {
          blockLines.push(sub.replace(/^\s{1,2}/, ''))
        }
      }
      if (isBlockList) {
        fields.set(key, listItems.filter(Boolean))
      } else if (rest === '>' || rest === '>-') {
        fields.set(
          key,
          blockLines
            .map((entry) => entry.trim())
            .filter(Boolean)
            .join(' ')
        )
      } else {
        fields.set(key, blockLines.join('\n').trim())
      }
      continue
    }

    const inlineList = parseInlineYamlList(rest)
    if (inlineList !== null) {
      fields.set(key, inlineList)
    } else {
      fields.set(key, decodeYamlScalar(rest))
    }
  }

  const readString = (key: string): string => {
    const val = fields.get(key)
    if (Array.isArray(val)) return val.join('; ')
    return val ?? ''
  }
  const readList = (key: string): string => {
    const val = fields.get(key)
    if (Array.isArray(val)) return val.join(', ')
    return val ?? ''
  }
  const readBool = (key: string, defaultValue: boolean): boolean => {
    const val = fields.get(key)
    if (val === 'true') return true
    if (val === 'false') return false
    return defaultValue
  }

  return {
    name: readString('name') || fallbackName,
    source,
    description: readString('description'),
    domain: readString('domain'),
    tags: readList('tags'),
    whenToUse: readString('when-to-use') || readString('whenToUse'),
    whenNotToUse: readString('when-not-to-use') || readString('whenNotToUse'),
    excludes: readList('excludes'),
    userInvocable: readBool('user-invocable', true),
    disableModelInvocation: readBool('disable-model-invocation', false),
    body
  }
}

export {
  createEmptySkillFormDraft,
  EXCEPTION_TRUST_BADGE,
  isBlockedByTrustPolicy,
  isWritableSource,
  loadError,
  parseMarkdownToSkillForm,
  serializeSkillFormToMarkdown,
  updateSkillMarkdownField,
  SKILL_SOURCES,
  skillNeedsReview,
  slugifySkillName,
  sourceDisplayPaths,
  sourceLabels,
  sourceShortLabels,
  USER_SOURCES,
  WORKSPACE_SOURCES,
  type Skill,
  type SkillFormDraft
}
