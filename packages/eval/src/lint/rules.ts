import { stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { gradeSkillTrust, lintSkillDocument, parseSkillDocument } from '@mico/coding-agent'
import { HIDDEN_CONTROL_CHAR_PATTERN } from '@mico/protocol'
import * as z from 'zod'
import { compareCodeUnits, normalizeRelPath } from '../shared/fs'
import { sha256Hex } from '../shared/hash'
import type {
  HarnessLintCategory,
  HarnessLintFinding,
  HarnessLintRuleId,
  HarnessLintSeverity
} from './types'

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

function computeHarnessLintFingerprint(
  ruleId: HarnessLintRuleId,
  filePath: string,
  line: number
): string {
  return sha256Hex(`${ruleId}|${filePath}|${line}`)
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
  const normalizedPath = normalizeRelPath(input.filePath)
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

function isHiddenUnicodeChar(char: string, absoluteOffset: number): boolean {
  if (absoluteOffset === 0 && char === '\uFEFF') return false
  return HIDDEN_CONTROL_CHAR_PATTERN.test(char)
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
    if (isHiddenUnicodeChar(content[i], i)) {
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

export {
  ClaudeSettingsSchema,
  computeHarnessLintFingerprint,
  createFinding,
  scanBrokenLocalLinks,
  scanHiddenUnicode,
  scanHookBypass,
  scanHookWildcards,
  scanInstructionQuality,
  scanSettingsWildcards,
  scanSkillFile,
  sortFindingsDeterministically
}
