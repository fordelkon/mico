import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  isTier0ProtectedRelativePath,
  normalizePolicySegment,
  resolveWorkspacePath
} from '../../../workspace/fs/path-policy'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { isGitMetadataPath, normalizeWorkspaceRelativePath } from '../file-leases/patterns'
import { copyWorkspaceEntry, DEFAULT_IO_CONCURRENCY, mapConcurrent } from './hash'

const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude'

interface WorktreeIncludeRule {
  readonly raw: string
  readonly negated: boolean
  readonly directoryOnly: boolean
  readonly anchored: boolean
  readonly regex: RegExp
  readonly dirPrefixRegex: RegExp
}

interface WorktreeIncludeSkippedEntry {
  readonly path: string
  readonly reason: string
}

interface WorktreeIncludeResult {
  readonly copiedPaths: readonly string[]
  readonly skippedPaths: readonly WorktreeIncludeSkippedEntry[]
}

interface ApplyWorktreeIncludeOptions {
  readonly mainCwd: string
  readonly worktreePath: string
  readonly backend: 'git-worktree' | 'copy'
  readonly repoRoot: string | null
  readonly gitExecutable?: string
  readonly deniedReadPaths?: readonly string[]
  /** Optional pre-fetched gitignored candidate list shared across concurrent acquisitions. */
  readonly prediscoveredGitignoredCandidates?: readonly string[] | null
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripTrailingUnescapedSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    if (end >= 2 && line[end - 2] === '\\') {
      return `${line.slice(0, end - 2)} `
    }
    end -= 1
  }
  return line.slice(0, end)
}

function compileGitignoreGlobSegment(segment: string): string {
  let out = ''
  let index = 0
  while (index < segment.length) {
    const ch = segment[index]
    if (ch === '\\' && index + 1 < segment.length) {
      out += escapeRegexLiteral(segment[index + 1])
      index += 2
      continue
    }
    if (ch === '*') {
      out += '[^/]*'
      index += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      index += 1
      continue
    }
    if (ch === '[') {
      const closeIndex = segment.indexOf(']', index + 1)
      if (closeIndex > index + 1) {
        const inner = segment.slice(index + 1, closeIndex)
        const negated = inner.startsWith('!') || inner.startsWith('^')
        const body = negated ? inner.slice(1) : inner
        out += `[${negated ? '^' : ''}${body.replaceAll('\\', '\\\\')}]`
        index = closeIndex + 1
        continue
      }
    }
    out += escapeRegexLiteral(ch)
    index += 1
  }
  return out
}

function compileSegmentsToBody(segments: readonly string[]): string {
  let source = ''
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    const isLast = index === segments.length - 1
    if (segment === '**') {
      if (index === 0 && isLast) {
        source += '.*'
      } else if (isLast) {
        source += '(?:/.*)?'
      } else if (index === 0) {
        source += '(?:.*/)?'
      } else {
        source += '(?:/.*)?/'
      }
      continue
    }
    const prefix = index > 0 && segments[index - 1] !== '**' ? '/' : ''
    source += prefix + compileGitignoreGlobSegment(segment)
  }
  return source
}

/**
 * Parses `.worktreeinclude` gitignore-style patterns.
 * Supports comments (`#`), negation (`!`), root anchors (`/foo`), directory rules (`dir/`),
 * and wildcards (`*`, `?`, `**`, `[abc]`), while rejecting traversal (`..`) and NUL bytes.
 */
function parseWorktreeIncludeLines(content: string): WorktreeIncludeRule[] {
  const rules: WorktreeIncludeRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripTrailingUnescapedSpaces(rawLine)
    if (!cleaned.trim()) continue
    if (cleaned.startsWith('#')) continue

    let pattern = cleaned
    let negated = false
    if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1)
    }

    if (!pattern || pattern.includes('\0')) continue

    const slashNormalized = pattern.replaceAll('\\', '/')
    if (/^[A-Za-z]:/.test(slashNormalized)) continue

    const directoryOnly = slashNormalized.endsWith('/')
    let body = directoryOnly ? slashNormalized.replace(/\/+$/, '') : slashNormalized
    if (!body) continue

    const leadingSlash = body.startsWith('/')
    if (leadingSlash) {
      body = body.replace(/^\/+/, '')
    }
    if (!body) continue

    const segments = body.split('/').filter((segment) => segment.length > 0 && segment !== '.')
    if (segments.length === 0 || segments.some((segment) => segment === '..')) {
      continue
    }

    const anchored = leadingSlash || segments.length > 1
    const compiledBody = compileSegmentsToBody(segments)
    const prefix = anchored ? '^' : '^(?:.*/)?'
    const regex = directoryOnly
      ? new RegExp(`${prefix}${compiledBody}/.*$`)
      : new RegExp(`${prefix}${compiledBody}(?:/.*)?$`)
    const dirPrefixRegex = new RegExp(`${prefix}${compiledBody}$`)

    rules.push({
      raw: cleaned,
      negated,
      directoryOnly,
      anchored,
      regex,
      dirPrefixRegex
    })
  }
  return rules
}

/**
 * Evaluates gitignore-style `.worktreeinclude` rules against a workspace-relative POSIX path.
 * Last matching rule wins so negation rules (`!secret.local`) cleanly override broader globs.
 */
function matchesWorktreeInclude(relPath: string, rules: readonly WorktreeIncludeRule[]): boolean {
  if (rules.length === 0) return false
  let normalized: string
  try {
    normalized = normalizeWorkspaceRelativePath(relPath)
  } catch {
    return false
  }
  if (normalized === '.') return false

  let included = false
  for (const rule of rules) {
    if (rule.regex.test(normalized)) {
      included = !rule.negated
    }
  }
  return included
}

function rulesReferenceNodeModules(rules: readonly WorktreeIncludeRule[]): boolean {
  return rules.some((rule) => !rule.negated && rule.raw.toLowerCase().includes('node_modules'))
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

async function walkCandidateDirectory(
  rootDir: string,
  currentDir: string,
  allowNodeModules: boolean,
  out: string[]
): Promise<void> {
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    const normalizedName = normalizePolicySegment(entry.name)
    if (normalizedName === '.git') continue
    if (!allowNodeModules && normalizedName === 'node_modules') continue

    const fullPath = join(currentDir, entry.name)
    const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
    if (!relPath || relPath.startsWith('..')) continue

    if (entry.isDirectory()) {
      if (isGitMetadataPath(relPath) || isTier0ProtectedRelativePath(relPath)) continue
      await walkCandidateDirectory(rootDir, fullPath, allowNodeModules, out)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(relPath)
    }
  }
}

async function discoverGitignoredCandidates(
  mainCwd: string,
  gitExecutable: string,
  allowNodeModules: boolean
): Promise<string[] | null> {
  try {
    const env = buildHardenedGitEnv()
    const raw = await runGit(
      gitExecutable,
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: mainCwd, env }
    )
    const tokens = raw.split('\0').filter((token) => token.length > 0)
    const candidates: string[] = []
    for (const token of tokens) {
      const isDir = token.endsWith('/')
      const trimmed = isDir ? token.slice(0, -1) : token
      if (!trimmed) continue
      const firstSeg = normalizePolicySegment(trimmed.split('/')[0] ?? '')
      if (firstSeg === '.git') continue
      if (!allowNodeModules && firstSeg === 'node_modules') continue

      if (isDir) {
        if (isGitMetadataPath(trimmed) || isTier0ProtectedRelativePath(trimmed)) continue
        await walkCandidateDirectory(mainCwd, join(mainCwd, trimmed), allowNodeModules, candidates)
      } else {
        candidates.push(trimmed)
      }
    }
    return candidates
  } catch {
    return null
  }
}

/**
 * Applies `.worktreeinclude` from `mainCwd` into a newly acquired `worktreePath`, copying
 * matching gitignored workspace files while failing closed on path escapes, external symlinks,
 * `.git`, Tier-0 hard-locked paths, and `deniedReadPaths`.
 */
async function applyWorktreeInclude(
  options: ApplyWorktreeIncludeOptions
): Promise<WorktreeIncludeResult> {
  const mainCwd = resolve(options.mainCwd)
  const worktreePath = resolve(options.worktreePath)
  const gitExecutable = options.gitExecutable ?? 'git'
  const skippedPaths: WorktreeIncludeSkippedEntry[] = []
  const copiedPaths: string[] = []

  const includeFilePath = join(mainCwd, WORKTREE_INCLUDE_FILENAME)
  let rawContent: string
  try {
    const resolvedInclude = await resolveWorkspacePath(mainCwd, WORKTREE_INCLUDE_FILENAME, {
      deniedReadPaths: options.deniedReadPaths
    })
    if (resolvedInclude.isDeniedRead) {
      return {
        copiedPaths: [],
        skippedPaths: [{ path: WORKTREE_INCLUDE_FILENAME, reason: 'deniedReadPaths blocked' }]
      }
    }
    const info = await lstat(includeFilePath)
    if (!info.isFile() && !info.isSymbolicLink()) {
      return { copiedPaths: [], skippedPaths: [] }
    }
    rawContent = await readFile(resolvedInclude.canonical, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { copiedPaths: [], skippedPaths: [] }
    }
    return {
      copiedPaths: [],
      skippedPaths: [
        {
          path: WORKTREE_INCLUDE_FILENAME,
          reason: error instanceof Error ? error.message : 'Unable to read .worktreeinclude safely.'
        }
      ]
    }
  }

  const rules = parseWorktreeIncludeLines(rawContent)
  if (!rules.some((rule) => !rule.negated)) {
    return { copiedPaths: [], skippedPaths: [] }
  }

  const allowNodeModules = rulesReferenceNodeModules(rules)
  let candidates: string[] | null =
    !allowNodeModules && options.prediscoveredGitignoredCandidates !== undefined
      ? options.prediscoveredGitignoredCandidates
        ? [...options.prediscoveredGitignoredCandidates]
        : null
      : null
  if (candidates === null && options.backend === 'git-worktree' && options.repoRoot !== null) {
    candidates = await discoverGitignoredCandidates(mainCwd, gitExecutable, allowNodeModules)
  }
  if (candidates === null) {
    candidates = []
    await walkCandidateDirectory(mainCwd, mainCwd, allowNodeModules, candidates)
  }

  const seen = new Set<string>()
  const matchedRelPaths: string[] = []
  for (const rawCandidate of candidates) {
    let normalizedRel: string
    try {
      normalizedRel = normalizeWorkspaceRelativePath(rawCandidate)
    } catch (error) {
      skippedPaths.push({
        path: rawCandidate,
        reason: error instanceof Error ? error.message : 'Path escape blocked.'
      })
      continue
    }
    if (normalizedRel === '.' || seen.has(normalizedRel)) continue
    seen.add(normalizedRel)

    if (!matchesWorktreeInclude(normalizedRel, rules)) continue

    if (isGitMetadataPath(normalizedRel)) {
      skippedPaths.push({ path: normalizedRel, reason: 'Protected .git metadata blocked.' })
      continue
    }

    if (isTier0ProtectedRelativePath(normalizedRel)) {
      skippedPaths.push({ path: normalizedRel, reason: 'Tier-0 hard-locked path blocked.' })
      continue
    }

    matchedRelPaths.push(normalizedRel)
  }

  const outcomes = await mapConcurrent(
    matchedRelPaths,
    DEFAULT_IO_CONCURRENCY,
    async (
      normalizedRel
    ): Promise<{ readonly copied?: string; readonly skipped?: WorktreeIncludeSkippedEntry }> => {
      let resolvedSrc
      try {
        resolvedSrc = await resolveWorkspacePath(mainCwd, normalizedRel, {
          deniedReadPaths: options.deniedReadPaths
        })
      } catch (error) {
        return {
          skipped: {
            path: normalizedRel,
            reason:
              error instanceof Error
                ? error.message
                : 'Workspace escape or external symlink blocked.'
          }
        }
      }

      if (resolvedSrc.isHardLocked) {
        return {
          skipped: { path: normalizedRel, reason: 'Tier-0 hard-locked target blocked.' }
        }
      }

      if (resolvedSrc.isDeniedRead) {
        return {
          skipped: { path: normalizedRel, reason: 'deniedReadPaths policy blocked.' }
        }
      }

      const srcFull = join(mainCwd, normalizedRel)
      const destFull = resolve(worktreePath, normalizedRel)
      if (!isContainedInDirectory(worktreePath, destFull)) {
        return {
          skipped: { path: normalizedRel, reason: 'Destination escape blocked.' }
        }
      }

      try {
        const info = await lstat(srcFull)
        if (!info.isFile() && !info.isSymbolicLink()) return {}
        await copyWorkspaceEntry(srcFull, destFull)
        return { copied: normalizedRel }
      } catch (error) {
        return {
          skipped: {
            path: normalizedRel,
            reason: error instanceof Error ? error.message : 'Failed to copy included file.'
          }
        }
      }
    }
  )

  for (const outcome of outcomes) {
    if (outcome.copied !== undefined) copiedPaths.push(outcome.copied)
    else if (outcome.skipped !== undefined) skippedPaths.push(outcome.skipped)
  }

  copiedPaths.sort()
  return { copiedPaths, skippedPaths }
}

export {
  WORKTREE_INCLUDE_FILENAME,
  applyWorktreeInclude,
  discoverGitignoredCandidates,
  matchesWorktreeInclude,
  parseWorktreeIncludeLines,
  rulesReferenceNodeModules,
  type ApplyWorktreeIncludeOptions,
  type WorktreeIncludeResult,
  type WorktreeIncludeRule,
  type WorktreeIncludeSkippedEntry
}
