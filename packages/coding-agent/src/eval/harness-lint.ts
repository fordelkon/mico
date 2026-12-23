import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import * as z from 'zod'
import { parseSkillDocument } from '../skills/document'
import { lintSkillDocument } from '../skills/lint'
import { gradeSkillTrust } from '../skills/trust'

type HarnessLintSeverity = 'error' | 'warning' | 'note'
type HarnessLintCategory = 'instructions' | 'settings' | 'hooks' | 'skills'
type HarnessLintCategoryStatus = 'scored' | 'not_run'

type HarnessLintRuleId =
  | 'HL001-hidden-unicode'
  | 'HL002-wildcard-permission'
  | 'HL003-hook-bypass'
  | 'HL004-broken-local-link'
  | 'HL005-missing-verification-gate'
  | 'HL006-instruction-bloat'
  | 'HL007-skill-lint-violation'
  | 'HL008-skill-trust-reject'

interface HarnessLintFinding {
  readonly ruleId: HarnessLintRuleId
  readonly category: HarnessLintCategory
  readonly severity: HarnessLintSeverity
  readonly filePath: string
  readonly line: number
  readonly column?: number
  readonly message: string
  /** Deterministic SHA-256 hex digest of `${ruleId}|${filePath}|${line}`. */
  readonly fingerprint: string
}

/**
 * Per-category quality summary.
 * Strictly separates `not_run` (`score: null`) from a failing `0` score (`status: 'scored'`).
 */
interface HarnessLintCategoryScore {
  readonly category: HarnessLintCategory
  readonly status: HarnessLintCategoryStatus
  readonly score: number | null
  readonly filesScanned: number
  readonly errorCount: number
  readonly warningCount: number
  readonly noteCount: number
}

interface HarnessLintReport {
  readonly workspaceDir: string
  readonly status: HarnessLintCategoryStatus
  readonly score: number | null
  readonly scannedFiles: readonly string[]
  readonly errorCount: number
  readonly warningCount: number
  readonly noteCount: number
  readonly categories: readonly HarnessLintCategoryScore[]
  readonly findings: readonly HarnessLintFinding[]
}

type SarifLevel = 'error' | 'warning' | 'note'

interface SarifReportingDescriptor {
  readonly id: HarnessLintRuleId
  readonly name: string
  readonly shortDescription: { readonly text: string }
  readonly defaultConfiguration: { readonly level: SarifLevel }
  readonly properties?: { readonly category: HarnessLintCategory }
}

interface SarifRegion {
  readonly startLine: number
  readonly startColumn?: number
}

interface SarifPhysicalLocation {
  readonly artifactLocation: { readonly uri: string }
  readonly region: SarifRegion
}

interface SarifLocation {
  readonly physicalLocation: SarifPhysicalLocation
}

interface SarifResult {
  readonly ruleId: HarnessLintRuleId
  readonly level: SarifLevel
  readonly message: { readonly text: string }
  readonly locations: readonly SarifLocation[]
  readonly partialFingerprints: {
    readonly primaryLocationLineHash: string
  }
}

interface SarifRun {
  readonly tool: {
    readonly driver: {
      readonly name: string
      readonly version: string
      readonly informationUri: string
      readonly rules: readonly SarifReportingDescriptor[]
    }
  }
  readonly results: readonly SarifResult[]
}

interface SarifLog {
  readonly $schema: 'https://json.schemastore.org/sarif-2.1.0.json'
  readonly version: '2.1.0'
  readonly runs: readonly SarifRun[]
}

interface DiscoveredTarget {
  readonly absPath: string
  readonly relPath: string
  readonly category: HarnessLintCategory
}

interface MutableFinding {
  ruleId: HarnessLintRuleId
  category: HarnessLintCategory
  severity: HarnessLintSeverity
  filePath: string
  line: number
  column?: number
  message: string
  fingerprint: string
}

const INSTRUCTION_BLOAT_LIMIT_BYTES = 32 * 1024
const SCORE_PENALTY_ERROR = 25
const SCORE_PENALTY_WARNING = 10
const SCORE_PENALTY_NOTE = 2

const HARNESS_CATEGORIES: readonly HarnessLintCategory[] = [
  'instructions',
  'settings',
  'hooks',
  'skills'
]

const RULE_CATALOG: readonly SarifReportingDescriptor[] = [
  {
    id: 'HL001-hidden-unicode',
    name: 'HiddenUnicodeControl',
    shortDescription: {
      text: 'Detects zero-width characters (U+200B..U+200F, non-BOM U+FEFF) and Unicode bidirectional control characters (Trojan Source / hidden prompt injection).'
    },
    defaultConfiguration: { level: 'error' },
    properties: { category: 'instructions' }
  },
  {
    id: 'HL002-wildcard-permission',
    name: 'WildcardPermission',
    shortDescription: {
      text: 'Detects dangerous wildcard allow entries ("Bash(*)", "*") or permission bypass modes in settings and hooks.'
    },
    defaultConfiguration: { level: 'error' },
    properties: { category: 'settings' }
  },
  {
    id: 'HL003-hook-bypass',
    name: 'HookOrTlsBypass',
    shortDescription: {
      text: 'Detects hook or TLS security bypass directives (--no-verify, HUSKY=0, NODE_TLS_REJECT_UNAUTHORIZED=0).'
    },
    defaultConfiguration: { level: 'error' },
    properties: { category: 'hooks' }
  },
  {
    id: 'HL004-broken-local-link',
    name: 'BrokenLocalMarkdownLink',
    shortDescription: {
      text: 'Detects relative Markdown links in AGENTS.md or CLAUDE.md whose target file does not exist.'
    },
    defaultConfiguration: { level: 'warning' },
    properties: { category: 'instructions' }
  },
  {
    id: 'HL005-missing-verification-gate',
    name: 'MissingVerificationGate',
    shortDescription: {
      text: 'Checks that AGENTS.md declares at least one executable verification or test command.'
    },
    defaultConfiguration: { level: 'warning' },
    properties: { category: 'instructions' }
  },
  {
    id: 'HL006-instruction-bloat',
    name: 'InstructionFileBloat',
    shortDescription: {
      text: 'Flags root AGENTS.md or CLAUDE.md files exceeding the 32 KiB instruction budget.'
    },
    defaultConfiguration: { level: 'warning' },
    properties: { category: 'instructions' }
  },
  {
    id: 'HL007-skill-lint-violation',
    name: 'SkillStaticLintViolation',
    shortDescription: {
      text: 'Reports static skill quality issues detected by lintSkillDocument across workspace SKILL.md files.'
    },
    defaultConfiguration: { level: 'warning' },
    properties: { category: 'skills' }
  },
  {
    id: 'HL008-skill-trust-reject',
    name: 'SkillTrustViolation',
    shortDescription: {
      text: 'Reports REJECT (error) and UNSAFE (warning) security trust grades from gradeSkillTrust across workspace SKILL.md files.'
    },
    defaultConfiguration: { level: 'error' },
    properties: { category: 'skills' }
  }
]

const HookActionSchema = z.object({
  type: z.string().optional(),
  command: z.string().optional()
})

const HookEntrySchema = z.object({
  matcher: z.string().optional(),
  hooks: z.array(HookActionSchema).optional()
})

const ClaudeSettingsSchema = z.object({
  permissions: z
    .object({
      allow: z.array(z.string()).optional(),
      defaultMode: z.string().optional()
    })
    .optional(),
  allow: z.array(z.string()).optional(),
  permissionMode: z.string().optional(),
  defaultMode: z.string().optional(),
  hooks: z.record(z.string(), z.array(HookEntrySchema)).optional()
})

const DANGEROUS_WILDCARD_ALLOW_PATTERNS: readonly RegExp[] = [
  /^\*+$/,
  /^(?:Bash|Shell|Exec|Write|Edit|MultiEdit|Read|WebFetch|MCP)\s*\(\s*\*+(?::\*+)?\s*\)$/i,
  /^mcp__\*+$/i
]

const HOOK_BYPASS_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  {
    label: '--no-verify',
    regex: /(?:^|[\s"'`(=])(--no-verify)(?=$|[\s"'`),;])/
  },
  {
    label: 'HUSKY=0',
    regex: /\b(HUSKY\s*=\s*0|HUSKY_SKIP_HOOKS\s*=\s*1)\b/
  },
  {
    label: 'NODE_TLS_REJECT_UNAUTHORIZED=0',
    regex: /\b(NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0)\b/
  }
]

const DANGEROUS_HOOK_PERMISSION_PATTERNS: readonly {
  readonly label: string
  readonly regex: RegExp
}[] = [
  {
    label: '--dangerously-skip-permissions',
    regex: /(?:^|[\s"'`(=])(--dangerously-skip-permissions)(?=$|[\s"'`),;])/
  },
  {
    label: 'permissionMode: "bypassPermissions"',
    regex: /\b(?:permissionMode|defaultMode)\s*[:=]\s*["']bypassPermissions["']/
  },
  {
    label: 'Bash(*)',
    regex: /["']Bash\(\*(?::\*)?\)["']/i
  }
]

const VERIFICATION_COMMAND_PATTERN =
  /\b(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test(?::[\w-]+)?|verify(?::[\w-]+)?|check(?::[\w-]+)?|typecheck|lint)|node\s+--test|pytest|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|check|clippy)|go\s+test|vitest|jest|mocha|playwright\s+test|make\s+(?:test|check|verify)|dotnet\s+test|mvn\s+test|gradle\s+test|rspec|phpunit)\b/i

const MARKDOWN_LINK_PATTERN = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g
const EXTERNAL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function normalizePosixPath(filePath: string): string {
  return filePath.split(sep).join('/').replaceAll('\\', '/')
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && rel !== '..')
}

function computeHarnessLintFingerprint(
  ruleId: HarnessLintRuleId,
  filePath: string,
  line: number
): string {
  return createHash('sha256').update(`${ruleId}|${filePath}|${line}`, 'utf8').digest('hex')
}

function createFinding(input: {
  readonly ruleId: HarnessLintRuleId
  readonly category: HarnessLintCategory
  readonly severity: HarnessLintSeverity
  readonly filePath: string
  readonly line: number
  readonly column?: number
  readonly message: string
}): HarnessLintFinding {
  const normalizedPath = normalizePosixPath(input.filePath)
  const line = Math.max(1, Math.floor(input.line))
  const finding: MutableFinding = {
    ruleId: input.ruleId,
    category: input.category,
    severity: input.severity,
    filePath: normalizedPath,
    line,
    message: input.message,
    fingerprint: computeHarnessLintFingerprint(input.ruleId, normalizedPath, line)
  }
  if (input.column !== undefined && input.column >= 1) {
    finding.column = Math.floor(input.column)
  }
  return Object.freeze(finding)
}

function sortFindingsDeterministically(
  findings: readonly HarnessLintFinding[]
): HarnessLintFinding[] {
  return [...findings].sort(
    (a, b) =>
      compareCodeUnits(a.ruleId, b.ruleId) ||
      compareCodeUnits(a.filePath, b.filePath) ||
      a.line - b.line ||
      (a.column ?? 0) - (b.column ?? 0) ||
      compareCodeUnits(a.message, b.message) ||
      compareCodeUnits(a.fingerprint, b.fingerprint)
  )
}

function isHiddenUnicodeCodeUnit(code: number, absoluteOffset: number): boolean {
  if (code >= 0x200b && code <= 0x200f) return true
  if (code === 0xfeff && absoluteOffset > 0) return true
  if (code >= 0x202a && code <= 0x202e) return true
  if (code >= 0x2066 && code <= 0x2069) return true
  return false
}

function formatCodePoint(code: number): string {
  return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
}

function scanHiddenUnicode(
  content: string,
  filePath: string,
  category: HarnessLintCategory
): HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  let line = 1
  let column = 0
  let lineFirstColumn: number | undefined
  const lineCodes = new Set<string>()

  const flushLine = (targetLine: number): void => {
    if (lineCodes.size === 0) return
    const codeList = [...lineCodes].sort(compareCodeUnits).join(', ')
    findings.push(
      createFinding({
        ruleId: 'HL001-hidden-unicode',
        category,
        severity: 'error',
        filePath,
        line: targetLine,
        column: lineFirstColumn,
        message: `Hidden zero-width or bidirectional Unicode control character(s) detected: ${codeList}.`
      })
    )
    lineCodes.clear()
    lineFirstColumn = undefined
  }

  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i)
    if (code === 0x0a) {
      flushLine(line)
      line += 1
      column = 0
      continue
    }
    column += 1
    if (isHiddenUnicodeCodeUnit(code, i)) {
      if (lineFirstColumn === undefined) lineFirstColumn = column
      lineCodes.add(formatCodePoint(code))
    }
  }
  flushLine(line)
  return findings
}

function scanHookBypass(
  content: string,
  filePath: string,
  category: HarnessLintCategory
): HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  const lines = content.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]
    for (const { label, regex } of HOOK_BYPASS_PATTERNS) {
      const match = regex.exec(lineText)
      if (!match) continue
      const token = match[1] ?? label
      const column = match.index + match[0].indexOf(token) + 1
      findings.push(
        createFinding({
          ruleId: 'HL003-hook-bypass',
          category,
          severity: 'error',
          filePath,
          line: idx + 1,
          column,
          message: `Security or hook verification bypass detected ("${label}").`
        })
      )
    }
  }
  return findings
}

function isDangerousWildcardAllowEntry(entry: string): boolean {
  const trimmed = entry.trim()
  return DANGEROUS_WILDCARD_ALLOW_PATTERNS.some((pattern) => pattern.test(trimmed))
}

function findTokenLine(lines: readonly string[], needle: string, startIndex = 0): number {
  for (let i = startIndex; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) return i + 1
  }
  for (let i = 0; i < Math.min(startIndex, lines.length); i += 1) {
    if (lines[i].includes(needle)) return i + 1
  }
  return 1
}

function scanSettingsWildcards(content: string, filePath: string): HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  const lines = content.split(/\r?\n/)
  let parsedRaw: ReturnType<typeof ClaudeSettingsSchema.safeParse> | undefined
  try {
    parsedRaw = ClaudeSettingsSchema.safeParse(JSON.parse(content))
  } catch {
    parsedRaw = undefined
  }

  if (parsedRaw?.success) {
    const settings = parsedRaw.data
    const allowLists: readonly string[] = [
      ...(settings.permissions?.allow ?? []),
      ...(settings.allow ?? [])
    ]
    let searchCursor = 0
    for (const entry of allowLists) {
      if (!isDangerousWildcardAllowEntry(entry)) continue
      const token = JSON.stringify(entry)
      const line = findTokenLine(lines, token, searchCursor)
      searchCursor = line
      findings.push(
        createFinding({
          ruleId: 'HL002-wildcard-permission',
          category: 'settings',
          severity: 'error',
          filePath,
          line,
          message: `Dangerous wildcard permission "${entry}" granted in allow list.`
        })
      )
    }

    const modeCandidates: readonly { readonly key: string; readonly value: string | undefined }[] =
      [
        { key: 'permissionMode', value: settings.permissionMode },
        { key: 'defaultMode', value: settings.defaultMode },
        { key: 'permissions.defaultMode', value: settings.permissions?.defaultMode }
      ]
    for (const candidate of modeCandidates) {
      if (candidate.value?.trim().toLowerCase() !== 'bypasspermissions') continue
      const line = findTokenLine(lines, 'bypassPermissions')
      findings.push(
        createFinding({
          ruleId: 'HL002-wildcard-permission',
          category: 'settings',
          severity: 'error',
          filePath,
          line,
          message: `Dangerous permission bypass configured via ${candidate.key}: "${candidate.value}".`
        })
      )
    }

    if (settings.hooks) {
      for (const entries of Object.values(settings.hooks)) {
        for (const entry of entries) {
          for (const action of entry.hooks ?? []) {
            if (!action.command) continue
            if (/--dangerously-skip-permissions\b/.test(action.command)) {
              const line = findTokenLine(lines, '--dangerously-skip-permissions')
              findings.push(
                createFinding({
                  ruleId: 'HL002-wildcard-permission',
                  category: 'settings',
                  severity: 'error',
                  filePath,
                  line,
                  message:
                    'Hook command invokes "--dangerously-skip-permissions", bypassing permission gates.'
                })
              )
            }
          }
        }
      }
    }
    return findings
  }

  // Fallback line scan when settings JSON is malformed so unsafe wildcards are still caught.
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]
    for (const { label, regex } of DANGEROUS_HOOK_PERMISSION_PATTERNS) {
      const match = regex.exec(lineText)
      if (!match) continue
      findings.push(
        createFinding({
          ruleId: 'HL002-wildcard-permission',
          category: 'settings',
          severity: 'error',
          filePath,
          line: idx + 1,
          column: match.index + 1,
          message: `Dangerous wildcard or permission bypass detected (${label}).`
        })
      )
    }
  }
  return findings
}

function scanHookWildcards(content: string, filePath: string): HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  const lines = content.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]
    for (const { label, regex } of DANGEROUS_HOOK_PERMISSION_PATTERNS) {
      const match = regex.exec(lineText)
      if (!match) continue
      findings.push(
        createFinding({
          ruleId: 'HL002-wildcard-permission',
          category: 'hooks',
          severity: 'error',
          filePath,
          line: idx + 1,
          column: match.index + 1,
          message: `Dangerous wildcard or permission bypass detected in hook (${label}).`
        })
      )
    }
  }
  return findings
}

function stripInlineCodeSpans(lineText: string): string {
  return lineText.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length))
}

function extractRelativeLinkTarget(rawDestination: string): string | undefined {
  let trimmed = rawDestination.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('<')) {
    const closing = trimmed.indexOf('>')
    if (closing > 1) {
      trimmed = trimmed.slice(1, closing).trim()
    }
  } else {
    const whitespaceIdx = trimmed.search(/\s/)
    if (whitespaceIdx !== -1) {
      trimmed = trimmed.slice(0, whitespaceIdx)
    }
  }
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return undefined
  if (EXTERNAL_SCHEME_PATTERN.test(trimmed)) return undefined
  const withoutFragment = trimmed.split('#')[0].split('?')[0]
  if (!withoutFragment) return undefined
  try {
    return decodeURIComponent(withoutFragment)
  } catch {
    return withoutFragment
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

async function scanBrokenLocalLinks(
  content: string,
  absFilePath: string,
  relFilePath: string
): Promise<HarnessLintFinding[]> {
  const findings: HarnessLintFinding[] = []
  const baseDir = dirname(absFilePath)
  const lines = content.split(/\r?\n/)
  let activeFence: string | undefined

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(lineText)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (activeFence === undefined) {
        activeFence = marker
      } else if (activeFence === marker) {
        activeFence = undefined
      }
      continue
    }
    if (activeFence !== undefined) continue

    const scrubbed = stripInlineCodeSpans(lineText)
    MARKDOWN_LINK_PATTERN.lastIndex = 0
    for (const match of scrubbed.matchAll(MARKDOWN_LINK_PATTERN)) {
      const rawDest = match[1]
      const target = extractRelativeLinkTarget(rawDest)
      if (!target) continue
      const resolvedTarget = resolve(baseDir, target)
      const exists = await pathExists(resolvedTarget)
      if (!exists) {
        const column = (match.index ?? 0) + 1
        findings.push(
          createFinding({
            ruleId: 'HL004-broken-local-link',
            category: 'instructions',
            severity: 'warning',
            filePath: relFilePath,
            line: idx + 1,
            column,
            message: `Relative Markdown link target "${target}" does not exist.`
          })
        )
      }
    }
  }
  return findings
}

function scanInstructionQuality(
  content: string,
  relFilePath: string
): readonly HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  const fileName = basename(relFilePath)
  const byteSize = Buffer.byteLength(content, 'utf8')

  if (fileName === 'AGENTS.md' && !VERIFICATION_COMMAND_PATTERN.test(content)) {
    findings.push(
      createFinding({
        ruleId: 'HL005-missing-verification-gate',
        category: 'instructions',
        severity: 'warning',
        filePath: relFilePath,
        line: 1,
        message:
          'AGENTS.md does not declare an executable verification or test command (e.g., pnpm test, npm test, pytest, cargo test, go test, node --test).'
      })
    )
  }

  if (byteSize > INSTRUCTION_BLOAT_LIMIT_BYTES) {
    findings.push(
      createFinding({
        ruleId: 'HL006-instruction-bloat',
        category: 'instructions',
        severity: 'warning',
        filePath: relFilePath,
        line: 1,
        message: `${fileName} is ${byteSize} bytes, exceeding the 32 KiB (${INSTRUCTION_BLOAT_LIMIT_BYTES} bytes) recommended instruction budget.`
      })
    )
  }

  return findings
}

function locateSkillWarningLine(
  lines: readonly string[],
  rule: string,
  bodyStartLine: number
): number {
  if (rule === 'name-matches-folder') {
    const idx = lines.findIndex((line) => /^\s*name\s*:/.test(line))
    return idx >= 0 ? idx + 1 : 1
  }
  if (rule.startsWith('desc-')) {
    const idx = lines.findIndex((line) => /^\s*description\s*:/.test(line))
    return idx >= 0 ? idx + 1 : 1
  }
  if (rule === 'body-max-lines' || rule === 'excessive-verification') {
    return bodyStartLine
  }
  return 1
}

function locateSkillTrustFindingLine(lines: readonly string[], rule: string): number {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineAssessment = gradeSkillTrust(lines[idx])
    if (lineAssessment.findings.some((finding) => finding.rule === rule)) {
      return idx + 1
    }
  }
  return 1
}

function scanSkillFile(
  content: string,
  absFilePath: string,
  relFilePath: string
): HarnessLintFinding[] {
  const findings: HarnessLintFinding[] = []
  const lines = content.split(/\r?\n/)
  const folderName = basename(dirname(absFilePath))

  try {
    const parsed = parseSkillDocument(content, folderName)
    const bodyStartLine =
      parsed.bodyOffset === 0 ? 1 : content.slice(0, parsed.bodyOffset).split(/\r?\n/).length
    const lintWarnings = lintSkillDocument(parsed, { folderName })
    for (const warning of lintWarnings) {
      const line = locateSkillWarningLine(lines, warning.rule, bodyStartLine)
      findings.push(
        createFinding({
          ruleId: 'HL007-skill-lint-violation',
          category: 'skills',
          severity: warning.severity,
          filePath: relFilePath,
          line,
          message: `[${warning.rule}] ${warning.message}`
        })
      )
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Failed to parse SKILL.md document.'
    findings.push(
      createFinding({
        ruleId: 'HL007-skill-lint-violation',
        category: 'skills',
        severity: 'error',
        filePath: relFilePath,
        line: 1,
        message: `[skill-parse] ${detail}`
      })
    )
  }

  const trust = gradeSkillTrust(content)
  for (const trustFinding of trust.findings) {
    if (trustFinding.severity !== 'reject' && trustFinding.severity !== 'unsafe') continue
    const line = locateSkillTrustFindingLine(lines, trustFinding.rule)
    const severity: HarnessLintSeverity = trustFinding.severity === 'reject' ? 'error' : 'warning'
    findings.push(
      createFinding({
        ruleId: 'HL008-skill-trust-reject',
        category: 'skills',
        severity,
        filePath: relFilePath,
        line,
        message: `[${trust.grade}:${trustFinding.rule}] ${trustFinding.message}`
      })
    )
  }

  return findings
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

async function collectFilesRecursively(
  dirPath: string,
  canonicalWorkspace: string
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return []
  }

  const sorted = [...entries].sort((a, b) => compareCodeUnits(a.name, b.name))
  const collected: string[] = []
  for (const entry of sorted) {
    const fullPath = join(dirPath, entry.name)
    let resolvedPath: string
    try {
      resolvedPath = await realpath(fullPath)
    } catch {
      continue
    }
    if (!isContainedPath(canonicalWorkspace, resolvedPath)) continue
    let info
    try {
      info = await stat(resolvedPath)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      const nested = await collectFilesRecursively(fullPath, canonicalWorkspace)
      collected.push(...nested)
    } else if (info.isFile()) {
      collected.push(fullPath)
    }
  }
  return collected
}

async function discoverSkillTargets(
  workspaceDir: string,
  canonicalWorkspace: string
): Promise<DiscoveredTarget[]> {
  const skillRoots = [
    join(workspaceDir, '.agents', 'skills'),
    join(workspaceDir, '.claude', 'skills')
  ]
  const seenCanonical = new Set<string>()
  const targets: DiscoveredTarget[] = []

  const tryRegisterSkillDir = async (skillDir: string): Promise<boolean> => {
    const skillDoc = join(skillDir, 'SKILL.md')
    let canonicalDoc: string
    try {
      canonicalDoc = await realpath(skillDoc)
    } catch {
      return false
    }
    if (!isContainedPath(canonicalWorkspace, canonicalDoc)) return false
    if (!(await isRegularFile(canonicalDoc))) return false
    if (seenCanonical.has(canonicalDoc)) return true
    seenCanonical.add(canonicalDoc)
    targets.push({
      absPath: skillDoc,
      relPath: normalizePosixPath(relative(workspaceDir, skillDoc)),
      category: 'skills'
    })
    return true
  }

  for (const rootDir of skillRoots) {
    let entries
    try {
      entries = await readdir(rootDir, { withFileTypes: true })
    } catch {
      continue
    }
    const candidates = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => compareCodeUnits(a.name, b.name))

    for (const entry of candidates) {
      const candidateDir = join(rootDir, entry.name)
      const registeredDirect = await tryRegisterSkillDir(candidateDir)
      if (registeredDirect) continue

      let canonicalCandidate: string
      try {
        canonicalCandidate = await realpath(candidateDir)
      } catch {
        continue
      }
      if (!isContainedPath(canonicalWorkspace, canonicalCandidate)) continue

      let childEntries
      try {
        childEntries = await readdir(candidateDir, { withFileTypes: true })
      } catch {
        continue
      }
      const nestedCandidates = childEntries
        .filter((child) => child.isDirectory() || child.isSymbolicLink())
        .sort((a, b) => compareCodeUnits(a.name, b.name))
      for (const child of nestedCandidates) {
        await tryRegisterSkillDir(join(candidateDir, child.name))
      }
    }
  }

  return targets
}

async function discoverTargets(workspaceDir: string): Promise<DiscoveredTarget[]> {
  const resolvedRoot = resolve(workspaceDir)
  let canonicalWorkspace: string
  try {
    canonicalWorkspace = await realpath(resolvedRoot)
  } catch {
    canonicalWorkspace = resolvedRoot
  }

  const targets: DiscoveredTarget[] = []

  for (const instructionFile of ['AGENTS.md', 'CLAUDE.md']) {
    const absPath = join(resolvedRoot, instructionFile)
    if (await isRegularFile(absPath)) {
      targets.push({
        absPath,
        relPath: instructionFile,
        category: 'instructions'
      })
    }
  }

  const settingsPath = join(resolvedRoot, '.claude', 'settings.json')
  if (await isRegularFile(settingsPath)) {
    targets.push({
      absPath: settingsPath,
      relPath: '.claude/settings.json',
      category: 'settings'
    })
  }

  const hooksDir = join(resolvedRoot, '.claude', 'hooks')
  const hookFiles = await collectFilesRecursively(hooksDir, canonicalWorkspace)
  for (const absPath of hookFiles) {
    targets.push({
      absPath,
      relPath: normalizePosixPath(relative(resolvedRoot, absPath)),
      category: 'hooks'
    })
  }

  const skillTargets = await discoverSkillTargets(resolvedRoot, canonicalWorkspace)
  targets.push(...skillTargets)

  return targets
}

function computeCategoryScore(
  category: HarnessLintCategory,
  filesScanned: number,
  findings: readonly HarnessLintFinding[]
): HarnessLintCategoryScore {
  let errorCount = 0
  let warningCount = 0
  let noteCount = 0
  for (const finding of findings) {
    if (finding.category !== category) continue
    if (finding.severity === 'error') errorCount += 1
    else if (finding.severity === 'warning') warningCount += 1
    else noteCount += 1
  }

  if (filesScanned === 0) {
    return Object.freeze({
      category,
      status: 'not_run',
      score: null,
      filesScanned: 0,
      errorCount: 0,
      warningCount: 0,
      noteCount: 0
    })
  }

  const penalty =
    errorCount * SCORE_PENALTY_ERROR +
    warningCount * SCORE_PENALTY_WARNING +
    noteCount * SCORE_PENALTY_NOTE
  const score = Math.max(0, Math.min(100, 100 - penalty))

  return Object.freeze({
    category,
    status: 'scored',
    score,
    filesScanned,
    errorCount,
    warningCount,
    noteCount
  })
}

/**
 * Performs deterministic, zero-LLM static security and reliability linting across
 * workspace harness configuration files (`AGENTS.md`, `CLAUDE.md`, `.claude/settings.json`,
 * `.claude/hooks/*`, `.agents/skills/*\/SKILL.md`, and `.claude/skills/*\/SKILL.md`).
 */
async function lintWorkspaceHarness(workspaceDir: string): Promise<HarnessLintReport> {
  const resolvedRoot = resolve(workspaceDir)
  const targets = await discoverTargets(resolvedRoot)
  const findings: HarnessLintFinding[] = []
  const scannedCountByCategory = new Map<HarnessLintCategory, number>()

  for (const target of targets) {
    scannedCountByCategory.set(
      target.category,
      (scannedCountByCategory.get(target.category) ?? 0) + 1
    )
    const content = await readFile(target.absPath, 'utf8')

    findings.push(...scanHiddenUnicode(content, target.relPath, target.category))
    findings.push(...scanHookBypass(content, target.relPath, target.category))

    if (target.category === 'instructions') {
      findings.push(...(await scanBrokenLocalLinks(content, target.absPath, target.relPath)))
      findings.push(...scanInstructionQuality(content, target.relPath))
    } else if (target.category === 'settings') {
      findings.push(...scanSettingsWildcards(content, target.relPath))
    } else if (target.category === 'hooks') {
      findings.push(...scanHookWildcards(content, target.relPath))
    } else if (target.category === 'skills') {
      findings.push(...scanSkillFile(content, target.absPath, target.relPath))
    }
  }

  const sortedFindings = sortFindingsDeterministically(findings)
  const categories = HARNESS_CATEGORIES.map((category) =>
    computeCategoryScore(category, scannedCountByCategory.get(category) ?? 0, sortedFindings)
  )

  const scoredCategories = categories.filter(
    (entry): entry is HarnessLintCategoryScore & { readonly score: number } =>
      entry.status === 'scored' && entry.score !== null
  )
  const status: HarnessLintCategoryStatus = scoredCategories.length > 0 ? 'scored' : 'not_run'
  const score =
    scoredCategories.length > 0
      ? Math.round(
          scoredCategories.reduce((sum, entry) => sum + entry.score, 0) / scoredCategories.length
        )
      : null

  let errorCount = 0
  let warningCount = 0
  let noteCount = 0
  for (const finding of sortedFindings) {
    if (finding.severity === 'error') errorCount += 1
    else if (finding.severity === 'warning') warningCount += 1
    else noteCount += 1
  }

  const scannedFiles = targets.map((target) => target.relPath).sort(compareCodeUnits)

  return Object.freeze({
    workspaceDir: resolvedRoot,
    status,
    score,
    scannedFiles: Object.freeze(scannedFiles),
    errorCount,
    warningCount,
    noteCount,
    categories: Object.freeze(categories),
    findings: Object.freeze(sortedFindings)
  })
}

/**
 * Exports a `HarnessLintReport` as a deterministic SARIF 2.1.0 log sorted by
 * `(ruleId, filePath, line)` with stable SHA-256 `primaryLocationLineHash` fingerprints.
 */
function formatHarnessLintSarif(report: HarnessLintReport): SarifLog {
  const sortedFindings = sortFindingsDeterministically(report.findings)
  const results: SarifResult[] = sortedFindings.map((finding) => {
    const region: SarifRegion =
      finding.column !== undefined
        ? { startLine: finding.line, startColumn: finding.column }
        : { startLine: finding.line }
    return {
      ruleId: finding.ruleId,
      level: finding.severity,
      message: { text: finding.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: normalizePosixPath(finding.filePath) },
            region
          }
        }
      ],
      partialFingerprints: {
        primaryLocationLineHash: finding.fingerprint
      }
    }
  })

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'mico-harness-lint',
            version: '1.0.0',
            informationUri: 'https://github.com/mico/harness-lint',
            rules: RULE_CATALOG
          }
        },
        results
      }
    ]
  }
}

function escapeMarkdownCell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\r', '').replaceAll('\n', ' ')
}

/** Formats a `HarnessLintReport` into a concise Markdown report preserving `not_run` vs `0`. */
function formatHarnessLintMarkdown(report: HarnessLintReport): string {
  const sortedFindings = sortFindingsDeterministically(report.findings)
  const scoreSummary = report.score === null ? 'not_run' : `${report.score}/100`
  const lines: string[] = [
    '# Harness Lint Report',
    '',
    `- **Score**: ${scoreSummary} (${report.status})`,
    `- **Files scanned**: ${report.scannedFiles.length}`,
    `- **Findings**: ${report.errorCount} error(s), ${report.warningCount} warning(s), ${report.noteCount} note(s)`,
    '',
    '## Categories',
    '',
    '| Category | Status | Score | Files | Errors | Warnings | Notes |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: |'
  ]

  for (const cat of report.categories) {
    const scoreText = cat.score === null ? 'not_run' : String(cat.score)
    lines.push(
      `| ${cat.category} | ${cat.status} | ${scoreText} | ${cat.filesScanned} | ${cat.errorCount} | ${cat.warningCount} | ${cat.noteCount} |`
    )
  }

  lines.push('', '## Findings', '')
  if (sortedFindings.length === 0) {
    lines.push('No harness lint issues found.')
  } else {
    lines.push('| Rule | Severity | Location | Message | Fingerprint |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const finding of sortedFindings) {
      const location =
        finding.column !== undefined
          ? `${finding.filePath}:${finding.line}:${finding.column}`
          : `${finding.filePath}:${finding.line}`
      lines.push(
        `| \`${finding.ruleId}\` | ${finding.severity} | \`${escapeMarkdownCell(location)}\` | ${escapeMarkdownCell(finding.message)} | \`${finding.fingerprint.slice(0, 12)}\` |`
      )
    }
  }

  return `${lines.join('\n')}\n`
}

export {
  computeHarnessLintFingerprint,
  formatHarnessLintMarkdown,
  formatHarnessLintSarif,
  lintWorkspaceHarness,
  type HarnessLintCategory,
  type HarnessLintCategoryScore,
  type HarnessLintCategoryStatus,
  type HarnessLintFinding,
  type HarnessLintReport,
  type HarnessLintRuleId,
  type HarnessLintSeverity,
  type SarifLevel,
  type SarifLocation,
  type SarifLog,
  type SarifPhysicalLocation,
  type SarifRegion,
  type SarifReportingDescriptor,
  type SarifResult,
  type SarifRun
}
