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

export {
  type DiscoveredTarget,
  HARNESS_CATEGORIES,
  type HarnessLintCategory,
  type HarnessLintCategoryScore,
  type HarnessLintCategoryStatus,
  type HarnessLintFinding,
  type HarnessLintReport,
  type HarnessLintRuleId,
  type HarnessLintSeverity,
  RULE_CATALOG,
  type SarifLevel,
  type SarifLocation,
  type SarifLog,
  type SarifPhysicalLocation,
  type SarifRegion,
  type SarifReportingDescriptor,
  type SarifResult,
  type SarifRun
}
