import { realpath } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import {
  defineAgentTool,
  emitToolOutputDelta,
  ToolPermissionDeniedError,
  type AgentTool,
  type ToolExecutionContext,
  type ToolExecutionResult
} from '../contract/contract'
import { defaultSearchOperations } from '../operations/filesystem'
import type { SearchOperations } from '../operations/types'
import {
  compileWorkspaceReadDenialMatcher,
  isSensitiveCredentialPath,
  resolveWorkspacePath,
  SENSITIVE_CREDENTIAL_EXCLUDE_GLOBS,
  type WorkspaceReadDenialMatcher
} from '../../governance/path-policy'
import { truncateLine } from '../output/truncate'

const MAX_GREP_LINE_CHARS = 500
const MAX_CONCURRENT_PATH_CHECKS = 32

function sortGrepLinesByPath(
  lines: readonly string[],
  mode: 'content' | 'files_with_matches' | 'count'
): string[] {
  if (mode === 'files_with_matches' || mode === 'count') {
    return [...lines].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  }
  const byFile = new Map<string, string[]>()
  for (const line of lines) {
    const sepIdx = line.indexOf(':')
    const key = sepIdx > 0 ? line.slice(0, sepIdx) : line
    const bucket = byFile.get(key)
    if (bucket) bucket.push(line)
    else byFile.set(key, [line])
  }
  const sortedKeys = [...byFile.keys()].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  )
  const ordered: string[] = []
  for (const key of sortedKeys) {
    const bucket = byFile.get(key)
    if (bucket) ordered.push(...bucket)
  }
  return ordered
}

const GlobInputSchema = z.strictObject({
  pattern: z.string().min(1).max(4_096).describe('Glob pattern for filenames, e.g. **/*.ts.'),
  path: z
    .string()
    .min(1)
    .max(4_096)
    .optional()
    .describe('Directory inside the workspace to search. Defaults to the workspace.')
})
type GlobInput = z.infer<typeof GlobInputSchema>

const GlobOutputSchema = z.object({
  pattern: z.string(),
  path: z.string(),
  files: z.array(z.string()),
  totalMatches: z.number().int(),
  returnedMatches: z.number().int(),
  truncated: z.boolean()
})
type GlobOutput = z.infer<typeof GlobOutputSchema>

const GrepInputSchema = z.strictObject({
  pattern: z
    .string()
    .min(1)
    .max(4_096)
    .describe(
      'ripgrep regular expression. Escape regex metacharacters when searching literal text.'
    ),
  path: z
    .string()
    .min(1)
    .max(4_096)
    .optional()
    .describe('File or directory inside the workspace. Defaults to the workspace.'),
  glob: z.string().optional().describe('Filename filter, e.g. *.{ts,tsx}.'),
  type: z.string().optional().describe('ripgrep file type, e.g. js, py, rust.'),
  output_mode: z
    .enum(['content', 'files_with_matches', 'count'])
    .optional()
    .describe(
      'Default files_with_matches. content includes lines; count reports matching line counts per file.'
    ),
  '-i': z.boolean().optional().describe('Case-insensitive matching. Defaults to false.'),
  '-n': z.boolean().optional().describe('Show line numbers in content mode. Defaults to true.'),
  '-A': z.number().int().nonnegative().max(1_000).optional(),
  '-B': z.number().int().nonnegative().max(1_000).optional(),
  '-C': z.number().int().nonnegative().max(1_000).optional(),
  context: z
    .number()
    .int()
    .nonnegative()
    .max(1_000)
    .optional()
    .describe('Lines of context before and after each match.'),
  multiline: z
    .boolean()
    .optional()
    .describe('Allow matches across lines, including dot matching newlines.'),
  head_limit: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Maximum output entries, default 200. Zero disables pagination, within the output byte limit.'
    ),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Number of output entries to skip. Defaults to zero.')
})
type GrepInput = z.infer<typeof GrepInputSchema>

const GrepOutputSchema = z.object({
  pattern: z.string(),
  path: z.string(),
  mode: z.enum(['content', 'files_with_matches', 'count']),
  entries: z.array(z.string()),
  totalMatches: z.number().int(),
  returnedMatches: z.number().int(),
  offset: z.number().int(),
  truncated: z.boolean(),
  totalMatchingLines: z.number().int().optional()
})
type GrepOutput = z.infer<typeof GrepOutputSchema>

type SearchToolOptions = {
  operations?: SearchOperations
  /**
   * When true, directory-scoped Grep appends negative ripgrep globs to exclude
   * sensitive credential files (`.env`, `.env.*`, `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`).
   */
  protectSensitiveReads?: boolean
  /**
   * Files or directories denied for reading. Paths inside this set are blocked when
   * targeted directly and excluded from directory search results.
   */
  deniedReadPaths?: readonly string[]
}

function searchDenials(options: SearchToolOptions, context: ToolExecutionContext) {
  if (!context.deniedReadPaths?.length) return options.deniedReadPaths
  if (!options.deniedReadPaths?.length || context.deniedReadPaths === options.deniedReadPaths)
    return context.deniedReadPaths
  return [...new Set([...options.deniedReadPaths, ...context.deniedReadPaths])]
}

async function resolveSearchTarget(
  path: string | undefined,
  context: ToolExecutionContext,
  deniedReadPaths?: readonly string[]
): Promise<{ resolved: string; canonical: string; target: string }> {
  const workspacePath = await resolveWorkspacePath(context.cwd, path ?? '.', { deniedReadPaths })
  if (workspacePath.isDeniedRead) {
    throw new ToolPermissionDeniedError(
      'Blocked read of denied path. The path is restricted by deniedReadPaths policy and the operation was not executed.'
    )
  }
  return {
    resolved: workspacePath.path,
    canonical: workspacePath.canonical,
    target: relative(context.cwd, workspacePath.path) || '.'
  }
}

function extractGrepLineFilePath(
  line: string,
  mode: 'content' | 'files_with_matches' | 'count',
  lineNumbersEnabled: boolean
): string | null {
  if (mode === 'files_with_matches') return line
  if (mode === 'count') {
    const idx = line.lastIndexOf(':')
    return idx > 0 ? line.slice(0, idx) : line
  }
  if (line === '--') return null
  if (lineNumbersEnabled) {
    const match = /^(.+?)[:-]\d+[:-]/.exec(line)
    if (match) return match[1]
  }
  const colonIdx = line.indexOf(':')
  if (colonIdx > 0) return line.slice(0, colonIdx)
  const dashIdx = line.indexOf('-')
  if (dashIdx > 0) return line.slice(0, dashIdx)
  return line
}

async function tryCanonicalizeFile(absPath: string): Promise<string> {
  try {
    return await realpath(absPath)
  } catch {
    return absPath
  }
}

async function evaluateBlockedFilePaths(
  uniqueFilePaths: readonly string[],
  cwd: string,
  excludeSensitive: boolean,
  denialMatcher: WorkspaceReadDenialMatcher
): Promise<Map<string, boolean>> {
  const decisions = new Map<string, boolean>()
  for (let start = 0; start < uniqueFilePaths.length; start += MAX_CONCURRENT_PATH_CHECKS) {
    const batch = uniqueFilePaths.slice(start, start + MAX_CONCURRENT_PATH_CHECKS)
    await Promise.all(
      batch.map(async (filePath) => {
        const normalizedRel = filePath.replace(/^\.[\\/]/, '')
        const absPath = resolve(cwd, normalizedRel)
        if (excludeSensitive && isSensitiveCredentialPath(absPath)) {
          decisions.set(filePath, true)
          return
        }
        if (
          denialMatcher.hasDenials &&
          denialMatcher.isDeniedTarget({ path: absPath, canonical: absPath })
        ) {
          decisions.set(filePath, true)
          return
        }
        const canonical = await tryCanonicalizeFile(absPath)
        const isSensitiveBlocked =
          excludeSensitive && canonical !== absPath && isSensitiveCredentialPath(canonical)
        const isDeniedBlocked =
          denialMatcher.hasDenials &&
          canonical !== absPath &&
          denialMatcher.isDeniedTarget({ path: absPath, canonical })
        decisions.set(filePath, isSensitiveBlocked || isDeniedBlocked)
      })
    )
  }
  return decisions
}

async function filterDeniedGrepLines(
  lines: readonly string[],
  cwd: string,
  mode: 'content' | 'files_with_matches' | 'count',
  lineNumbersEnabled: boolean,
  excludeSensitive: boolean,
  denialMatcher: WorkspaceReadDenialMatcher
): Promise<string[]> {
  if (!excludeSensitive && !denialMatcher.hasDenials) return [...lines]
  const extractedPaths: Array<string | null> = []
  const uniquePaths = new Set<string>()
  for (const line of lines) {
    const filePath = extractGrepLineFilePath(line, mode, lineNumbersEnabled)
    extractedPaths.push(filePath)
    if (filePath !== null) uniquePaths.add(filePath)
  }
  const decisions = await evaluateBlockedFilePaths(
    [...uniquePaths],
    cwd,
    excludeSensitive,
    denialMatcher
  )
  const kept: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const filePath = extractedPaths[index] ?? null
    if (filePath === null || !decisions.get(filePath)) {
      kept.push(lines[index]!)
    }
  }
  return kept
}

async function filterDeniedGlobFiles(
  files: readonly string[],
  cwd: string,
  denialMatcher: WorkspaceReadDenialMatcher
): Promise<string[]> {
  if (!denialMatcher.hasDenials) return [...files]
  const decisions = await evaluateBlockedFilePaths([...new Set(files)], cwd, false, denialMatcher)
  return files.filter((file) => !decisions.get(file))
}

function publishSearch(
  output: string,
  details: JsonObject,
  context: ToolExecutionContext,
  structuredContent?: JsonObject
): ToolExecutionResult {
  emitToolOutputDelta(context, { stream: 'preview', delta: output })
  if (structuredContent !== undefined) {
    return { output, details, structuredContent }
  }
  return { output, details }
}

function createGlobTool(options: SearchToolOptions = {}): AgentTool<GlobInput, GlobOutput> {
  const operations = options.operations ?? defaultSearchOperations
  return defineAgentTool({
    name: 'Glob',
    description:
      'Find workspace files by glob pattern. Returns filenames sorted by modification time, newest first. Respects ignore files; does not follow symlinks. Results are bounded to 200 paths. Use Grep to search file contents.',
    promptSnippet:
      'Find workspace files matching a glob pattern, sorted by modification time (newest first).',
    promptGuidelines: [
      'Use Glob to locate files by path or filename pattern before reading them.',
      'Results are capped at 200 paths; narrow path or pattern when truncated.'
    ],
    inputSchema: GlobInputSchema,
    outputSchema: GlobOutputSchema,
    codeMode: { namespace: 'tools', method: 'glob', readOnly: true },
    isConcurrencySafe: () => true,
    operation: ({ path }) =>
      path !== undefined ? { kind: 'file-read', path } : { kind: 'read-only' },
    async execute({ pattern, path }, context) {
      const deniedReadPaths = searchDenials(options, context)
      const [{ resolved, target }, denialMatcher] = await Promise.all([
        resolveSearchTarget(path, context, deniedReadPaths),
        compileWorkspaceReadDenialMatcher(context.cwd, deniedReadPaths)
      ])
      if (!(await operations.isDirectory(resolved)))
        throw new Error('Glob path must be a directory. Use Grep or Read for a file.')
      const args = ['--files', '--sortr', 'modified', '--glob', pattern]
      for (const excludeGlob of denialMatcher.buildExcludeGlobs(resolved)) {
        args.push('--glob', excludeGlob)
      }
      args.push('--', target)
      const rawFiles = await operations.runRipgrep(args, context.cwd, context.signal)
      const files = await filterDeniedGlobFiles(rawFiles, context.cwd, denialMatcher)
      const visible = files
        .slice(0, 200)
        .map((file) => file.split(sep).join('/').replace(/^\.\//, ''))
      const lines = [`Found ${files.length} file(s).`, ...visible]
      if (files.length > 200) lines.push('Results truncated. Narrow path or pattern.')
      const details: JsonObject = {
        pattern,
        path: target,
        totalMatches: files.length,
        returnedMatches: visible.length,
        truncated: files.length > 200
      }
      return publishSearch(lines.join('\n'), details, context, {
        ...details,
        files: visible
      })
    }
  })
}

function createGrepTool(options: SearchToolOptions = {}): AgentTool<GrepInput, GrepOutput> {
  const operations = options.operations ?? defaultSearchOperations
  return defineAgentTool({
    name: 'Grep',
    description:
      'Search workspace contents with ripgrep regular expressions. pattern is required. Defaults to case-sensitive filenames-only results; use output_mode="content" for matching lines or "count" for counts. Respects ignore files, skips binary files and does not follow symlinks. Invalid regex, glob or file types return errors. Output is bounded to 1 MiB.',
    promptSnippet: 'Search workspace file contents with ripgrep regular expressions.',
    promptGuidelines: [
      'Prefer Grep over Bash (rg/grep) for searching file contents.',
      'Start with output_mode="files_with_matches" to narrow files, then use output_mode="content" for matching lines.'
    ],
    inputSchema: GrepInputSchema,
    outputSchema: GrepOutputSchema,
    codeMode: { namespace: 'tools', method: 'grep', readOnly: true },
    isConcurrencySafe: () => true,
    operation: ({ path }) =>
      path !== undefined ? { kind: 'file-read', path } : { kind: 'read-only' },
    async execute(input, context) {
      const mode = input.output_mode ?? 'files_with_matches'
      const lineNumbersEnabled = input['-n'] !== false
      const hasContextLines =
        mode === 'content' &&
        (input.context !== undefined ||
          input['-C'] !== undefined ||
          input['-A'] !== undefined ||
          input['-B'] !== undefined)
      // Omit --sort path when safe so ripgrep runs multi-threaded, then sort deterministically in JS.
      const args = hasContextLines
        ? ['--sort', 'path', '--with-filename', '--no-heading']
        : ['--with-filename', '--no-heading']
      if (mode === 'files_with_matches') args.push('--files-with-matches')
      if (mode === 'count') args.push('--count')
      if (mode === 'content') {
        args.push(
          lineNumbersEnabled ? '--line-number' : '--no-line-number',
          '--max-columns',
          String(MAX_GREP_LINE_CHARS),
          '--max-columns-preview'
        )
        const surrounding = input.context ?? input['-C']
        if (surrounding !== undefined) args.push('--context', String(surrounding))
        if (input['-A'] !== undefined) args.push('--after-context', String(input['-A']))
        if (input['-B'] !== undefined) args.push('--before-context', String(input['-B']))
      }
      if (input['-i']) args.push('--ignore-case')
      if (input.multiline) args.push('--multiline', '--multiline-dotall')
      if (input.glob !== undefined) args.push('--glob', input.glob)
      if (input.type !== undefined) args.push('--type', input.type)

      const deniedReadPaths = searchDenials(options, context)
      const [{ resolved, target: targetPath }, denialMatcher] = await Promise.all([
        resolveSearchTarget(input.path, context, deniedReadPaths),
        compileWorkspaceReadDenialMatcher(context.cwd, deniedReadPaths)
      ])
      const needsDirectoryCheck = Boolean(options.protectSensitiveReads || denialMatcher.hasDenials)
      const isDirectoryTarget = needsDirectoryCheck
        ? input.path === undefined || (await operations.isDirectory(resolved))
        : false
      const excludeSensitive = Boolean(options.protectSensitiveReads && isDirectoryTarget)

      // Negative globs are placed AFTER any user-supplied `--glob` so ripgrep always
      // prioritizes credential and denied-path exclusions.
      if (excludeSensitive) {
        for (const excludeGlob of SENSITIVE_CREDENTIAL_EXCLUDE_GLOBS) {
          args.push('--glob', excludeGlob)
        }
      }
      if (isDirectoryTarget && denialMatcher.hasDenials) {
        for (const excludeGlob of denialMatcher.buildExcludeGlobs(resolved)) {
          args.push('--glob', excludeGlob)
        }
      }

      args.push('--regexp', input.pattern, '--', targetPath)
      const rawLines = await operations.runRipgrep(args, context.cwd, context.signal)
      const activeMatcher = isDirectoryTarget
        ? denialMatcher
        : await compileWorkspaceReadDenialMatcher(context.cwd, undefined)
      const filteredLines = await filterDeniedGrepLines(
        rawLines,
        context.cwd,
        mode,
        lineNumbersEnabled,
        excludeSensitive,
        activeMatcher
      )
      const normalizedLines = filteredLines.map((line) =>
        mode === 'content' ? truncateLine(line, MAX_GREP_LINE_CHARS) : line
      )
      const lines = hasContextLines ? normalizedLines : sortGrepLinesByPath(normalizedLines, mode)
      const offset = input.offset ?? 0
      const limit = input.head_limit ?? 200
      const visible = lines.slice(offset, limit === 0 ? undefined : offset + limit)
      const summary =
        lines.length === 0
          ? 'No matches found.'
          : visible.length === 0
            ? 'No entries at this offset.'
            : `Found ${lines.length} result(s).`
      const total =
        mode === 'count'
          ? lines.reduce((sum, line) => sum + Number(line.slice(line.lastIndexOf(':') + 1)), 0)
          : undefined
      const outputLines = [summary, ...visible]
      if (total !== undefined) outputLines.push(`Total matching lines: ${total}.`)
      if (offset + visible.length < lines.length) {
        outputLines.push(
          `More results available. Use offset=${offset + visible.length} or increase head_limit.`
        )
      }
      const details: JsonObject = {
        pattern: input.pattern,
        path: targetPath,
        mode,
        totalMatches: lines.length,
        returnedMatches: visible.length,
        offset,
        truncated: offset + visible.length < lines.length
      }
      if (total !== undefined) details.totalMatchingLines = total
      return publishSearch(outputLines.join('\n'), details, context, {
        ...details,
        entries: visible
      })
    }
  })
}

export { createGlobTool, createGrepTool, type SearchToolOptions }
