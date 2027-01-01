import { relative, resolve } from 'node:path'
import { safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'

export const FilePathArgumentSchema = z.object({
  file_path: z.string().min(1)
})

export function normalizeRelativePath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
}

export function canonicalizeTrackedPath(cwd: string | null | undefined, filePath: string): string {
  const normalized = cwd ? resolve(cwd, filePath) : normalizeRelativePath(filePath)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

export function formatWorkspaceDisplayPath(
  cwd: string | null | undefined,
  filePath: string
): string {
  if (!cwd) return normalizeRelativePath(filePath)
  const rel = relative(cwd, resolve(cwd, filePath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : filePath.replaceAll('\\', '/')
}

export function parseFilePathArgument(
  argumentsJson: string,
  options?: { readonly normalize?: boolean }
): string | undefined {
  const parsed = FilePathArgumentSchema.safeParse(safeParseJsonObject(argumentsJson))
  if (!parsed.success) return undefined
  return options?.normalize ? normalizeRelativePath(parsed.data.file_path) : parsed.data.file_path
}
