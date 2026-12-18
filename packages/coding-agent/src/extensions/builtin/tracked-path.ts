import { relative, resolve } from 'node:path'
import * as z from 'zod'

export const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})

export function canonicalizeTrackedPath(cwd: string | null | undefined, filePath: string): string {
  const normalized = cwd
    ? resolve(cwd, filePath)
    : filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

export function formatDisplayPath(cwd: string | null | undefined, filePath: string): string {
  if (!cwd) return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const rel = relative(cwd, resolve(cwd, filePath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : filePath.replaceAll('\\', '/')
}
