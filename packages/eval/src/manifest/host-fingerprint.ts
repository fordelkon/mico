import { spawnSync } from 'node:child_process'
import { arch, cpus, freemem, loadavg, platform, totalmem } from 'node:os'

import { resolveActiveBashSandbox } from '@mico/coding-agent'
import type { EvalHostEnvironmentFingerprint } from '../contracts'

const GIT_PROBE_TIMEOUT_MS = 2_000

function runGitProbe(args: readonly string[], cwd: string): string | null {
  try {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.error || result.status !== 0) return null
    return result.stdout
  } catch {
    return null
  }
}

/**
 * Captures the current host environment noise fingerprint.
 * Git metadata probes degrade safely to `null` outside git repositories or when git is unavailable.
 */
function captureHostEnvironmentFingerprint(cwd?: string): EvalHostEnvironmentFingerprint {
  const targetCwd = cwd ?? process.cwd()
  const shaOutput = runGitProbe(['rev-parse', 'HEAD'], targetCwd)
  const gitSha = shaOutput !== null && shaOutput.trim().length > 0 ? shaOutput.trim() : null
  const statusOutput = runGitProbe(['status', '--porcelain'], targetCwd)
  const gitDirty = statusOutput !== null ? statusOutput.trim().length > 0 : null

  const rawLoad1m = process.platform === 'win32' ? Number.NaN : loadavg()[0]
  const loadAverage1m =
    rawLoad1m !== undefined && Number.isFinite(rawLoad1m) ? Math.round(rawLoad1m * 100) / 100 : null

  return {
    nodeVersion: process.version,
    platform: platform(),
    arch: arch(),
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
    loadAverage1m,
    gitSha,
    gitDirty,
    activeAutoSandbox: resolveActiveBashSandbox('auto'),
    capturedAt: new Date().toISOString()
  }
}

export { captureHostEnvironmentFingerprint, runGitProbe }
