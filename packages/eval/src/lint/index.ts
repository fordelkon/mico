import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { compareCodeUnits } from '../shared/fs'
import { discoverTargets } from './discovery'
import { formatHarnessLintMarkdown, formatHarnessLintSarif } from './formatters'
import {
  computeHarnessLintFingerprint,
  scanBrokenLocalLinks,
  scanHiddenUnicode,
  scanHookBypass,
  scanHookWildcards,
  scanInstructionQuality,
  scanSettingsWildcards,
  scanSkillFile,
  sortFindingsDeterministically
} from './rules'
import {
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
} from './types'

const SCORE_PENALTY_ERROR = 25
const SCORE_PENALTY_WARNING = 10
const SCORE_PENALTY_NOTE = 2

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

export {
  computeCategoryScore,
  computeHarnessLintFingerprint,
  formatHarnessLintMarkdown,
  formatHarnessLintSarif,
  HARNESS_CATEGORIES,
  type HarnessLintCategory,
  type HarnessLintCategoryScore,
  type HarnessLintCategoryStatus,
  type HarnessLintFinding,
  type HarnessLintReport,
  type HarnessLintRuleId,
  type HarnessLintSeverity,
  lintWorkspaceHarness,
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
