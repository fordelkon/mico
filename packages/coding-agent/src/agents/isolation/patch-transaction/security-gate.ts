import { lstat, readFile, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createLocalBashOperations } from '../../../tools/operations/bash'
import type { BashOperations, LocalBashSandboxMode } from '../../../tools/operations/types'
import {
  scanAddedAntiCheatViolations,
  type AntiCheatViolation
} from '../../../verification/anti-cheat'
import {
  PROTECTED_DIRECTORY_NAMES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOT_PATHS,
  TIER1_MANIFEST_DIRECTORY_NAMES,
  getPathProtectionTier,
  isProtectedWorkspaceFileName,
  isTier0ProtectedRelativePath,
  normalizePolicySegment,
  resolveWorkspacePath
} from '../../../workspace/fs/path-policy'
import {
  type CompiledLeasePattern,
  compileLeasePattern,
  matchesAnyCompiledLeasePattern,
  matchesCompiledLease,
  normalizeWorkspaceRelativePath
} from '../file-leases/patterns'
import {
  DEFAULT_IO_CONCURRENCY,
  extractWorktreeChanges,
  hashEntry,
  mapConcurrent
} from '../worktree-pool/hash'
import type {
  ExecutePatchTransactionInput,
  PatchTransactionResult,
  PatchVerifyCommandResult
} from './types'

const PROTECTED_DIRECTORY_SET = new Set<string>(PROTECTED_DIRECTORY_NAMES)
const TIER1_DIRECTORY_SET = new Set<string>(
  TIER1_MANIFEST_DIRECTORY_NAMES.map(normalizePolicySegment)
)
const NORMALIZED_SKILL_ROOTS: readonly (readonly string[])[] = PROTECTED_SKILL_ROOT_PATHS.map(
  (directory) => directory.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
)
const workspaceMergeLocks = new Map<string, Promise<void>>()

function hasSegmentPrefix(segments: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || segments.length < prefix.length) return false
  return prefix.every((part, index) => segments[index] === part)
}

function containsSegmentSequence(
  segments: readonly string[],
  sequence: readonly string[]
): boolean {
  if (sequence.length === 0 || segments.length < sequence.length) return false
  for (let start = 0; start <= segments.length - sequence.length; start += 1) {
    if (sequence.every((part, offset) => segments[start + offset] === part)) return true
  }
  return false
}

function isProtectedRelativePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  if (segments.length === 0) return true
  return (
    segments.some((segment) => PROTECTED_DIRECTORY_SET.has(segment)) ||
    NORMALIZED_SKILL_ROOTS.some((rootSegments) => hasSegmentPrefix(segments, rootSegments)) ||
    PROTECTED_SEGMENT_SEQUENCES.some((sequence) => containsSegmentSequence(segments, sequence)) ||
    isProtectedWorkspaceFileName(basename(relPath))
  )
}

function hasGlobWildcard(segment: string): boolean {
  return /[*?[\]]/.test(segment)
}

function compileValidOwnedPatterns(
  ownedPaths: readonly string[] | undefined
): readonly CompiledLeasePattern[] | undefined {
  if (ownedPaths === undefined) return undefined
  const compiled: CompiledLeasePattern[] = []
  for (const rawPattern of ownedPaths) {
    try {
      compiled.push(compileLeasePattern(rawPattern))
    } catch {
      // Ignore invalid pattern entries fail-closed.
    }
  }
  return compiled
}

function isTier1ExplicitlyLeasedCompiled(
  normalizedRel: string,
  compiledOwned: readonly CompiledLeasePattern[] | undefined
): boolean {
  if (!compiledOwned || compiledOwned.length === 0) return false
  const relSegments = normalizedRel.split('/').filter(Boolean).map(normalizePolicySegment)
  const relBase = relSegments.at(-1)
  const isInTier1Dir = relSegments.some((segment) => TIER1_DIRECTORY_SET.has(segment))

  for (const compiled of compiledOwned) {
    if (compiled.isWholeWorkspace) continue
    if (!matchesCompiledLease(compiled, normalizedRel)) continue

    if (isInTier1Dir) {
      if (
        compiled.segments.some((segment) =>
          TIER1_DIRECTORY_SET.has(normalizePolicySegment(segment))
        )
      ) {
        return true
      }
      continue
    }

    const lastSegment = compiled.segments.at(-1)
    if (
      lastSegment !== undefined &&
      !hasGlobWildcard(lastSegment) &&
      relBase !== undefined &&
      normalizePolicySegment(lastSegment) === relBase
    ) {
      return true
    }
  }
  return false
}

/**
 * Tier-1 manifests (`package.json`, `Cargo.toml`, `Makefile`, `.github/**`, `AGENTS.md`, etc.)
 * are permitted through the patch security gate ONLY when explicitly targeted by `ownedPaths`,
 * never via overbroad whole-workspace wildcards (`**`, `.`) or unrelated directory globs.
 */
function isTier1ExplicitlyLeased(
  normalizedRel: string,
  ownedPaths: readonly string[] | undefined
): boolean {
  return isTier1ExplicitlyLeasedCompiled(normalizedRel, compileValidOwnedPatterns(ownedPaths))
}

async function hashSinglePath(fullPath: string): Promise<string | null> {
  return hashEntry(fullPath)
}

async function readUtf8TextIfRegularFile(fullPath: string): Promise<string | null> {
  try {
    const info = await lstat(fullPath)
    if (!info.isFile()) return null
    const buffer = await readFile(fullPath)
    if (buffer.includes(0)) return null
    return buffer.toString('utf8')
  } catch {
    return null
  }
}

function isContainedInDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

async function resolveWorkspaceMergeLockKey(mainCwd: string): Promise<string> {
  const lexical = resolve(mainCwd)
  let canonical = lexical
  try {
    canonical = await realpath(lexical)
  } catch {
    // Keep lexical path when mainCwd cannot be canonicalized.
  }
  const normalized = resolve(canonical)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

/**
 * Serializes merge-gate critical sections (Stages 2-5) per canonical `mainCwd` in FIFO order,
 * deleting the queue entry as soon as the tail operation settles so idle maps never retain keys.
 */
async function withWorkspaceMergeLock<T>(mainCwd: string, fn: () => Promise<T>): Promise<T> {
  const key = await resolveWorkspaceMergeLockKey(mainCwd)
  const previous = workspaceMergeLocks.get(key) ?? Promise.resolve()
  const current = Promise.withResolvers<void>()
  workspaceMergeLocks.set(key, current.promise)

  await previous
  try {
    return await fn()
  } finally {
    current.resolve()
    if (workspaceMergeLocks.get(key) === current.promise) {
      workspaceMergeLocks.delete(key)
    }
  }
}

interface DefaultVerifyCommandOptions {
  readonly sandbox: LocalBashSandboxMode
  readonly failClosed: boolean
  readonly denyNetwork: boolean
}

function createDefaultVerifyCommandRunner(
  options: DefaultVerifyCommandOptions
): (command: string, cwd: string, timeoutMs: number) => Promise<PatchVerifyCommandResult> {
  return createPatchVerifyCommandRunner(() =>
    createLocalBashOperations({ ...options, inheritEnv: false })
  )
}

/** Resolve execution policy at verification time, including for a deferred manual merge. */
function createPatchVerifyCommandRunner(
  resolveOperations: (cwd: string, command: string) => BashOperations
): NonNullable<ExecutePatchTransactionInput['runVerifyCommand']> {
  return async (
    command: string,
    cwd: string,
    timeoutMs: number
  ): Promise<PatchVerifyCommandResult> => {
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    const controller = new AbortController()
    const bashOperations = resolveOperations(cwd, command)
    const result = await bashOperations.exec(command, cwd, {
      timeoutMs,
      signal: controller.signal,
      onStdout: (text) => stdoutChunks.push(text),
      onStderr: (text) => stderrChunks.push(text)
    })
    return {
      exitCode: result.exitCode,
      stdout: stdoutChunks.join(''),
      stderr: stderrChunks.join(''),
      timedOut: result.timedOut
    }
  }
}

type ExtractSecurityGateOutcome =
  | {
      readonly ok: true
      readonly added: readonly string[]
      readonly modified: readonly string[]
      readonly deleted: readonly string[]
      readonly touchedFiles: readonly string[]
    }
  | {
      readonly ok: false
      readonly rejection: Extract<PatchTransactionResult, { committed: false }>
    }

/**
 * Stage 1: Extracts added/modified/deleted file sets vs `baseFileHashes` and enforces
 * workspace containment, symlink safety, Tier-0 hard-blocked paths, explicitly leased
 * Tier-1 manifests, file leases, and added-line anti-cheat.
 */
async function runExtractAndSecurityGate(
  mainCwd: string,
  worktreePath: string,
  input: Pick<ExecutePatchTransactionInput, 'baseFileHashes' | 'ownedPaths'>
): Promise<ExtractSecurityGateOutcome> {
  const { added, modified, deleted, touchedFiles } = await extractWorktreeChanges(
    worktreePath,
    input.baseFileHashes
  )

  const protectedPaths: string[] = []
  const outOfLeasePaths: string[] = []
  const compiledOwned = compileValidOwnedPatterns(input.ownedPaths)

  let canonicalMainCwd = mainCwd
  try {
    canonicalMainCwd = await realpath(mainCwd)
  } catch {
    // Keep lexical mainCwd if canonicalization fails.
  }

  const perFileChecks = await mapConcurrent(
    touchedFiles,
    DEFAULT_IO_CONCURRENCY,
    async (
      relPath
    ): Promise<{
      readonly rejection?: Extract<PatchTransactionResult, { committed: false }>
      readonly protectedPath?: string
      readonly outOfLeasePath?: string
    }> => {
      let normalizedRel: string
      try {
        normalizedRel = normalizeWorkspaceRelativePath(relPath)
        if (normalizedRel === '.') {
          return {
            rejection: {
              committed: false,
              rolledBack: false,
              stage: 'extract_security_gate',
              reason: `Patch transaction rejected invalid target path "${relPath}".`,
              appliedFiles: [],
              worktreePreserved: true
            }
          }
        }
      } catch (error) {
        return {
          rejection: {
            committed: false,
            rolledBack: false,
            stage: 'extract_security_gate',
            reason:
              error instanceof Error
                ? `Patch transaction rejected workspace escape "${relPath}": ${error.message}`
                : `Patch transaction rejected workspace escape "${relPath}".`,
            appliedFiles: [],
            worktreePreserved: true
          }
        }
      }

      // Verify worktree symlink targets cannot escape `mainCwd` when applied.
      const srcPath = join(worktreePath, normalizedRel)
      try {
        const srcStat = await lstat(srcPath)
        if (srcStat.isSymbolicLink()) {
          const linkTarget = await readlink(srcPath)
          const resolvedDest = resolve(dirname(join(canonicalMainCwd, normalizedRel)), linkTarget)
          if (!isContainedInDirectory(canonicalMainCwd, resolvedDest)) {
            return {
              rejection: {
                committed: false,
                rolledBack: false,
                stage: 'extract_security_gate',
                reason: `Patch transaction rejected symlink "${normalizedRel}" pointing outside workspace ("${linkTarget}").`,
                appliedFiles: [],
                worktreePreserved: true
              }
            }
          }
        }
      } catch {
        // Deleted file does not exist in worktree.
      }

      // Check containment and protection tier against mainCwd via path-policy.
      let resolvedMainTarget
      try {
        resolvedMainTarget = await resolveWorkspacePath(mainCwd, normalizedRel, {
          allowMissing: true
        })
      } catch (error) {
        return {
          rejection: {
            committed: false,
            rolledBack: false,
            stage: 'extract_security_gate',
            reason:
              error instanceof Error
                ? `Patch transaction rejected unsafe path "${normalizedRel}": ${error.message}`
                : `Patch transaction rejected unsafe path "${normalizedRel}".`,
            appliedFiles: [],
            worktreePreserved: true
          }
        }
      }

      const relTier = getPathProtectionTier(normalizedRel)
      const effectiveTier =
        resolvedMainTarget.protectionTier <= relTier ? resolvedMainTarget.protectionTier : relTier

      let protectedPath: string | undefined
      if (
        effectiveTier === 0 ||
        resolvedMainTarget.isHardLocked ||
        isTier0ProtectedRelativePath(normalizedRel)
      ) {
        // Tier-0 credentials, git hooks, shell profiles, and agent settings are ALWAYS hard-blocked.
        protectedPath = normalizedRel
      } else if (effectiveTier === 1) {
        // Tier-1 manifests (package.json, Cargo.toml, Makefile, .github/**, AGENTS.md)
        // are allowed ONLY when explicitly covered by ownedPaths.
        if (!isTier1ExplicitlyLeasedCompiled(normalizedRel, compiledOwned)) {
          protectedPath = normalizedRel
        }
      }

      const outOfLeasePath =
        compiledOwned !== undefined && !matchesAnyCompiledLeasePattern(normalizedRel, compiledOwned)
          ? normalizedRel
          : undefined

      return { protectedPath, outOfLeasePath }
    }
  )

  for (const check of perFileChecks) {
    if (check.rejection !== undefined) {
      return { ok: false, rejection: check.rejection }
    }
    if (check.protectedPath !== undefined) protectedPaths.push(check.protectedPath)
    if (check.outOfLeasePath !== undefined) outOfLeasePaths.push(check.outOfLeasePath)
  }

  if (protectedPaths.length > 0) {
    return {
      ok: false,
      rejection: {
        committed: false,
        rolledBack: false,
        stage: 'extract_security_gate',
        reason: `Patch transaction blocked protected path modification(s): ${protectedPaths.join(', ')}.`,
        appliedFiles: [],
        protectedPaths,
        worktreePreserved: true
      }
    }
  }

  if (outOfLeasePaths.length > 0) {
    return {
      ok: false,
      rejection: {
        committed: false,
        rolledBack: false,
        stage: 'extract_security_gate',
        reason: `Patch transaction blocked out-of-lease path modification(s): ${outOfLeasePaths.join(', ')}.`,
        appliedFiles: [],
        outOfLeasePaths,
        worktreePreserved: true
      }
    }
  }

  // Stage 1d: Added-line anti-cheat scan on added and modified files.
  const writtenPaths = [...added, ...modified]
  const violationBatches = await mapConcurrent(
    writtenPaths,
    DEFAULT_IO_CONCURRENCY,
    async (relPath): Promise<readonly AntiCheatViolation[]> => {
      const afterText = await readUtf8TextIfRegularFile(join(worktreePath, relPath))
      if (afterText === null) return []
      const beforeText = input.baseFileHashes.has(relPath)
        ? await readUtf8TextIfRegularFile(join(mainCwd, relPath))
        : null
      return scanAddedAntiCheatViolations(beforeText, afterText, relPath)
    }
  )
  const antiCheatViolations: AntiCheatViolation[] = []
  for (const batch of violationBatches) {
    if (batch.length > 0) antiCheatViolations.push(...batch)
  }

  if (antiCheatViolations.length > 0) {
    const summary = antiCheatViolations
      .slice(0, 5)
      .map((item) => `${item.file}:${item.line} (${item.rule})`)
      .join(', ')
    return {
      ok: false,
      rejection: {
        committed: false,
        rolledBack: false,
        stage: 'extract_security_gate',
        reason: `Patch transaction blocked added-line anti-cheat violation(s): ${summary}.`,
        appliedFiles: [],
        antiCheatViolations,
        worktreePreserved: true
      }
    }
  }

  return { ok: true, added, modified, deleted, touchedFiles }
}

export {
  createDefaultVerifyCommandRunner,
  createPatchVerifyCommandRunner,
  hashSinglePath,
  isProtectedRelativePath,
  isTier1ExplicitlyLeased,
  runExtractAndSecurityGate,
  withWorkspaceMergeLock
}
