import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'

const DEFAULT_IGNORED_WORKSPACE_DIRS = [
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache'
] as const

// Discovery order and write approval must agree about sources of future instructions.
const INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'] as const
/** Design token / visual specification file (`google-labs-code/design.md` convention). */
const DESIGN_GUIDANCE_FILE = 'DESIGN.md'

const FilePathArgumentSchema = z.object({
  file_path: z.string().min(1)
})

/** Matches one `..` path segment with its preceding separator. */
const DOT_DOT_SEGMENT = /(^|[\\/])\.\.(?=[\\/]|$)/
const MAX_DOT_DOT_ITERATIONS = 128

interface ContainedWorkspacePath {
  readonly lexicalWorkspace: string
  readonly workspace: string
  readonly path: string
  readonly canonical: string
}

function normalizePolicySegment(segment: string): string {
  const normalized = segment.normalize('NFKC')
  // Strip Windows NTFS Alternate Data Stream suffixes (e.g., "AGENTS.md:$DATA").
  const colonIndex = normalized.indexOf(':')
  const withoutAds = colonIndex >= 0 ? normalized.slice(0, colonIndex) : normalized
  return withoutAds.replace(/[. ]+$/u, '').toLowerCase()
}

/** Includes the base itself. Resolve symlinks first when comparing physical locations. */
function isContainedWithinPath(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath)
  return (
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  )
}

function isMissingPathError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

async function resolveMissingPath(path: string, followedLinks = 0): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!(error instanceof Error) || !isMissingPathError(error)) throw error
    // ENOENT may describe a dangling symlink, not an ordinary missing file.
    // Preserve its target before resolving the nearest existing ancestor.
    let link: string | undefined
    try {
      if ((await lstat(path)).isSymbolicLink()) link = await readlink(path)
    } catch (statError) {
      if (!(statError instanceof Error) || !isMissingPathError(statError)) throw statError
    }
    if (link !== undefined) {
      if (followedLinks >= 40) throw new Error('Too many symbolic links in the requested path.')
      // Do not normalize '..' before realpath follows preceding symlinks:
      // "pivot/../file" may refer to the parent of an outside link target.
      const target = isAbsolute(link) ? link : `${dirname(path)}${sep}${link}`
      return resolveDotDotTarget(target, followedLinks + 1)
    }
    const parent = dirname(path)
    if (parent === path) throw error
    return resolve(await resolveMissingPath(parent, followedLinks), basename(path))
  }
}

/**
 * Iteratively resolves a link target containing one or more `..` segments.
 * Windows realpath normalizes '..' lexically before following preceding symlinks,
 * which would silently retarget "link/../file" to the link's lexical parent; POSIX
 * follows the link first. Each '..' is applied against the canonicalized prefix
 * without a trailing slash so dangling symlinks are followed cleanly.
 */
async function resolveDotDotTarget(target: string, followedLinks: number): Promise<string> {
  let current = target
  let iterations = 0
  for (;;) {
    const dotDot = DOT_DOT_SEGMENT.exec(current)
    if (!dotDot) return resolveMissingPath(current, followedLinks)
    iterations += 1
    if (iterations > MAX_DOT_DOT_ITERATIONS) {
      throw new Error('Too many parent directory traversals in the requested path.')
    }
    const rawBase = current.slice(0, dotDot.index)
    const base =
      rawBase === '' || /^[A-Za-z]:$/.test(rawBase) ? rawBase + (dotDot[1] || sep) : rawBase
    const suffix = current.slice(dotDot.index + dotDot[0].length).replace(/^[\\/]+/, '')
    const resolvedBase = await resolveMissingPath(base, followedLinks)
    const applied = resolve(resolvedBase, '..')
    current = suffix ? `${applied}${sep}${suffix}` : applied
  }
}

/** Resolves the actual target, retaining missing suffixes and following dangling links. */
async function resolveCanonicalPath(
  path: string,
  { allowMissing = false }: { readonly allowMissing?: boolean } = {}
): Promise<string> {
  return allowMissing ? resolveMissingPath(path) : realpath(path)
}

/** Resolves a path strictly contained inside `cwd` lexically and canonically (pure FS containment). */
async function resolveContainedWorkspacePath(
  cwd: string,
  requestedPath: string,
  { allowMissing = false }: { readonly allowMissing?: boolean } = {}
): Promise<ContainedWorkspacePath> {
  const lexicalWorkspace = resolve(cwd)
  const workspace = await realpath(lexicalWorkspace)
  const candidate = resolve(lexicalWorkspace, requestedPath)
  if (!isContainedWithinPath(lexicalWorkspace, candidate)) {
    throw new Error('Path must be inside the session workspace.')
  }
  const canonical = await resolveCanonicalPath(candidate, { allowMissing })
  if (!isContainedWithinPath(workspace, canonical)) {
    throw new Error('Path must be inside the session workspace.')
  }
  return { lexicalWorkspace, workspace, path: candidate, canonical }
}

function normalizeRelativePath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
}

function canonicalizeTrackedPath(cwd: string | null | undefined, filePath: string): string {
  const normalized = cwd ? resolve(cwd, filePath) : normalizeRelativePath(filePath)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

function formatWorkspaceDisplayPath(cwd: string | null | undefined, filePath: string): string {
  if (!cwd) return normalizeRelativePath(filePath)
  const rel = relative(cwd, resolve(cwd, filePath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : filePath.replaceAll('\\', '/')
}

function parseFilePathArgument(
  argumentsJson: string,
  options?: { readonly normalize?: boolean }
): string | undefined {
  const parsed = FilePathArgumentSchema.safeParse(safeParseJsonObject(argumentsJson))
  if (!parsed.success) return undefined
  return options?.normalize ? normalizeRelativePath(parsed.data.file_path) : parsed.data.file_path
}

export {
  canonicalizeTrackedPath,
  DEFAULT_IGNORED_WORKSPACE_DIRS,
  DESIGN_GUIDANCE_FILE,
  FilePathArgumentSchema,
  formatWorkspaceDisplayPath,
  INSTRUCTION_FILES,
  isContainedWithinPath,
  normalizePolicySegment,
  normalizeRelativePath,
  parseFilePathArgument,
  resolveCanonicalPath,
  resolveContainedWorkspacePath,
  resolveDotDotTarget,
  resolveMissingPath,
  type ContainedWorkspacePath
}
