import { normalizeRelPath } from '../shared/fs'
import { escapeMarkdownCell, formatShortHash } from '../shared/markdown'
import { sortFindingsDeterministically } from './rules'
import {
  type HarnessLintReport,
  RULE_CATALOG,
  type SarifLog,
  type SarifRegion,
  type SarifResult
} from './types'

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
            artifactLocation: { uri: normalizeRelPath(finding.filePath) },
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
        `| \`${finding.ruleId}\` | ${finding.severity} | \`${escapeMarkdownCell(location)}\` | ${escapeMarkdownCell(finding.message)} | \`${formatShortHash(finding.fingerprint)}\` |`
      )
    }
  }

  return `${lines.join('\n')}\n`
}

export { formatHarnessLintMarkdown, formatHarnessLintSarif }
