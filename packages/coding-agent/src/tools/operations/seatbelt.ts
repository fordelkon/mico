import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

import {
  PROTECTED_FILES,
  PROTECTED_SUBPATHS,
  canonicalizePath,
  resolveDeniedReadTargets
} from './sandbox'
import type { SeatbeltProfileOptions } from './types'

const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec'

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

function buildSeatbeltProfile(cwd: string, options: SeatbeltProfileOptions = {}): string {
  const canonicalCwd = canonicalizePath(cwd)
  const escapedCwd = escapeSbplString(canonicalCwd)
  const regexCwd = escapeSbplString(escapePosixRegex(canonicalCwd))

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

  const denySubpaths = PROTECTED_SUBPATHS.map((sub) => `  (subpath "${escapedCwd}/${sub}")`).join(
    '\n'
  )
  const denyLiterals = PROTECTED_FILES.map((file) => `  (literal "${escapedCwd}/${file}")`).join(
    '\n'
  )

  const protectedDirAlternation = PROTECTED_SUBPATHS.map((sub) =>
    escapeSbplString(escapePosixRegex(sub))
  ).join('|')
  const protectedFileAlternation = [
    ...PROTECTED_FILES.map((file) => escapeSbplString(escapePosixRegex(file))),
    '\\\\.env\\\\.[^/]+',
    '\\\\.yarnrc\\\\.[^/]+',
    '\\\\.cargo/config\\\\.toml'
  ].join('|')

  const sections = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "${escapedCwd}")`,
    ...allowTempLines,
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/ptmx")',
    ')',
    '(deny file-write*',
    denySubpaths,
    denyLiterals,
    `  (regex "^${regexCwd}/(.*/)?(${protectedDirAlternation})(/.*)?$")`,
    `  (regex "^${regexCwd}/(.*/)?(${protectedFileAlternation})$")`,
    ')'
  ]

  const deniedReadTargets = resolveDeniedReadTargets(options.deniedReadPaths)
  if (deniedReadTargets.length > 0) {
    const denyReadRules = deniedReadTargets
      .flatMap((target) => {
        const escaped = escapeSbplString(target)
        return [`  (literal "${escaped}")`, `  (subpath "${escaped}")`]
      })
      .join('\n')
    sections.push('(deny file-read*', denyReadRules, ')')
  }

  if (options.denyNetwork === true) {
    sections.push('(deny network*)')
  }

  return sections.join('\n')
}

export { buildSeatbeltProfile, isSeatbeltAvailable, MACOS_SANDBOX_EXEC }
