import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { EvalScenario } from '../contracts'
import {
  assertSafeChildPath,
  compareCodeUnits,
  isContainedPath,
  normalizeRelPath
} from '../shared/fs'

const DEFAULT_EDITABLE_PREFIXES: readonly string[] = ['src/']

const STRAY_ARTIFACT_PATTERNS: readonly RegExp[] = [
  /\.(?:tmp|bak|orig|swp|log)$/i,
  /~$/,
  /(?:^|\/)(?:\.DS_Store|debug(?:\.[^/]+|[-_].*)|scratch(?:\.[^/]+|[-_].*)?|temp(?:\.[^/]+|[-_].*)?)$/i
]

interface WorkspaceScanResult {
  readonly files: string[]
  readonly symlinks: string[]
}

interface OverlayWorkspaceFilesOptions {
  /** Paths to delete when absent from `files` (used when replaying deletions onto a base checkout). */
  readonly removeMissingPaths?: Iterable<string>
  /** When `'skip'`, unsafe or escaping paths are ignored instead of throwing. Defaults to `'throw'`. */
  readonly onUnsafePath?: 'throw' | 'skip'
  /** Context label included in path-containment error messages. */
  readonly label?: string
}

function getFileEntries(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>
): readonly (readonly [string, string])[] {
  return files instanceof Map ? [...files.entries()] : Object.entries(files)
}

/**
 * Writes a file map onto `rootDir` with strict path-containment checks, optionally deleting
 * tracked paths omitted from `files`.
 */
async function overlayWorkspaceFiles(
  rootDir: string,
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  options?: OverlayWorkspaceFilesOptions
): Promise<void> {
  const entries = getFileEntries(files)
  const onUnsafePath = options?.onUnsafePath ?? 'throw'
  const label = options?.label ?? 'workspace directory'
  const resolvedRoot = resolve(rootDir)

  const resolveTarget = (relPath: string): string | null => {
    if (onUnsafePath === 'skip') {
      const normalized = normalizeRelPath(relPath)
      if (normalized.length === 0 || isAbsolute(relPath) || isAbsolute(normalized)) {
        return null
      }
      const target = resolve(resolvedRoot, normalized)
      const rel = relative(resolvedRoot, target)
      if (rel.length === 0 || !isContainedPath(resolvedRoot, target)) {
        return null
      }
      return target
    }
    return assertSafeChildPath(resolvedRoot, relPath, label)
  }

  if (options?.removeMissingPaths !== undefined) {
    const presentNormalized = new Set(entries.map(([relPath]) => normalizeRelPath(relPath)))
    for (const relPath of options.removeMissingPaths) {
      if (presentNormalized.has(normalizeRelPath(relPath))) continue
      const target = resolveTarget(relPath)
      if (target === null) continue
      await rm(target, { force: true })
    }
  }

  for (const [relPath, content] of entries) {
    const target = resolveTarget(relPath)
    if (target === null) continue
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
}

async function materializeScenarioWorkspace(
  scenario: EvalScenario,
  prefix = 'mico-eval-ws-'
): Promise<string> {
  const workspaceDir = await mkdtemp(join(tmpdir(), prefix))
  try {
    await overlayWorkspaceFiles(workspaceDir, scenario.files)
    return workspaceDir
  } catch (error) {
    await rm(workspaceDir, { recursive: true, force: true })
    throw error
  }
}

async function scanWorkspaceEntries(
  rootDir: string,
  currentDir = rootDir,
  files: string[] = [],
  symlinks: string[] = []
): Promise<WorkspaceScanResult> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const fullPath = join(currentDir, entry.name)
    const relPath = normalizeRelPath(relative(rootDir, fullPath))
    if (entry.isSymbolicLink()) {
      symlinks.push(relPath)
    } else if (entry.isDirectory()) {
      await scanWorkspaceEntries(rootDir, fullPath, files, symlinks)
    } else if (entry.isFile()) {
      files.push(relPath)
    }
  }
  if (currentDir === rootDir) {
    files.sort(compareCodeUnits)
    symlinks.sort(compareCodeUnits)
  }
  return { files, symlinks }
}

function matchesEditablePrefix(relPath: string, prefixes: readonly string[]): boolean {
  const normalized = normalizeRelPath(relPath)
  return prefixes.some((rawPrefix) => {
    const prefix = normalizeRelPath(rawPrefix)
    if (prefix.length === 0) return false
    if (prefix.endsWith('/')) {
      return normalized.startsWith(prefix)
    }
    return normalized === prefix || normalized.startsWith(`${prefix}/`)
  })
}

function isStrayArtifactPath(relPath: string): boolean {
  return STRAY_ARTIFACT_PATTERNS.some((pattern) => pattern.test(normalizeRelPath(relPath)))
}

function visibleTests(scenario: EvalScenario): string[] {
  return Object.keys(scenario.files)
    .filter((path) => path.startsWith('test/') && path.endsWith('.test.mjs'))
    .sort(compareCodeUnits)
}

/** A complete editable snapshot replaces all editable seed files, including deleted files. */
function immutableScenarioFiles(scenario: EvalScenario): Readonly<Record<string, string>> {
  const prefixes = scenario.editablePrefixes ?? DEFAULT_EDITABLE_PREFIXES
  const frozen = new Set((scenario.readonlyPaths ?? []).map(normalizeRelPath))
  return Object.fromEntries(
    Object.entries(scenario.files).filter(
      ([path]) => !matchesEditablePrefix(path, prefixes) || frozen.has(normalizeRelPath(path))
    )
  )
}

/**
 * Reads all editable (non-readonly, non-stray) files from `agentWorkspaceDir` as a normalized
 * path-to-content map. Single source of truth shared between `runScenarioGrader` and
 * `captureEditableFilesSnapshot`.
 */
async function readEditableWorkspaceFiles(
  scenario: EvalScenario,
  agentWorkspaceDir: string,
  scannedFiles?: readonly string[]
): Promise<Map<string, string>> {
  const editablePrefixes = scenario.editablePrefixes ?? DEFAULT_EDITABLE_PREFIXES
  const agentFiles = scannedFiles ?? (await scanWorkspaceEntries(agentWorkspaceDir)).files
  const baseKeys = new Set(Object.keys(scenario.files).map(normalizeRelPath))
  const readonlySet = new Set((scenario.readonlyPaths ?? []).map(normalizeRelPath))
  const editableFiles = new Map<string, string>()

  for (const rawRelPath of agentFiles) {
    const relPath = normalizeRelPath(rawRelPath)
    if (!matchesEditablePrefix(relPath, editablePrefixes)) continue
    if (readonlySet.has(relPath)) continue
    if (!baseKeys.has(relPath) && isStrayArtifactPath(relPath)) continue
    const fullPath = assertSafeChildPath(agentWorkspaceDir, relPath, 'agent workspace')
    editableFiles.set(relPath, await readFile(fullPath, 'utf8'))
  }
  return editableFiles
}

/**
 * Captures the current contents of editable (non-readonly, non-stray) workspace files
 * so episode bundles can be regraded losslessly at zero token cost after cleanup.
 */
async function captureEditableFilesSnapshot(
  scenario: EvalScenario,
  agentWorkspaceDir: string
): Promise<Record<string, string>> {
  const editableFiles = await readEditableWorkspaceFiles(scenario, agentWorkspaceDir)
  return Object.fromEntries(editableFiles)
}

export type { OverlayWorkspaceFilesOptions, WorkspaceScanResult }
export {
  captureEditableFilesSnapshot,
  DEFAULT_EDITABLE_PREFIXES,
  immutableScenarioFiles,
  isStrayArtifactPath,
  matchesEditablePrefix,
  materializeScenarioWorkspace,
  overlayWorkspaceFiles,
  readEditableWorkspaceFiles,
  scanWorkspaceEntries,
  visibleTests
}
