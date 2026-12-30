import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { StoredSkillEntry } from '@main/data/catalog'
import { type createSkillSnapshot, unsafeKnowledgeReason } from '@mico/agent-runtime'
import { SkillNameSchema } from '@mico/protocol/schemas'
import { isPathStrictlyInside, isPathWithinOrEqual } from './inspector/path-containment'

export type SkillResource = { path: string; data: Buffer; executable: boolean }

export type WorkspaceSkillMetadata = Awaited<
  ReturnType<typeof createSkillSnapshot>
>['skills'][number]

type MutableWorkspaceSkillEntry = {
  skillId: string
  name: string
  source: WorkspaceSkillMetadata['source']
  canonicalPath: string
  baseDirectory: string
  dev: string
  ino: string
  mtimeMs: number
  size: number
  contentHash: string
  description: string
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  trustGrade: NonNullable<WorkspaceSkillMetadata['trustGrade']>
  userInvocable: boolean
  disableModelInvocation: boolean
  bodyLines: number
  lintWarnings?: WorkspaceSkillMetadata['lintWarnings']
  collisions?: WorkspaceSkillMetadata['collisions']
}

export function isEnoentError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

/**
 * Ensures every existing segment between `realOwner` and `lexicalTarget` stays canonically
 * inside `realOwner` and rejects dangling symlinks or escaping links before any write or mkdir.
 */
export async function assertAncestorsContained(
  realOwner: string,
  lexicalTarget: string
): Promise<void> {
  if (!isPathStrictlyInside(realOwner, lexicalTarget)) {
    throw new Error('Skill path escapes its allowed root directory.')
  }
  const rel = relative(realOwner, lexicalTarget)
  const segments = rel.split(sep).filter(Boolean)
  let cursor = realOwner
  for (const segment of segments) {
    cursor = join(cursor, segment)
    try {
      const info = await lstat(cursor)
      if (info.isSymbolicLink()) {
        let resolved: string
        try {
          resolved = await realpath(cursor)
        } catch {
          throw new Error('Skill path cannot traverse a broken symbolic link.')
        }
        if (!isPathWithinOrEqual(realOwner, resolved)) {
          throw new Error('Skill path escapes its allowed root directory.')
        }
      } else {
        const resolved = await realpath(cursor)
        if (!isPathWithinOrEqual(realOwner, resolved)) {
          throw new Error('Skill path escapes its allowed root directory.')
        }
      }
    } catch (error) {
      if (error instanceof Error && isEnoentError(error)) return
      throw error
    }
  }
}

export async function checkContainedDirectoryExists(
  owner: string,
  targetDir: string
): Promise<boolean> {
  try {
    const canonicalOwner = await realpath(owner)
    const canonicalTarget = await realpath(targetDir)
    if (!isPathStrictlyInside(canonicalOwner, canonicalTarget)) return false
    return (await stat(canonicalTarget)).isDirectory()
  } catch {
    return false
  }
}

export async function readBoundedUtf8File(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw new Error('Selected skill file must be a regular file.')
    }
    if (fileStat.size > maxBytes) {
      throw new Error(`Skill file exceeds the ${Math.ceil(maxBytes / 1024)} KiB limit.`)
    }
    const cap = Math.min(fileStat.size, maxBytes) + 1
    let buffer = Buffer.alloc(Math.max(cap, 1))
    let bytesRead = 0
    while (true) {
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
        if (result.bytesRead === 0) break
        bytesRead += result.bytesRead
      }
      if (bytesRead < buffer.length || buffer.length > maxBytes) break
      const expanded = Buffer.alloc(maxBytes + 1)
      buffer.copy(expanded, 0, 0, bytesRead)
      buffer = expanded
    }
    if (bytesRead > maxBytes) {
      throw new Error(`Skill file exceeds the ${Math.ceil(maxBytes / 1024)} KiB limit.`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
    } catch (error) {
      throw new Error('Skill file must contain valid UTF-8 text.', { cause: error })
    }
    if (text.includes('\0')) {
      throw new Error('Skill file must not contain NUL bytes.')
    }
    return text
  } finally {
    await handle.close()
  }
}

/** Only files in a folder selected by the native picker can accompany an import. */
export async function readSkillResources(root: string): Promise<SkillResource[]> {
  const resources: SkillResource[] = []
  const directories = [root]
  let remaining = 16 * 1024 * 1024
  for (const directory of directories) {
    if (relative(root, await realpath(directory)) !== relative(root, directory)) {
      throw new Error('Skill folder changed during import. Select the original folder again.')
    }
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && item.name.toLowerCase() === 'skill.md') continue
      if (item.name === '.git') continue
      if (directories.length + resources.length > 512) {
        throw new Error('This skill contains too many files. Choose a smaller skill folder.')
      }
      const path = join(directory, item.name)
      if (item.isDirectory()) {
        directories.push(path)
        continue
      }
      if (!item.isFile() || !isPathStrictlyInside(root, await realpath(path))) {
        throw new Error('Skill folders must contain regular files only. Remove links and retry.')
      }
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > remaining) {
          throw new Error('Select a skill folder with at most 16 MiB of supporting files.')
        }
        const data = Buffer.alloc(info.size)
        let offset = 0
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
          if (!bytesRead) throw new Error('A skill resource changed. Import the folder again.')
          offset += bytesRead
        }
        const unsafe = unsafeKnowledgeReason([
          item.name,
          data.includes(0) ? '' : data.toString('utf8')
        ])
        if (unsafe) throw new Error(`Cannot import ${item.name}. ${unsafe}`)
        remaining -= data.length
        resources.push({ path: relative(root, path), data, executable: Boolean(info.mode & 0o111) })
      } finally {
        await file.close()
      }
    }
  }
  return resources
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && isEnoentError(error)) return false
    throw error
  }
}

export async function verifyWritableRoot(owner: string, root: string): Promise<void> {
  await assertAncestorsContained(owner, root)
  for (const path of [dirname(root), root]) {
    if ((await pathExists(path)) && (await lstat(path)).isSymbolicLink()) {
      throw new Error('The skill source is linked to another directory and is read-only.')
    }
  }
}

export function deriveFallbackSkillName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 64)
  return SkillNameSchema.safeParse(slug).success ? slug : 'imported-skill'
}

export function toStoredSkillEntry(skill: WorkspaceSkillMetadata): StoredSkillEntry {
  const entry: MutableWorkspaceSkillEntry = {
    skillId: skill.id,
    name: skill.name,
    source: skill.source,
    canonicalPath: skill.canonicalPath ?? join(skill.baseDirectory, 'SKILL.md'),
    baseDirectory: skill.baseDirectory,
    dev: skill.statIdentity ? skill.statIdentity.dev.toString() : '0',
    ino: skill.statIdentity ? skill.statIdentity.ino.toString() : '0',
    mtimeMs: skill.statIdentity?.mtimeMs ?? 0,
    size: skill.statIdentity ? Number(skill.statIdentity.size) : 0,
    contentHash: skill.contentHash ?? '',
    description: skill.description,
    trustGrade: skill.trustGrade ?? 'SAFE',
    userInvocable: skill.userInvocable,
    disableModelInvocation: skill.disableModelInvocation,
    bodyLines: skill.bodyLines ?? 0
  }
  if (skill.whenToUse !== undefined) entry.whenToUse = skill.whenToUse
  if (skill.whenNotToUse !== undefined) entry.whenNotToUse = skill.whenNotToUse
  if (skill.excludes !== undefined) entry.excludes = skill.excludes
  if (skill.domain !== undefined) entry.domain = skill.domain
  if (skill.tags !== undefined) entry.tags = skill.tags
  if (skill.lintWarnings !== undefined) entry.lintWarnings = skill.lintWarnings
  if (skill.collisions !== undefined) entry.collisions = skill.collisions
  return entry
}
