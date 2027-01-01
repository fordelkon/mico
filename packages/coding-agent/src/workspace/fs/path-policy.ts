import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PROJECT_SKILL_ROOT_SPECS } from '@mico/protocol'
import { DESIGN_GUIDANCE_FILE, INSTRUCTION_FILES } from '../project-guidance'

type PathProtectionTier = 0 | 1 | 2

type ResolveWorkspacePathOptions = {
  allowMissing?: boolean
  deniedReadPaths?: readonly string[]
}
type WorkspacePath = {
  path: string
  canonical: string
  protectionTier: PathProtectionTier
  isHardLocked: boolean
  isProtected: boolean
  isSensitiveCredential: boolean
  isDeniedRead: boolean
  /** Checks containment and identity again after an approval wait. */
  revalidate: () => Promise<void>
}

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

const TIER0_PROTECTED_DIRECTORY_NAMES = [
  '.git',
  '.husky',
  '.mico',
  '.claude',
  '.agents',
  '.cursor',
  '.codex',
  '.pi',
  '.gemini',
  '.vscode',
  '.idea',
  '.devcontainer',
  '.direnv'
] as const

const TIER1_MANIFEST_DIRECTORY_NAMES = ['.github'] as const

const PROTECTED_DIRECTORY_NAMES = [
  ...TIER0_PROTECTED_DIRECTORY_NAMES,
  ...TIER1_MANIFEST_DIRECTORY_NAMES
] as const

const SAFE_ENV_TEMPLATE_NAMES = [
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.defaults'
] as const

const TIER0_PROTECTED_FILE_NAMES = [
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.pre-commit-config.yaml',
  '.envrc',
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

const TIER1_MANIFEST_FILE_NAMES = [
  ...INSTRUCTION_FILES,
  DESIGN_GUIDANCE_FILE,
  'package.json',
  'pnpm-workspace.yaml',
  'Cargo.toml',
  'Makefile',
  'GNUmakefile',
  'justfile',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'conftest.py'
] as const

const PROTECTED_FILE_NAMES = [...TIER0_PROTECTED_FILE_NAMES, ...TIER1_MANIFEST_FILE_NAMES] as const

const PROTECTED_DIRECTORY_SET = new Set<string>(PROTECTED_DIRECTORY_NAMES)
const TIER0_PROTECTED_DIRECTORIES = new Set<string>(TIER0_PROTECTED_DIRECTORY_NAMES)
const TIER1_MANIFEST_DIRECTORIES = new Set<string>(TIER1_MANIFEST_DIRECTORY_NAMES)
const TIER0_PROTECTED_FILES = new Set<string>(
  TIER0_PROTECTED_FILE_NAMES.map((name) => name.toLowerCase())
)
const TIER1_MANIFEST_FILES = new Set<string>(
  TIER1_MANIFEST_FILE_NAMES.map((name) => name.toLowerCase())
)
const SAFE_ENV_TEMPLATE_SET = new Set<string>(SAFE_ENV_TEMPLATE_NAMES)
const TIER0_PROTECTED_SEGMENT_SEQUENCES: readonly (readonly string[])[] = [
  ['.cargo', 'config.toml']
]
const PROTECTED_SEGMENT_SEQUENCES: readonly (readonly string[])[] =
  TIER0_PROTECTED_SEGMENT_SEQUENCES
const PROTECTED_SKILL_ROOT_PATHS: readonly string[] = PROJECT_SKILL_ROOT_SPECS.map(
  ({ directory }) => directory.split(/[\\/]/).filter(Boolean).join('/')
)
const DEFAULT_HOST_CREDENTIAL_RELATIVE_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.pypirc',
  join('.config', 'gh'),
  join('.docker', 'config.json')
] as const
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
  const normalized = normalizePolicySegment(name)
  if (SAFE_ENV_TEMPLATE_SET.has(normalized)) return false
  return (
    SENSITIVE_CREDENTIAL_FILES.has(normalized) ||
    normalized.startsWith('.env.') ||
    normalized.startsWith('.yarnrc.')
  )
}

function isSensitiveCredentialPath(path: string): boolean {
  return isSensitiveCredentialName(basename(path))
}

function isTier0ProtectedFileName(fileName: string): boolean {
  const name = normalizePolicySegment(fileName)
  if (SAFE_ENV_TEMPLATE_SET.has(name)) return false
  return isSensitiveCredentialName(name) || TIER0_PROTECTED_FILES.has(name)
}

function isTier1ManifestFileName(fileName: string): boolean {
  const name = normalizePolicySegment(fileName)
  return TIER1_MANIFEST_FILES.has(name)
}

function isProtectedWorkspaceFileName(fileName: string): boolean {
  return isTier0ProtectedFileName(fileName) || isTier1ManifestFileName(fileName)
}

function toNormalizedRelativeSegments(relativePath: string): string[] {
  return relativePath
    .split(/[\\/]/)
    .filter((segment) => segment.length > 0 && segment !== '.')
    .map(normalizePolicySegment)
    .filter((segment) => segment.length > 0)
}

function getPathProtectionTier(relativePath: string): PathProtectionTier {
  const segments = toNormalizedRelativeSegments(relativePath)
  if (segments.length === 0) return 2

  const lastSegment = segments[segments.length - 1]

  if (
    segments.some((segment) => TIER0_PROTECTED_DIRECTORIES.has(segment)) ||
    NORMALIZED_PROJECT_SKILL_ROOTS.some((rootSegments) =>
      hasSegmentPrefix(segments, rootSegments)
    ) ||
    TIER0_PROTECTED_SEGMENT_SEQUENCES.some((sequence) =>
      containsSegmentSequence(segments, sequence)
    ) ||
    isTier0ProtectedFileName(lastSegment)
  ) {
    return 0
  }

  if (
    segments.some((segment) => TIER1_MANIFEST_DIRECTORIES.has(segment)) ||
    isTier1ManifestFileName(lastSegment)
  ) {
    return 1
  }

  return 2
}

function isTier0ProtectedRelativePath(relativePath: string): boolean {
  return getPathProtectionTier(relativePath) === 0
}

function isProtectedRelativePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  if (segments.length === 0) return true
  return (
    segments.some((segment) => PROTECTED_DIRECTORY_SET.has(segment)) ||
    NORMALIZED_PROJECT_SKILL_ROOTS.some((rootSegments) =>
      hasSegmentPrefix(segments, rootSegments)
    ) ||
    PROTECTED_SEGMENT_SEQUENCES.some((sequence) => containsSegmentSequence(segments, sequence)) ||
    isProtectedWorkspaceFileName(basename(relPath))
  )
}

function resolveDefaultDeniedHostReadPaths(homeDir: string = homedir()): string[] {
  const trimmed = homeDir.trim()
  if (!trimmed) return []
  return DEFAULT_HOST_CREDENTIAL_RELATIVE_PATHS.map((relativePath) => join(trimmed, relativePath))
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

function addRelativeDeniedExcludeGlobs(
  baseDir: string,
  targetPath: string,
  globs: Set<string>
): void {
  const rel = relative(baseDir, targetPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return
  const posixRel = rel.split(sep).join('/')
  globs.add(`!${posixRel}`)
  globs.add(`!${posixRel}/**`)
}

type ResolvedDenialEntry = {
  readonly rawPaths: readonly string[]
  readonly normalizedPaths: readonly string[]
}

async function resolveDenialEntries(
  lexicalWorkspace: string,
  canonicalWorkspace: string,
  deniedReadPaths: readonly string[]
): Promise<{ rawPaths: string[]; normalizedPaths: string[] }> {
  const rawSet = new Set<string>()
  const normalizedSet = new Set<string>()

  const perEntry = await Promise.all(
    deniedReadPaths.map(async (rawEntry): Promise<ResolvedDenialEntry | null> => {
      const trimmed = rawEntry.trim()
      if (!trimmed) return null
      const expanded = expandHomeDirectory(trimmed)
      const lexicalCandidates = isAbsolute(expanded)
        ? [resolve(expanded)]
        : lexicalWorkspace === canonicalWorkspace
          ? [resolve(lexicalWorkspace, expanded)]
          : [resolve(lexicalWorkspace, expanded), resolve(canonicalWorkspace, expanded)]

      const entryRaw: string[] = []
      const entryNormalized: string[] = []
      await Promise.all(
        lexicalCandidates.map(async (candidate) => {
          entryRaw.push(candidate)
          entryNormalized.push(normalizePathForDeniedComparison(candidate))
          try {
            const realCandidate = await realpath(candidate)
            entryRaw.push(realCandidate)
            entryNormalized.push(normalizePathForDeniedComparison(realCandidate))
          } catch {
            // Keep lexical entry even when the denied target does not exist yet.
          }
        })
      )
      return { rawPaths: entryRaw, normalizedPaths: entryNormalized }
    })
  )

  for (const item of perEntry) {
    if (item === null) continue
    for (const rawPath of item.rawPaths) rawSet.add(rawPath)
    for (const normPath of item.normalizedPaths) normalizedSet.add(normPath)
  }

  return {
    rawPaths: [...rawSet],
    normalizedPaths: [...normalizedSet]
  }
}

async function resolveDeniedCandidates(
  lexicalWorkspace: string,
  canonicalWorkspace: string,
  deniedReadPaths: readonly string[]
): Promise<string[]> {
  const { normalizedPaths } = await resolveDenialEntries(
    lexicalWorkspace,
    canonicalWorkspace,
    deniedReadPaths
  )
  return normalizedPaths
}

type WorkspaceReadDenialMatcher = {
  readonly hasDenials: boolean
  readonly hasInWorkspaceDenials: boolean
  buildExcludeGlobs(searchRoot: string): string[]
  isDeniedTarget(target: Pick<WorkspacePath, 'path' | 'canonical'>): boolean
}

const EMPTY_WORKSPACE_READ_DENIAL_MATCHER: WorkspaceReadDenialMatcher = {
  hasDenials: false,
  hasInWorkspaceDenials: false,
  buildExcludeGlobs: () => [],
  isDeniedTarget: () => false
}

/**
 * Pre-resolves `cwd` and `deniedReadPaths` once per `Glob` / `Grep` call so post-filtering
 * `M` search hits runs in $O(M \times D)$ in-memory string comparisons with zero repeated
 * `realpath(cwd)` or `realpath(denied)` syscalls.
 */
async function compileWorkspaceReadDenialMatcher(
  cwd: string,
  deniedReadPaths: readonly string[] | undefined
): Promise<WorkspaceReadDenialMatcher> {
  if (!deniedReadPaths?.length) return EMPTY_WORKSPACE_READ_DENIAL_MATCHER

  const lexicalWorkspace = resolve(cwd)
  let canonicalWorkspace = lexicalWorkspace
  try {
    canonicalWorkspace = await realpath(lexicalWorkspace)
  } catch {
    // Fall back to lexical workspace if cwd cannot be canonicalized.
  }

  const { rawPaths, normalizedPaths } = await resolveDenialEntries(
    lexicalWorkspace,
    canonicalWorkspace,
    deniedReadPaths
  )
  if (normalizedPaths.length === 0) return EMPTY_WORKSPACE_READ_DENIAL_MATCHER

  const normalizedRoots = [
    ...new Set([
      normalizePathForDeniedComparison(lexicalWorkspace),
      normalizePathForDeniedComparison(canonicalWorkspace)
    ])
  ]
  const hasInWorkspaceDenials = normalizedPaths.some((denied) =>
    normalizedRoots.some(
      (root) => isContainedWithinPath(root, denied) || isContainedWithinPath(denied, root)
    )
  )

  return {
    hasDenials: true,
    hasInWorkspaceDenials,
    buildExcludeGlobs(searchRoot: string): string[] {
      const globs = new Set<string>()
      for (const candidate of rawPaths) {
        addRelativeDeniedExcludeGlobs(lexicalWorkspace, candidate, globs)
        if (canonicalWorkspace !== lexicalWorkspace) {
          addRelativeDeniedExcludeGlobs(canonicalWorkspace, candidate, globs)
        }
        addRelativeDeniedExcludeGlobs(searchRoot, candidate, globs)
      }
      return [...globs]
    },
    isDeniedTarget(target: Pick<WorkspacePath, 'path' | 'canonical'>): boolean {
      const normLexical = normalizePathForDeniedComparison(target.path)
      const normCanonical =
        target.canonical === target.path
          ? normLexical
          : normalizePathForDeniedComparison(target.canonical)
      for (const denied of normalizedPaths) {
        if (
          isContainedWithinPath(denied, normLexical) ||
          (normCanonical !== normLexical && isContainedWithinPath(denied, normCanonical))
        ) {
          return true
        }
      }
      return false
    }
  }
}

/** Prepare one set of denials for a workspace snapshot and its relocated contents. */
async function prepareWorkspaceReadDenials(cwd: string, deniedReadPaths: readonly string[]) {
  const lexical = resolve(cwd)
  const canonical = await realpath(lexical)
  const denied = await resolveDeniedCandidates(lexical, canonical, deniedReadPaths)
  const relativePaths = new Set<string>()
  const roots = new Set([lexical, canonical].map(normalizePathForDeniedComparison))
  for (const root of roots) {
    for (const path of denied) {
      if (isContainedWithinPath(path, root)) {
        throw new Error('Cannot copy a workspace covered by deniedReadPaths.')
      }
      if (isContainedWithinPath(root, path)) relativePaths.add(relative(root, path))
    }
  }
  // A copy walk uses the lexical root even if the restriction named its real path.
  const sourcePaths = new Set(denied)
  for (const root of roots) {
    for (const path of relativePaths) sourcePaths.add(resolve(root, path))
  }
  return {
    relativePaths: [...relativePaths],
    appliesWithin: (directory: string) => {
      const root = normalizePathForDeniedComparison(directory)
      return denied.some((path) => isContainedWithinPath(root, path))
    },
    excludes: (path: string) => {
      const normalized = normalizePathForDeniedComparison(path)
      for (const base of sourcePaths) {
        if (isContainedWithinPath(base, normalized)) return true
      }
      return false
    }
  }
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
  protectionTier: PathProtectionTier
  isHardLocked: boolean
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

  const lexicalTier = getPathProtectionTier(relative(lexicalWorkspace, candidate))
  const canonicalTier = getPathProtectionTier(relative(workspace, resolvedTarget))
  const protectionTier: PathProtectionTier =
    lexicalTier <= canonicalTier ? lexicalTier : canonicalTier

  return {
    path: candidate,
    canonical: resolvedTarget,
    protectionTier,
    isHardLocked: protectionTier === 0,
    isProtected: protectionTier < 2,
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
    protectionTier: target.protectionTier,
    isHardLocked: target.isHardLocked,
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
  DEFAULT_HOST_CREDENTIAL_RELATIVE_PATHS,
  DEFAULT_IGNORED_WORKSPACE_DIRS,
  PROTECTED_DIRECTORY_NAMES,
  PROTECTED_FILE_NAMES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOT_PATHS,
  SAFE_ENV_TEMPLATE_NAMES,
  SENSITIVE_CREDENTIAL_EXCLUDE_GLOBS,
  TIER0_PROTECTED_DIRECTORY_NAMES,
  TIER0_PROTECTED_FILE_NAMES,
  TIER0_PROTECTED_SEGMENT_SEQUENCES,
  TIER1_MANIFEST_DIRECTORY_NAMES,
  TIER1_MANIFEST_FILE_NAMES,
  compileWorkspaceReadDenialMatcher,
  getPathProtectionTier,
  isPathDeniedForRead,
  isProtectedRelativePath,
  isProtectedWorkspaceFileName,
  isSensitiveCredentialPath,
  isTier0ProtectedRelativePath,
  normalizePolicySegment,
  prepareWorkspaceReadDenials,
  resolveDefaultDeniedHostReadPaths,
  resolveWorkspacePath,
  type PathProtectionTier,
  type ResolveWorkspacePathOptions,
  type WorkspacePath,
  type WorkspaceReadDenialMatcher
}
