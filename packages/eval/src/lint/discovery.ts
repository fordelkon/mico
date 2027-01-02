import { readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import {
  compareCodeUnits,
  isContainedPath,
  isMissingFileError,
  normalizeRelPath
} from '../shared/fs'
import type { DiscoveredTarget } from './types'

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

async function collectFilesRecursively(
  dirPath: string,
  canonicalWorkspace: string
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return []
  }

  const sorted = [...entries].sort((a, b) => compareCodeUnits(a.name, b.name))
  const collected: string[] = []
  for (const entry of sorted) {
    const fullPath = join(dirPath, entry.name)
    let resolvedPath: string
    try {
      resolvedPath = await realpath(fullPath)
    } catch {
      continue
    }
    if (!isContainedPath(canonicalWorkspace, resolvedPath)) continue
    let info
    try {
      info = await stat(resolvedPath)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      const nested = await collectFilesRecursively(fullPath, canonicalWorkspace)
      collected.push(...nested)
    } else if (info.isFile()) {
      collected.push(fullPath)
    }
  }
  return collected
}

async function discoverSkillTargets(
  workspaceDir: string,
  canonicalWorkspace: string
): Promise<DiscoveredTarget[]> {
  const skillRoots = [
    join(workspaceDir, '.agents', 'skills'),
    join(workspaceDir, '.claude', 'skills')
  ]
  const seenCanonical = new Set<string>()
  const targets: DiscoveredTarget[] = []

  const tryRegisterSkillDir = async (skillDir: string): Promise<boolean> => {
    const skillDoc = join(skillDir, 'SKILL.md')
    let canonicalDoc: string
    try {
      canonicalDoc = await realpath(skillDoc)
    } catch {
      return false
    }
    if (!isContainedPath(canonicalWorkspace, canonicalDoc)) return false
    if (!(await isRegularFile(canonicalDoc))) return false
    if (seenCanonical.has(canonicalDoc)) return true
    seenCanonical.add(canonicalDoc)
    targets.push({
      absPath: skillDoc,
      relPath: normalizeRelPath(relative(workspaceDir, skillDoc)),
      category: 'skills'
    })
    return true
  }

  for (const rootDir of skillRoots) {
    let entries
    try {
      entries = await readdir(rootDir, { withFileTypes: true })
    } catch {
      continue
    }
    const candidates = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => compareCodeUnits(a.name, b.name))

    for (const entry of candidates) {
      const candidateDir = join(rootDir, entry.name)
      const registeredDirect = await tryRegisterSkillDir(candidateDir)
      if (registeredDirect) continue

      let canonicalCandidate: string
      try {
        canonicalCandidate = await realpath(candidateDir)
      } catch {
        continue
      }
      if (!isContainedPath(canonicalWorkspace, canonicalCandidate)) continue

      let childEntries
      try {
        childEntries = await readdir(candidateDir, { withFileTypes: true })
      } catch {
        continue
      }
      const nestedCandidates = childEntries
        .filter((child) => child.isDirectory() || child.isSymbolicLink())
        .sort((a, b) => compareCodeUnits(a.name, b.name))
      for (const child of nestedCandidates) {
        await tryRegisterSkillDir(join(candidateDir, child.name))
      }
    }
  }

  return targets
}

async function discoverTargets(workspaceDir: string): Promise<DiscoveredTarget[]> {
  const resolvedRoot = resolve(workspaceDir)
  let canonicalWorkspace: string
  try {
    canonicalWorkspace = await realpath(resolvedRoot)
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return []
    canonicalWorkspace = resolvedRoot
  }

  const targets: DiscoveredTarget[] = []

  for (const instructionFile of ['AGENTS.md', 'CLAUDE.md']) {
    const absPath = join(resolvedRoot, instructionFile)
    if (await isRegularFile(absPath)) {
      targets.push({
        absPath,
        relPath: instructionFile,
        category: 'instructions'
      })
    }
  }

  const settingsPath = join(resolvedRoot, '.claude', 'settings.json')
  if (await isRegularFile(settingsPath)) {
    targets.push({
      absPath: settingsPath,
      relPath: '.claude/settings.json',
      category: 'settings'
    })
  }

  const hooksDir = join(resolvedRoot, '.claude', 'hooks')
  const hookFiles = await collectFilesRecursively(hooksDir, canonicalWorkspace)
  for (const absPath of hookFiles) {
    targets.push({
      absPath,
      relPath: normalizeRelPath(relative(resolvedRoot, absPath)),
      category: 'hooks'
    })
  }

  const skillTargets = await discoverSkillTargets(resolvedRoot, canonicalWorkspace)
  targets.push(...skillTargets)

  return targets
}

export { collectFilesRecursively, discoverSkillTargets, discoverTargets, isRegularFile }
