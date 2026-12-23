import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PROJECT_SKILL_ROOTS } from '../skills/roots'
import { DESIGN_GUIDANCE_FILE, INSTRUCTION_FILES } from '../workspace/project-guidance'

type ResolveWorkspacePathOptions = {
  allowMissing?: boolean
  deniedReadPaths?: readonly string[]
}
type WorkspacePath = {
  path: string
  canonical: string
  isProtected: boolean
  isSensitiveCredential: boolean
  isDeniedRead: boolean
  /** Checks containment and identity again after an approval wait. */
  revalidate: () => Promise<void>
}

const PROTECTED_DIRECTORY_NAMES = [
  '.git',
  '.mico',
  '.claude',
  '.vscode',
  '.husky',
  '.github',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
] as const

const PROTECTED_FILE_NAMES = [
  ...INSTRUCTION_FILES,
  DESIGN_GUIDANCE_FILE,
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.envrc',
  'package.json',
  'Makefile',
  'GNUmakefile',
  'justfile',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'conftest.py',
  'Cargo.toml',
  'pnpm-workspace.yaml',
  '.pre-commit-config.yaml',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  'config.fish'
] as const

const PROTECTED_DIRECTORIES = new Set<string>(PROTECTED_DIRECTORY_NAMES)
const PROTECTED_FILES = new Set<string>(PROTECTED_FILE_NAMES.map((name) => name.toLowerCase()))
const PROTECTED_SEGMENT_SEQUENCES: readonly (readonly string[])[] = [['.cargo', 'config.toml']]
const PROTECTED_SKILL_ROOT_PATHS: readonly string[] = PROJECT_SKILL_ROOTS.map(({ directory }) =>
  directory.split(/[\\/]/).filter(Boolean).join('/')
)
const SENSITIVE_CREDENTIAL_FILES = new Set(['.env', '.npmrc', '.yarnrc', '.netrc', '.pypirc'])
const SENSITIVE_CREDENTIAL_EXCLUDE_GLOBS = [
  '!.env',
  '!.env.*',
  '!.npmrc',
  '!.yarnrc*',
  '!.netrc',
  '!.pypirc'
] as const

function normalizePolicySegment(segment: string): string {
  const normalized = segment.normalize('NFKC')
  // Strip Windows NTFS Alternate Data Stream suffixes (e.g., "AGENTS.md:$DATA").
  const colonIndex = normalized.indexOf(':')
  const withoutAds = colonIndex >= 0 ? normalized.slice(0, colonIndex) : normalized
  return withoutAds.replace(/[. ]+$/u, '').toLowerCase()
}

const NORMALIZED_PROJECT_SKILL_ROOTS: readonly (readonly string[])[] =
  PROTECTED_SKILL_ROOT_PATHS.map((directory) =>
    directory.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  )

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

function isSensitiveCredentialName(name: string): boolean {
  return (
    SENSITIVE_CREDENTIAL_FILES.has(name) || name.startsWith('.env.') || name.startsWith('.yarnrc.')
  )
}

function isSensitiveCredentialPath(path: string): boolean {
  return isSensitiveCredentialName(normalizePolicySegment(basename(path)))
}

function isProtectedWorkspaceFileName(fileName: string): boolean {
  const name = normalizePolicySegment(fileName)
  return (
    name === '.env' ||
    name.startsWith('.env.') ||
    name.startsWith('.yarnrc.') ||
    PROTECTED_FILES.has(name)
  )
}

function isProtectedPath(cwd: string, path: string): boolean {
  const localPath = relative(cwd, path)
  const segments = localPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  return (
    segments.some((segment) => PROTECTED_DIRECTORIES.has(segment)) ||
    NORMALIZED_PROJECT_SKILL_ROOTS.some((rootSegments) =>
      hasSegmentPrefix(segments, rootSegments)
    ) ||
    PROTECTED_SEGMENT_SEQUENCES.some((sequence) => containsSegmentSequence(segments, sequence)) ||
    isProtectedWorkspaceFileName(basename(path))
  )
}

function expandHomeDirectory(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

function normalizePathForDeniedComparison(absPath: string): string {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const resolvedPath = resolve(absPath)
  const parts = resolvedPath.split(/[\\/]/)
  const normalizedParts = parts.map((segment, index) => {
    if (index === 0) return caseInsensitive ? segment.toLowerCase() : segment
    if (!segment) return ''
    const normalized = segment.normalize('NFKC')
    const colonIndex = normalized.indexOf(':')
    const withoutAds = colonIndex >= 0 ? normalized.slice(0, colonIndex) : normalized
    const trimmed = withoutAds.replace(/[. ]+$/u, '')
    return caseInsensitive ? trimmed.toLowerCase() : trimmed
  })
  return normalizedParts.join(sep)
}

function isContainedWithinPath(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

async function resolveDeniedCandidates(
  lexicalWorkspace: string,
  canonicalWorkspace: string,
  deniedReadPaths: readonly string[]
): Promise<string[]> {
  const normalized = new Set<string>()
  for (const rawEntry of deniedReadPaths) {
    const trimmed = rawEntry.trim()
    if (!trimmed) continue
    const expanded = expandHomeDirectory(trimmed)
    const lexicalCandidates = isAbsolute(expanded)
      ? [resolve(expanded)]
      : [resolve(lexicalWorkspace, expanded), resolve(canonicalWorkspace, expanded)]
    for (const candidate of lexicalCandidates) {
      normalized.add(normalizePathForDeniedComparison(candidate))
      try {
        normalized.add(normalizePathForDeniedComparison(await realpath(candidate)))
      } catch {
        // Keep lexical entry even when the denied target does not exist yet.
      }
    }
  }
  return [...normalized]
}

async function isPathDeniedForRead(
  cwd: string,
  target: Pick<WorkspacePath, 'path' | 'canonical'>,
  deniedReadPaths: readonly string[] | undefined
): Promise<boolean> {
  if (!deniedReadPaths?.length) return false
  const lexicalWorkspace = resolve(cwd)
  let canonicalWorkspace = lexicalWorkspace
  try {
    canonicalWorkspace = await realpath(lexicalWorkspace)
  } catch {
    // Fall back to lexical workspace if cwd cannot be canonicalized.
  }
  const deniedCandidates = await resolveDeniedCandidates(
    lexicalWorkspace,
    canonicalWorkspace,
    deniedReadPaths
  )
  if (deniedCandidates.length === 0) return false
  const targetCandidates = [
    normalizePathForDeniedComparison(target.path),
    normalizePathForDeniedComparison(target.canonical)
  ]
  return deniedCandidates.some((denied) =>
    targetCandidates.some((candidate) => isContainedWithinPath(denied, candidate))
  )
}

/** Matches one `..` path segment with its preceding separator. */
const DOT_DOT_SEGMENT = /(^|[\\/])\.\.(?=[\\/]|$)/
const MAX_DOT_DOT_ITERATIONS = 128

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
  { allowMissing = false }: ResolveWorkspacePathOptions = {}
): Promise<string> {
  return allowMissing ? resolveMissingPath(path) : realpath(path)
}

function isMissingPathError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function isWithinWorkspace(workspace: string, target: string): boolean {
  const pathFromWorkspace = relative(workspace, target)
  return (
    pathFromWorkspace === '' ||
    (!pathFromWorkspace.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      pathFromWorkspace !== '..' &&
      !isAbsolute(pathFromWorkspace))
  )
}

async function resolveTarget(
  cwd: string,
  requestedPath: string,
  { allowMissing = false, deniedReadPaths }: ResolveWorkspacePathOptions = {}
): Promise<{
  path: string
  canonical: string
  isProtected: boolean
  isSensitiveCredential: boolean
  isDeniedRead: boolean
}> {
  const lexicalWorkspace = resolve(cwd)
  const workspace = await realpath(lexicalWorkspace)
  const candidate = resolve(lexicalWorkspace, requestedPath)
  if (!isWithinWorkspace(lexicalWorkspace, candidate))
    throw new Error('Path must be inside the session workspace.')
  const resolvedTarget = await resolveCanonicalPath(candidate, { allowMissing })

  if (!isWithinWorkspace(workspace, resolvedTarget))
    throw new Error('Path must be inside the session workspace.')

  let isDeniedRead = false
  if (deniedReadPaths?.length) {
    const deniedCandidates = await resolveDeniedCandidates(
      lexicalWorkspace,
      workspace,
      deniedReadPaths
    )
    if (deniedCandidates.length > 0) {
      const targetCandidates = [
        normalizePathForDeniedComparison(candidate),
        normalizePathForDeniedComparison(resolvedTarget)
      ]
      isDeniedRead = deniedCandidates.some((denied) =>
        targetCandidates.some((targetCandidate) => isContainedWithinPath(denied, targetCandidate))
      )
    }
  }

  return {
    path: candidate,
    canonical: resolvedTarget,
    isProtected:
      isProtectedPath(lexicalWorkspace, candidate) || isProtectedPath(workspace, resolvedTarget),
    isSensitiveCredential:
      isSensitiveCredentialPath(candidate) || isSensitiveCredentialPath(resolvedTarget),
    isDeniedRead
  }
}

async function resolveWorkspacePath(
  cwd: string,
  requestedPath: string,
  options: ResolveWorkspacePathOptions = {}
): Promise<WorkspacePath> {
  const target = await resolveTarget(cwd, requestedPath, options)
  return {
    path: target.path,
    canonical: target.canonical,
    isProtected: target.isProtected,
    isSensitiveCredential: target.isSensitiveCredential,
    isDeniedRead: target.isDeniedRead,
    revalidate: async () => {
      const current = await resolveTarget(cwd, requestedPath, options)
      if (current.canonical !== target.canonical)
        throw new Error(
          'The file target changed while waiting for approval. The operation was not executed. Review the new target and request approval again.'
        )
    }
  }
}

export {
  PROTECTED_DIRECTORY_NAMES,
  PROTECTED_FILE_NAMES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOT_PATHS,
  SENSITIVE_CREDENTIAL_EXCLUDE_GLOBS,
  isPathDeniedForRead,
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  normalizePolicySegment,
  resolveWorkspacePath,
  type ResolveWorkspacePathOptions,
  type WorkspacePath
}
