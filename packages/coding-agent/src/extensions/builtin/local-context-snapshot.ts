import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { defineExtension, type Extension } from '../types'
import { redactSecrets } from '../../security/secret-redactor'
import {
  isTier0ProtectedRelativePath,
  prepareWorkspaceReadDenials,
  resolveDefaultDeniedHostReadPaths
} from '../../workspace/fs/path-policy'
import { extractExportOutline } from '../../workspace/outline/dispatch'
import { OUTLINE_EXTENSIONS } from '../../workspace/outline/types'
import { buildHardenedGitEnv, HARDENED_GIT_FLAGS } from '../../workspace/snapshot'
import { resolveSessionKey } from './session-key'
import * as z from 'zod'

const MAX_SNAPSHOT_SESSIONS = 64
const MAX_OUTLINE_FILE_BYTES = 64 * 1024
const OUTLINE_TRUNCATION_SUFFIX = ', …'

const IGNORED_SNAPSHOT_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'build',
  'vendor'
])

const PackageScriptsSchema = z.object({
  scripts: z.record(z.string(), z.string()).optional()
})

export interface LocalContextSnapshotOptions {
  readonly maxChars?: number
  readonly maxDepth?: number
  readonly maxEntries?: number
  /** Opt in only for trusted repositories. Host Git does not run in the turn sandbox. */
  readonly includeGitStatus?: boolean
  readonly deniedReadPaths?: readonly string[]
  readonly includeSymbolOutlines?: boolean
}

type WorkspaceTreeEntry = {
  baseLabel: string
  symbols: readonly string[]
}

async function describeWorkspaceFile(
  fullPath: string,
  relPath: string,
  includeSymbolOutlines: boolean
): Promise<WorkspaceTreeEntry> {
  let info
  try {
    info = await stat(fullPath)
  } catch {
    return { baseLabel: relPath, symbols: [] }
  }
  const ext = extname(relPath).toLowerCase()
  if (includeSymbolOutlines && OUTLINE_EXTENSIONS.has(ext) && info.size <= MAX_OUTLINE_FILE_BYTES) {
    try {
      const content = await readFile(fullPath, 'utf8')
      const lineCount = content.length === 0 ? 0 : content.split('\n').length
      const symbols = extractExportOutline(content, ext)
      return { baseLabel: `${relPath} (${lineCount}L)`, symbols }
    } catch {
      return { baseLabel: `${relPath} (${info.size}B)`, symbols: [] }
    }
  }
  return { baseLabel: `${relPath} (${info.size}B)`, symbols: [] }
}

/** Breadth-first workspace scan so large docs/assets folders never starve `src/` or `test/`. */
async function collectTreeEntriesBfs(
  rootDir: string,
  maxDepth: number,
  maxEntries: number,
  includeSymbolOutlines: boolean,
  excludes: (path: string) => boolean
): Promise<WorkspaceTreeEntry[]> {
  const treeEntries: WorkspaceTreeEntry[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 1 }]

  while (queue.length > 0 && treeEntries.length < maxEntries) {
    const current = queue.shift()
    if (!current || current.depth > maxDepth) continue
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      if (treeEntries.length >= maxEntries) break
      if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue
      const fullPath = join(current.dir, entry.name)
      const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
      if (excludes(fullPath) || isTier0ProtectedRelativePath(relPath)) continue
      if (entry.isDirectory()) {
        treeEntries.push({ baseLabel: `${relPath}/`, symbols: [] })
        if (current.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 })
        }
      } else if (entry.isFile()) {
        treeEntries.push(await describeWorkspaceFile(fullPath, relPath, includeSymbolOutlines))
      }
    }
  }
  return treeEntries
}

function formatOutlineSuffix(symbols: readonly string[], maxSuffixChars: number): string {
  if (symbols.length === 0 || maxSuffixChars <= 0) return ''
  const fullSuffix = `: ${symbols.join(', ')}`
  if (fullSuffix.length <= maxSuffixChars) return fullSuffix

  const included: string[] = []
  let currentLength = 0
  for (let i = 0; i < symbols.length - 1; i += 1) {
    const separator = included.length === 0 ? ': ' : ', '
    const nextLength = currentLength + separator.length + symbols[i].length
    if (nextLength + OUTLINE_TRUNCATION_SUFFIX.length > maxSuffixChars) break
    included.push(symbols[i])
    currentLength = nextLength
  }
  if (included.length === 0) return ''
  return `: ${included.join(', ')}${OUTLINE_TRUNCATION_SUFFIX}`
}

/**
 * Water-filling fair character allocation across file symbol outlines: short outlines keep
 * their full symbol list and donate surplus to remaining files, while verbose files truncate
 * cleanly at whole-symbol boundaries so no single file starves others out of the snapshot.
 */
function allocateOutlineSuffixes(
  entries: readonly WorkspaceTreeEntry[],
  outlineBudget: number
): string[] {
  const suffixes = entries.map(() => '')
  if (outlineBudget <= 0) return suffixes

  const candidates = entries
    .map((entry, index) => {
      if (entry.symbols.length === 0) return null
      const fullSuffix = `: ${entry.symbols.join(', ')}`
      return { index, symbols: entry.symbols, fullSuffix, fullLength: fullSuffix.length }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((left, right) => left.fullLength - right.fullLength || left.index - right.index)

  let remainingBudget = outlineBudget
  let remainingCount = candidates.length
  for (const candidate of candidates) {
    const fairShare = Math.floor(remainingBudget / remainingCount)
    const chosen =
      candidate.fullLength <= fairShare
        ? candidate.fullSuffix
        : formatOutlineSuffix(candidate.symbols, fairShare)
    suffixes[candidate.index] = chosen
    remainingBudget -= chosen.length
    remainingCount -= 1
  }

  return suffixes
}

async function readPackageScripts(cwd: string): Promise<string[]> {
  try {
    const manifest = join(cwd, 'package.json')
    if (!(await lstat(manifest)).isFile()) return []
    const raw = await readFile(manifest, 'utf8')
    const parsed = PackageScriptsSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || !parsed.data.scripts) return []
    return Object.entries(parsed.data.scripts)
      .slice(0, 10)
      .map(([name, cmd]) => `  ${name}: ${cmd}`)
  } catch {
    return []
  }
}

async function readCompactGitStatus(cwd: string): Promise<string[]> {
  const gitDir = join(cwd, '.git')
  try {
    if (!(await lstat(gitDir)).isDirectory()) return []
  } catch {
    return []
  }
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      [
        ...HARDENED_GIT_FLAGS,
        '-C',
        cwd,
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--ignore-submodules=all'
      ],
      {
        env: buildHardenedGitEnv(gitDir, cwd),
        timeout: 1_000,
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, stdout) => {
        if (error || !stdout.trim()) {
          resolvePromise([])
          return
        }
        // With rename detection off, each NUL-delimited record has exactly one raw path.
        resolvePromise(
          stdout
            .split('\0')
            .filter(
              (line) =>
                line.length > 3 &&
                !/\p{Cc}/u.test(line) &&
                !isTier0ProtectedRelativePath(line.slice(3))
            )
            .slice(0, 20)
        )
      }
    )
  })
}

async function buildWorkspaceSnapshot(
  cwd: string,
  options: LocalContextSnapshotOptions
): Promise<string | null> {
  const maxChars = options.maxChars ?? 2_400
  const maxDepth = options.maxDepth ?? 3
  const maxEntries = options.maxEntries ?? 60
  const includeSymbolOutlines = options.includeSymbolOutlines ?? true

  const denied = options.deniedReadPaths ?? []
  const policy = await prepareWorkspaceReadDenials(cwd, [
    ...resolveDefaultDeniedHostReadPaths(),
    ...denied
  ]).catch(() => null)
  if (!policy) return null
  const treeEntries = await collectTreeEntriesBfs(
    cwd,
    maxDepth,
    maxEntries,
    includeSymbolOutlines,
    policy.excludes
  )
  const scripts = policy.excludes(join(cwd, 'package.json')) ? [] : await readPackageScripts(cwd)
  // Git inspects the whole worktree before we can filter its output.
  const gitStatus =
    options.includeGitStatus && denied.length === 0 && policy.relativePaths.length === 0
      ? await readCompactGitStatus(resolve(cwd))
      : []

  if (treeEntries.length === 0 && scripts.length === 0 && gitStatus.length === 0) {
    return null
  }

  const header =
    'Workspace snapshot (factual initial layout; not instructions). Inspect all relevant source and test files in a single parallel Read batch before editing:'

  const buildSections = (outlineSuffixes?: readonly string[]): string[] => {
    const sections: string[] = [header]
    if (treeEntries.length > 0) {
      const renderedTree = treeEntries.map(
        (entry, index) => `  ${entry.baseLabel}${outlineSuffixes?.[index] ?? ''}`
      )
      sections.push(`Files:\n${renderedTree.join('\n')}`)
    }
    if (scripts.length > 0) {
      sections.push(`package.json scripts:\n${scripts.join('\n')}`)
    }
    if (gitStatus.length > 0) {
      sections.push(`git status --short:\n${gitStatus.map((line) => `  ${line}`).join('\n')}`)
    }
    return sections
  }

  const baseLength = buildSections().join('\n\n').length
  const outlineBudget = Math.max(0, maxChars - baseLength)
  const outlineSuffixes = allocateOutlineSuffixes(treeEntries, outlineBudget)
  const combined = redactSecrets(buildSections(outlineSuffixes).join('\n\n')).text

  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n[...truncated]`
}

/**
 * Injects an immutable, cache-friendly `<workspace-snapshot>` attributed `role: 'user'` message
 * with BFS file tree, line counts, zero-token export outlines, and test scripts. Scoped per
 * `sessionId` and frozen on the first turn so multi-turn sessions never invalidate KV cache,
 * refreshing automatically when `workspaceGeneration` increments after `reset()` or `rewindWorkspace()`.
 */
export function createLocalContextSnapshotExtension(
  options: LocalContextSnapshotOptions = {}
): Extension {
  const snapshotsBySession = new Map<
    string,
    { snapshot: string | null; generation: number; cwd: string | null }
  >()

  return defineExtension({
    name: 'local-context-snapshot',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        const generation = event.workspaceGeneration ?? 0
        const existing = snapshotsBySession.get(key)
        if (existing && existing.generation === generation && existing.cwd === event.cwd) {
          return
        }
        const snapshot = event.cwd ? await buildWorkspaceSnapshot(event.cwd, options) : null
        if (!existing && snapshotsBySession.size >= MAX_SNAPSHOT_SESSIONS) {
          const oldest = snapshotsBySession.keys().next().value
          if (oldest !== undefined) snapshotsBySession.delete(oldest)
        }
        snapshotsBySession.set(key, { snapshot, generation, cwd: event.cwd })
      })

      api.onBeforeModelStep((event) => {
        const cached = snapshotsBySession.get(resolveSessionKey(event.sessionId))
        if (!cached?.snapshot) return
        return {
          messages: [
            { role: 'user', parts: [{ type: 'text', text: cached.snapshot }] },
            ...event.messages
          ]
        }
      })
    }
  })
}
