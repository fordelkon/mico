import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, relative } from 'node:path'

import {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  SAFE_ENV_TEMPLATE_SUFFIXES,
  canonicalizePath,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy,
  resolveWorkspaceGitTargets
} from './sandbox'
import type { EgressProxyEndpoint, GitWriteScope, SeatbeltProfileOptions } from './types'

const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const MAX_REGEX_GROUP_SIZE = 10

type HardenedSeatbeltProfileOptions = SeatbeltProfileOptions & {
  /**
   * When true (default), deny reads of standard host credential paths
   * (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`,
   * `~/.config/gh`, `~/.docker/config.json`). Set to false to disable.
   */
  denyHostCredentialReads?: boolean
}

let cachedSeatbeltAvailable: boolean | undefined

/**
 * Checks whether macOS Seatbelt (`sandbox-exec`) can initialize in the current process.
 * Returns false on non-macOS platforms or when already nested inside an outer XNU Seatbelt sandbox.
 */
function isSeatbeltAvailable(): boolean {
  if (process.platform !== 'darwin' || !existsSync(MACOS_SANDBOX_EXEC)) return false
  if (cachedSeatbeltAvailable !== undefined) return cachedSeatbeltAvailable
  try {
    const probe = spawnSync(
      MACOS_SANDBOX_EXEC,
      ['-p', '(version 1)(allow default)', '/usr/bin/true'],
      { stdio: 'ignore', timeout: 2_000 }
    )
    cachedSeatbeltAvailable = probe.status === 0
  } catch {
    cachedSeatbeltAvailable = false
  }
  return cachedSeatbeltAvailable
}

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function escapePosixRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function toCaseInsensitivePosixRegex(value: string): string {
  let out = ''
  for (const ch of value) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      out += `[${ch.toUpperCase()}${ch.toLowerCase()}]`
    } else {
      out += escapePosixRegex(ch)
    }
  }
  return out
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size))
  }
  return groups
}

function isWithinDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel))
}

/**
 * Collects ancestor directories strictly inside `canonicalCwd` (and `canonicalCwd` itself)
 * that could be renamed to move a denied-read target out from under path-based Seatbelt rules.
 */
function collectMoveBlockingAncestors(canonicalCwd: string, deniedTarget: string): string[] {
  if (!isWithinDirectory(canonicalCwd, deniedTarget)) return []
  const ancestors: string[] = []
  let cursor = dirname(deniedTarget)
  while (isWithinDirectory(canonicalCwd, cursor)) {
    ancestors.push(cursor)
    if (cursor === canonicalCwd) break
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return ancestors
}

function buildCaseInsensitivePathRegex(baseDir: string, target: string): string | undefined {
  if (!isWithinDirectory(baseDir, target)) return undefined
  const rel = relative(baseDir, target)
  if (!rel) return undefined
  const regexBase = escapeSbplString(escapePosixRegex(baseDir))
  const regexRel = escapeSbplString(
    rel.split('/').filter(Boolean).map(toCaseInsensitivePosixRegex).join('/')
  )
  return `^${regexBase}/${regexRel}(/.*)?$`
}

function collectAllowedProxyPorts(egressProxy?: EgressProxyEndpoint): number[] {
  if (egressProxy === undefined) return []
  const ports = new Set<number>()
  if (isValidTcpPort(egressProxy.httpPort)) ports.add(egressProxy.httpPort)
  if (isValidTcpPort(egressProxy.socksPort)) ports.add(egressProxy.socksPort)
  return [...ports]
}

function buildSeatbeltProfile(cwd: string, options: HardenedSeatbeltProfileOptions = {}): string {
  const canonicalCwd = canonicalizePath(cwd)
  const escapedCwd = escapeSbplString(canonicalCwd)
  const regexCwd = escapeSbplString(escapePosixRegex(canonicalCwd))
  const isReadOnly = options.sandboxMode === 'read-only'

  const writableTempRoots = new Set<string>([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    canonicalizePath(tmpdir())
  ])
  const allowTempLines = [...writableTempRoots].map(
    (dir) => `  (subpath "${escapeSbplString(dir)}")`
  )

  const sections = ['(version 1)', '(allow default)', '(deny file-write*)']

  const configuredDeniedReadPaths: string[] = []
  if (options.denyHostCredentialReads !== false) {
    configuredDeniedReadPaths.push(...resolveDefaultDeniedHostReadPaths())
  }
  if (options.deniedReadPaths?.length) {
    configuredDeniedReadPaths.push(...options.deniedReadPaths)
  }

  const canonicalHome = canonicalizePath(homedir())
  const deniedReadTargets = resolveDeniedReadTargets(configuredDeniedReadPaths, canonicalCwd)
  const effectiveGitWriteAccess: GitWriteScope = isReadOnly
    ? 'none'
    : (options.gitWriteAccess ?? 'none')
  // For linked worktrees (even when the main repo lives under `/tmp` or `/var/folders`),
  // explicitly write-lock resolved git admin dirs by default; only scoped `gitWriteAccess`
  // may later re-allow them (and only when not covered by `deniedReadTargets`).
  const rawGitTargets = resolveWorkspaceGitTargets(canonicalCwd)
  const defaultWorktreeDenySubpaths =
    rawGitTargets.kind === 'worktree'
      ? [...new Set([rawGitTargets.gitDir, rawGitTargets.commonGitDir])].map(
          (root) => `  (subpath "${escapeSbplString(root)}")`
        )
      : []

  if (isReadOnly) {
    // Kernel read-only mode omits workspace write permission and explicitly denies writes
    // under `canonicalCwd` in case the workspace itself resides under a writable temp root.
    sections.push(
      '(allow file-write*',
      ...allowTempLines,
      '  (literal "/dev/null")',
      '  (literal "/dev/tty")',
      '  (literal "/dev/ptmx")',
      ')',
      '(deny file-write*',
      `  (subpath "${escapedCwd}")`,
      ...defaultWorktreeDenySubpaths,
      ')'
    )
  } else {
    const denySubpaths = [
      ...PROTECTED_SUBPATHS,
      ...PROTECTED_SKILL_ROOTS.filter(
        (root) => !PROTECTED_SUBPATHS.some((sub) => root === sub || root.startsWith(`${sub}/`))
      )
    ].map((sub) => `  (subpath "${escapedCwd}/${escapeSbplString(sub)}")`)

    const denyLiterals = PROTECTED_FILES.map(
      (file) => `  (literal "${escapedCwd}/${escapeSbplString(file)}")`
    )

    const dirPatterns = PROTECTED_SUBPATHS.map((sub) =>
      escapeSbplString(toCaseInsensitivePosixRegex(sub))
    )
    const dirRegexRules = chunkItems(dirPatterns, MAX_REGEX_GROUP_SIZE).map(
      (group) => `  (regex "^${regexCwd}/(.*/)?(${group.join('|')})(/.*)?$")`
    )

    const rootOnlySkillPatterns = PROTECTED_SKILL_ROOTS.filter(
      (root) => !PROTECTED_SUBPATHS.some((sub) => root === sub || root.startsWith(`${sub}/`))
    ).map((root) => escapeSbplString(root.split('/').map(toCaseInsensitivePosixRegex).join('/')))
    const skillRegexRules =
      rootOnlySkillPatterns.length > 0
        ? [`  (regex "^${regexCwd}/(${rootOnlySkillPatterns.join('|')})(/.*)?$")`]
        : []

    const sequencePatterns = PROTECTED_SEGMENT_SEQUENCES.map((sequence) =>
      escapeSbplString(sequence.map(toCaseInsensitivePosixRegex).join('/'))
    )
    const filePatterns = [
      ...PROTECTED_FILES.map((file) => escapeSbplString(toCaseInsensitivePosixRegex(file))),
      `${escapeSbplString(toCaseInsensitivePosixRegex('.env.'))}[^/]+`,
      `${escapeSbplString(toCaseInsensitivePosixRegex('.yarnrc.'))}[^/]+`,
      ...sequencePatterns
    ]
    const fileRegexRules = chunkItems(filePatterns, MAX_REGEX_GROUP_SIZE).map(
      (group) => `  (regex "^${regexCwd}/(.*/)?(${group.join('|')})$")`
    )

    const safeEnvSuffixAlternation = SAFE_ENV_TEMPLATE_SUFFIXES.map((suffix) =>
      escapeSbplString(toCaseInsensitivePosixRegex(suffix))
    ).join('|')
    const safeEnvTemplateRule = `  (regex "^${regexCwd}/(.*/)?${escapeSbplString(
      toCaseInsensitivePosixRegex('.env.')
    )}(${safeEnvSuffixAlternation})$")`

    // Seatbelt uses last-match-wins precedence:
    // 1. Allow workspace root + temp dirs.
    // 2. Deny Tier-0 protected files (including `.env.*`).
    // 3. Re-allow safe non-secret `.env.{example,sample,template,dist}` templates.
    // 4. Deny Tier-0 protected directories last so `.git/.env.example` etc. stay locked.
    sections.push(
      '(allow file-write*',
      `  (subpath "${escapedCwd}")`,
      ...allowTempLines,
      '  (literal "/dev/null")',
      '  (literal "/dev/tty")',
      '  (literal "/dev/ptmx")',
      ')',
      '(deny file-write*',
      ...denyLiterals,
      ...fileRegexRules,
      ')',
      '(allow file-write*',
      safeEnvTemplateRule,
      ')',
      '(deny file-write*',
      ...denySubpaths,
      ...defaultWorktreeDenySubpaths,
      ...dirRegexRules,
      ...skillRegexRules,
      ')'
    )

    if (effectiveGitWriteAccess === 'metadata' || effectiveGitWriteAccess === 'config') {
      const gitTargets = resolveWorkspaceGitTargets(canonicalCwd, deniedReadTargets)
      const ciGit = escapeSbplString(toCaseInsensitivePosixRegex('.git'))
      const ciHooks = escapeSbplString(toCaseInsensitivePosixRegex('hooks'))
      const ciModules = escapeSbplString(toCaseInsensitivePosixRegex('modules'))

      if (gitTargets.kind === 'missing' && effectiveGitWriteAccess === 'config') {
        const escapedDotGit = escapeSbplString(gitTargets.dotGitPath)
        const regexDotGit = escapeSbplString(escapePosixRegex(gitTargets.dotGitPath))
        sections.push(
          '(allow file-write*',
          `  (subpath "${escapedDotGit}")`,
          ')',
          '(deny file-write*',
          `  (subpath "${escapedDotGit}/hooks")`,
          `  (regex "^${regexDotGit}/${ciHooks}(/.*)?$")`,
          `  (regex "^${regexDotGit}/${ciModules}/(.*/)?${ciHooks}(/.*)?$")`,
          ')',
          '(deny file-write-unlink',
          `  (literal "${escapedDotGit}")`,
          `  (regex "^${regexCwd}/${ciGit}$")`,
          `  (literal "${escapedDotGit}/hooks")`,
          `  (subpath "${escapedDotGit}/hooks")`,
          `  (regex "^${regexDotGit}/${ciHooks}(/.*)?$")`,
          `  (regex "^${regexDotGit}/${ciModules}/(.*/)?${ciHooks}(/.*)?$")`,
          ')'
        )
      } else if (gitTargets.kind === 'directory' || gitTargets.kind === 'worktree') {
        const writableGitRoots =
          gitTargets.kind === 'directory'
            ? [gitTargets.gitDir]
            : [...new Set([gitTargets.gitDir, gitTargets.commonGitDir])]
        const escapedDotGit = escapeSbplString(gitTargets.dotGitPath)
        const allowGitLines = writableGitRoots.map(
          (root) => `  (subpath "${escapeSbplString(root)}")`
        )
        const denyGitWriteLines: string[] = []
        const denyGitUnlinkLines: string[] = [
          `  (literal "${escapedDotGit}")`,
          `  (regex "^${regexCwd}/${ciGit}$")`
        ]

        if (gitTargets.kind === 'worktree') {
          denyGitWriteLines.push(
            `  (literal "${escapedDotGit}")`,
            `  (regex "^${regexCwd}/${ciGit}$")`
          )
        }

        const ciConfig = escapeSbplString(toCaseInsensitivePosixRegex('config'))
        const ciConfigLock = escapeSbplString(toCaseInsensitivePosixRegex('config.lock'))
        const ciConfigWorktree = escapeSbplString(toCaseInsensitivePosixRegex('config.worktree'))
        const ciConfigWorktreeLock = escapeSbplString(
          toCaseInsensitivePosixRegex('config.worktree.lock')
        )
        const ciInfo = escapeSbplString(toCaseInsensitivePosixRegex('info'))
        const ciAttributes = escapeSbplString(toCaseInsensitivePosixRegex('attributes'))

        for (const root of writableGitRoots) {
          const escapedRoot = escapeSbplString(root)
          const regexRoot = escapeSbplString(escapePosixRegex(root))
          if (root !== gitTargets.dotGitPath) {
            denyGitUnlinkLines.push(`  (literal "${escapedRoot}")`)
          }

          denyGitWriteLines.push(
            `  (subpath "${escapedRoot}/hooks")`,
            `  (regex "^${regexRoot}/${ciHooks}(/.*)?$")`,
            `  (regex "^${regexRoot}/${ciModules}/(.*/)?${ciHooks}(/.*)?$")`
          )
          denyGitUnlinkLines.push(
            `  (literal "${escapedRoot}/hooks")`,
            `  (subpath "${escapedRoot}/hooks")`,
            `  (regex "^${regexRoot}/${ciHooks}(/.*)?$")`,
            `  (regex "^${regexRoot}/${ciModules}/(.*/)?${ciHooks}(/.*)?$")`
          )

          if (effectiveGitWriteAccess === 'metadata') {
            denyGitWriteLines.push(
              `  (literal "${escapedRoot}/config")`,
              `  (literal "${escapedRoot}/config.lock")`,
              `  (literal "${escapedRoot}/config.worktree")`,
              `  (literal "${escapedRoot}/config.worktree.lock")`,
              `  (literal "${escapedRoot}/info/attributes")`,
              `  (regex "^${regexRoot}/(${ciConfig}|${ciConfigLock}|${ciConfigWorktree}|${ciConfigWorktreeLock}|${ciInfo}/${ciAttributes})$")`,
              `  (regex "^${regexRoot}/${ciModules}/(.*/)?(${ciConfig}|${ciConfigLock}|${ciConfigWorktree}|${ciConfigWorktreeLock}|${ciInfo}/${ciAttributes})$")`
            )
            denyGitUnlinkLines.push(
              `  (literal "${escapedRoot}/config")`,
              `  (literal "${escapedRoot}/config.worktree")`,
              `  (literal "${escapedRoot}/info")`,
              `  (literal "${escapedRoot}/info/attributes")`,
              `  (regex "^${regexRoot}/(${ciConfig}|${ciConfigWorktree}|${ciInfo}|${ciInfo}/${ciAttributes})$")`,
              `  (regex "^${regexRoot}/${ciModules}/(.*/)?(${ciConfig}|${ciConfigWorktree}|${ciInfo}|${ciInfo}/${ciAttributes})$")`
            )
          }
        }

        sections.push(
          '(allow file-write*',
          ...allowGitLines,
          ')',
          '(deny file-write*',
          ...denyGitWriteLines,
          ')',
          '(deny file-write-unlink',
          ...denyGitUnlinkLines,
          ')'
        )
      }
    }
  }

  if (deniedReadTargets.length > 0) {
    const denyReadRuleLines: string[] = []
    const moveBlockRuleLines: string[] = []
    const seenMoveAncestors = new Set<string>()
    const seenCaseRegexes = new Set<string>()

    for (const target of deniedReadTargets) {
      const escaped = escapeSbplString(target)
      denyReadRuleLines.push(`  (literal "${escaped}")`, `  (subpath "${escaped}")`)
      moveBlockRuleLines.push(`  (literal "${escaped}")`, `  (subpath "${escaped}")`)

      const ciRegex =
        buildCaseInsensitivePathRegex(canonicalCwd, target) ??
        buildCaseInsensitivePathRegex(canonicalHome, target)
      if (ciRegex && !seenCaseRegexes.has(ciRegex)) {
        seenCaseRegexes.add(ciRegex)
        denyReadRuleLines.push(`  (regex "${ciRegex}")`)
        moveBlockRuleLines.push(`  (regex "${ciRegex}")`)
      }

      for (const ancestor of collectMoveBlockingAncestors(canonicalCwd, target)) {
        if (!seenMoveAncestors.has(ancestor)) {
          seenMoveAncestors.add(ancestor)
          moveBlockRuleLines.push(`  (literal "${escapeSbplString(ancestor)}")`)
          const ancestorCiRegex = buildCaseInsensitivePathRegex(canonicalCwd, ancestor)
          if (ancestorCiRegex) {
            const literalRegex = ancestorCiRegex.replace(/\(\/\.\*\)\?\$$/, '$')
            if (!seenCaseRegexes.has(literalRegex)) {
              seenCaseRegexes.add(literalRegex)
              moveBlockRuleLines.push(`  (regex "${literalRegex}")`)
            }
          }
        }
      }
    }

    sections.push('(deny file-read*', ...denyReadRuleLines, ')')
    // Trailing move-blocking rules close `mv .env x && cat x` and parent-directory rename bypasses.
    sections.push('(deny file-write-unlink', ...moveBlockRuleLines, ')')
  }

  const effectiveNetworkPolicy = resolveEffectiveNetworkPolicy(options)
  if (effectiveNetworkPolicy === 'deny') {
    sections.push('(deny network*)')
  } else if (effectiveNetworkPolicy === 'allowlist-proxy') {
    sections.push('(deny network*)')
    for (const port of collectAllowedProxyPorts(options.egressProxy)) {
      sections.push(`(allow network-outbound (remote ip "localhost:${port}"))`)
    }
  }

  return sections.join('\n')
}

export {
  buildSeatbeltProfile,
  isSeatbeltAvailable,
  MACOS_SANDBOX_EXEC,
  resolveDefaultDeniedHostReadPaths,
  type HardenedSeatbeltProfileOptions
}
