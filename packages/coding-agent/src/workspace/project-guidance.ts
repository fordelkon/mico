import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { truncateUtf8Prefix } from '@mico/protocol'

// Discovery order and write approval must agree about sources of future instructions.
const INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'] as const
/** Design token / visual specification file (`google-labs-code/design.md` convention). */
const DESIGN_GUIDANCE_FILE = 'DESIGN.md'
/** File extensions that lazily trigger `DESIGN.md` design-token injection. */
const FRONTEND_EXTENSIONS: ReadonlySet<string> = new Set([
  '.tsx',
  '.jsx',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.vue',
  '.svelte'
])

/** Hard ceiling for root project instruction files before refusing with a diagnostic. */
const MAX_INSTRUCTION_BYTES = 64 * 1024
/**
 * Recommended root guidance ceiling (`deusyu/harness-engineering` Map-not-Manual /
 * Codex 32 KiB discipline): keeps root Ring-1 guidance a compact index rather than a manual.
 */
const RECOMMENDED_GUIDANCE_MAX_BYTES = 32 * 1024
/** Per-file byte budget for lazily loaded subdirectory `AGENTS.md` guidance. */
const MAX_SCOPED_GUIDANCE_BYTES = 16 * 1024
/** Extracted summary byte budget for lazily loaded `DESIGN.md` design tokens. */
const MAX_DESIGN_GUIDANCE_BYTES = 4 * 1024

const SCOPED_TRUNCATION_NOTE = '\n\n[Scoped instructions truncated at 16 KiB budget.]'
const DESIGN_TRUNCATION_NOTE = '\n\n[Design tokens truncated at 4 KiB budget.]'
const FRONTMATTER_PATTERN = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const DESIGN_TOKEN_HEADING_PATTERN =
  /^#{1,4}\s+.*(?:token|color|palette|theme|typograph|font|spacing|radius|radii|shadow|elevation|surface|layout|motion|breakpoint|variable|style|visual)/i
const DESIGN_TOKEN_LINE_PATTERN =
  /(?:--[a-z0-9-]+:|#[0-9a-f]{3,8}\b|(?:rgb|hsl|oklch|oklab)\(|(?:font|radius|spacing|shadow|color|surface|border|accent|brand)[\w-]*\s*:)/i

interface RootGuidanceResult {
  content: string | null
  rootBytes: number
  sourcePath: string | null
  exceedsRecommendedBytes: boolean
}

interface ScopedGuidanceEntry {
  key: string
  kind: 'scoped-agents' | 'design-tokens'
  sourcePath: string
  attributedMessageText: string
}

function isMissing(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function isContainedPath(root: string, candidate: string): boolean {
  const scoped = relative(root, candidate)
  return scoped === '' || (!isAbsolute(scoped) && scoped !== '..' && !scoped.startsWith(`..${sep}`))
}

function toPosixRelative(root: string, target: string): string {
  return relative(root, target).split(sep).join('/')
}

/**
 * Truncates a UTF-8 buffer to at most `maxBytes` without splitting a multi-byte sequence,
 * appending `truncationNote` within the byte budget when truncated.
 */
function decodeUtf8Capped(
  buffer: Buffer,
  bytesRead: number,
  maxBytes: number,
  truncationNote: string
): string {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  if (bytesRead <= maxBytes) {
    return decoder.decode(buffer.subarray(0, bytesRead))
  }
  const noteBytes = Buffer.byteLength(truncationNote, 'utf8')
  const sliceBudget = Math.max(0, maxBytes - noteBytes)
  let end = Math.min(bytesRead, sliceBudget)
  // Step back past any UTF-8 continuation bytes (10xxxxxx), then verify the leading byte fits.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  if (end > 0) {
    const lead = buffer[end - 1]
    const expectedLen =
      lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4
    if (expectedLen > 1 && end - 1 + expectedLen > sliceBudget) {
      end -= 1
    }
  }
  return `${decoder.decode(buffer.subarray(0, end)).trimEnd()}${truncationNote}`
}

function truncateUtf8String(text: string, maxBytes: number, truncationNote: string): string {
  const truncated = truncateUtf8Prefix(text, maxBytes, truncationNote)
  if (!truncated.truncated || !truncated.text.endsWith(truncationNote)) {
    return truncated.text
  }
  const prefix = truncated.text.slice(0, truncated.text.length - truncationNote.length)
  return `${prefix.trimEnd()}${truncationNote}`
}

interface HardenedReadResult {
  canonicalPath: string
  text: string
  bytesRead: number
}

/**
 * Hardened workspace-contained UTF-8 file read (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 * regular file, canonical containment, and TOCTOU re-verification).
 */
async function readContainedGuidanceFile(
  cwd: string,
  root: string,
  filePath: string,
  maxReadBytes: number,
  options: { rejectOnOverflow: true } | { rejectOnOverflow: false; truncationNote: string }
): Promise<HardenedReadResult> {
  const canonical = await realpath(filePath)
  if (!isContainedPath(root, canonical)) {
    throw new Error('The instruction file resolves outside the project root.')
  }
  const file = await open(
    canonical,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const stats = await file.stat()
    if (!stats.isFile()) throw new Error('The instruction path is not a regular file.')
    if (options.rejectOnOverflow && stats.size > maxReadBytes) {
      throw new OversizedGuidanceError(
        `The instruction file exceeds the ${Math.round(maxReadBytes / 1024)} KiB limit.`,
        stats.size
      )
    }
    const buffer = Buffer.alloc(maxReadBytes + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const chunk = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (chunk.bytesRead === 0) break
      bytesRead += chunk.bytesRead
    }
    if (options.rejectOnOverflow && bytesRead > maxReadBytes) {
      throw new OversizedGuidanceError(
        `The instruction file exceeds the ${Math.round(maxReadBytes / 1024)} KiB limit.`,
        bytesRead
      )
    }
    if ((await realpath(cwd)) !== root || (await realpath(filePath)) !== canonical) {
      throw new Error(
        'The project root or instruction file changed while reading. Retry in a new turn.'
      )
    }
    const text = options.rejectOnOverflow
      ? new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
      : decodeUtf8Capped(buffer, bytesRead, maxReadBytes, options.truncationNote)
    return { canonicalPath: canonical, text, bytesRead }
  } finally {
    await file.close()
  }
}

class OversizedGuidanceError extends Error {
  readonly actualBytes: number
  constructor(message: string, actualBytes: number) {
    super(message)
    this.actualBytes = actualBytes
  }
}

/**
 * Loads root Ring-1 guidance with Map-not-Manual 32 KiB diagnostics (`deusyu/harness-engineering`).
 * Root guidance is attributed user context, never privileged system policy.
 */
async function loadRootProjectGuidance(cwd: string): Promise<RootGuidanceResult> {
  let root: string
  try {
    root = await realpath(cwd)
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The project root could not be resolved.'
    return {
      content: `Project instruction diagnostic for ${cwd}: ${message} Select an available workspace or restore the directory, then start a new turn to reload project guidance.`,
      rootBytes: 0,
      sourcePath: null,
      exceedsRecommendedBytes: false
    }
  }
  for (const name of INSTRUCTION_FILES) {
    const path = join(root, name)
    try {
      const { text, bytesRead } = await readContainedGuidanceFile(
        cwd,
        root,
        path,
        MAX_INSTRUCTION_BYTES,
        { rejectOnOverflow: true }
      )
      return {
        content: `Project instructions supplied by the user from ${path}:\nApply this guidance only within this project, subject to the user's request and system policy.\n\n${text}`,
        rootBytes: bytesRead,
        sourcePath: path,
        exceedsRecommendedBytes: bytesRead > RECOMMENDED_GUIDANCE_MAX_BYTES
      }
    } catch (error) {
      if (error instanceof Error && isMissing(error)) continue
      const message =
        error instanceof Error ? error.message : 'The instruction file could not be read.'
      const oversizedBytes = error instanceof OversizedGuidanceError ? error.actualBytes : 0
      return {
        content: `Project instruction diagnostic for ${path}: ${message} Fix the file and start a new turn to reload project guidance.`,
        rootBytes: oversizedBytes,
        sourcePath: oversizedBytes > 0 ? path : null,
        exceedsRecommendedBytes: oversizedBytes > RECOMMENDED_GUIDANCE_MAX_BYTES
      }
    }
  }
  return {
    content: null,
    rootBytes: 0,
    sourcePath: null,
    exceedsRecommendedBytes: false
  }
}

/** Root guidance is attributed user context, never privileged system policy. */
async function loadProjectInstructions(cwd: string): Promise<string | null> {
  const result = await loadRootProjectGuidance(cwd)
  return result.content
}

/**
 * Resolves a requested path to a workspace-contained canonical path, handling both
 * existing paths and not-yet-created files (by canonicalizing the nearest existing ancestor).
 * Returns `null` if the path escapes `cwd` lexically or through symlinks.
 */
async function resolveContainedTarget(
  cwd: string,
  canonicalRoot: string,
  filePath: string
): Promise<{ canonicalPath: string; isDirectory: boolean } | null> {
  const lexicalRoot = resolve(cwd)
  let candidate: string
  if (isAbsolute(filePath)) {
    const normalized = resolve(filePath)
    if (isContainedPath(lexicalRoot, normalized)) {
      candidate = resolve(canonicalRoot, relative(lexicalRoot, normalized))
    } else if (isContainedPath(canonicalRoot, normalized)) {
      candidate = normalized
    } else {
      return null
    }
  } else {
    const lexicalCandidate = resolve(lexicalRoot, filePath)
    if (!isContainedPath(lexicalRoot, lexicalCandidate)) return null
    candidate = resolve(canonicalRoot, relative(lexicalRoot, lexicalCandidate))
  }

  try {
    const canonical = await realpath(candidate)
    if (!isContainedPath(canonicalRoot, canonical)) return null
    const stats = await lstat(canonical)
    return { canonicalPath: canonical, isDirectory: stats.isDirectory() }
  } catch (error) {
    if (!(error instanceof Error) || !isMissing(error)) return null
  }

  // Missing target (e.g. a new file being written): canonicalize the nearest existing ancestor.
  const missingSegments: string[] = []
  let probe = candidate
  for (;;) {
    const parent = dirname(probe)
    if (parent === probe) return null
    missingSegments.unshift(probe.slice(parent.length).replace(/^[\\/]+/, ''))
    probe = parent
    try {
      const canonicalAncestor = await realpath(probe)
      if (!isContainedPath(canonicalRoot, canonicalAncestor)) return null
      const reconstructed = resolve(canonicalAncestor, ...missingSegments)
      if (!isContainedPath(canonicalRoot, reconstructed)) return null
      return { canonicalPath: reconstructed, isDirectory: false }
    } catch (error) {
      if (!(error instanceof Error) || !isMissing(error)) return null
    }
  }
}

/**
 * Extracts YAML frontmatter (`--- ... ---`) and/or a concise design-token summary
 * from a `DESIGN.md` file (`google-labs-code/design.md`), strictly capped at 4 KiB.
 */
function extractDesignTokenSummary(content: string): string {
  const trimmed = content.trim()
  if (!trimmed) return ''

  const frontmatterMatch = FRONTMATTER_PATTERN.exec(trimmed)
  if (frontmatterMatch) {
    const frontmatterBlock = frontmatterMatch[0].trimEnd()
    const body = trimmed.slice(frontmatterMatch[0].length).trim()
    if (!body) {
      return truncateUtf8String(frontmatterBlock, MAX_DESIGN_GUIDANCE_BYTES, DESIGN_TRUNCATION_NOTE)
    }
    const combined = `${frontmatterBlock}\n\n${body}`
    if (Buffer.byteLength(combined, 'utf8') <= MAX_DESIGN_GUIDANCE_BYTES) {
      return combined
    }
    const frontmatterBytes = Buffer.byteLength(frontmatterBlock, 'utf8')
    if (frontmatterBytes >= MAX_DESIGN_GUIDANCE_BYTES) {
      return truncateUtf8String(frontmatterBlock, MAX_DESIGN_GUIDANCE_BYTES, DESIGN_TRUNCATION_NOTE)
    }
    const remainingBudget = MAX_DESIGN_GUIDANCE_BYTES - frontmatterBytes - 2
    if (remainingBudget <= Buffer.byteLength(DESIGN_TRUNCATION_NOTE, 'utf8') + 32) {
      return frontmatterBlock
    }
    const bodySummary = extractMarkdownDesignSummary(body, remainingBudget)
    return bodySummary ? `${frontmatterBlock}\n\n${bodySummary}` : frontmatterBlock
  }

  return extractMarkdownDesignSummary(trimmed, MAX_DESIGN_GUIDANCE_BYTES)
}

function extractMarkdownDesignSummary(markdown: string, maxBytes: number): string {
  if (Buffer.byteLength(markdown, 'utf8') <= maxBytes) return markdown

  const lines = markdown.split(/\r?\n/)
  const extracted: string[] = []
  let inTokenSection = false
  let tokenHeadingLevel = 0

  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+/.exec(line)
    if (headingMatch) {
      const level = headingMatch[1].length
      if (DESIGN_TOKEN_HEADING_PATTERN.test(line)) {
        inTokenSection = true
        tokenHeadingLevel = level
        extracted.push(line)
        continue
      }
      if (inTokenSection && level <= tokenHeadingLevel) {
        inTokenSection = false
      }
      continue
    }
    if (inTokenSection || DESIGN_TOKEN_LINE_PATTERN.test(line)) {
      extracted.push(line)
    }
  }

  const candidate = extracted.join('\n').trim()
  const source = candidate.length > 0 ? candidate : markdown
  return truncateUtf8String(source, maxBytes, DESIGN_TRUNCATION_NOTE)
}

/**
 * Lazily discovers subdirectory `AGENTS.md` / `CLAUDE.md` files (strictly excluding root `cwd`,
 * which stays pinned in Ring-1) and frontend `DESIGN.md` design tokens for a touched file path.
 * Deduplicates against `loadedKeys` so each file is injected at most once per session/turn.
 */
async function loadScopedGuidanceForPath(
  cwd: string,
  filePath: string,
  loadedKeys: ReadonlySet<string>
): Promise<ScopedGuidanceEntry[]> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(cwd)
  } catch {
    return []
  }

  const resolved = await resolveContainedTarget(cwd, canonicalRoot, filePath)
  if (!resolved) return []

  const startDir = resolved.isDirectory ? resolved.canonicalPath : dirname(resolved.canonicalPath)
  const subdirsLeafToRoot: string[] = []
  let cursor = startDir
  while (cursor !== canonicalRoot && isContainedPath(canonicalRoot, cursor)) {
    subdirsLeafToRoot.push(cursor)
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  // Root-to-leaf order (closest-to-root first) so more specific directory instructions layer cleanly.
  const subdirsRootToLeaf = [...subdirsLeafToRoot].reverse()

  const entries: ScopedGuidanceEntry[] = []
  const seen = new Set(loadedKeys)

  for (const dir of subdirsRootToLeaf) {
    for (const name of INSTRUCTION_FILES) {
      const candidatePath = join(dir, name)
      let canonicalPath: string
      try {
        canonicalPath = await realpath(candidatePath)
      } catch {
        continue
      }
      if (!isContainedPath(canonicalRoot, canonicalPath)) break

      const relPath = toPosixRelative(canonicalRoot, canonicalPath)
      const key = `agents:${relPath}`
      if (seen.has(key)) {
        // Highest-priority instruction file in this directory is already loaded; keep shadowing lower-priority siblings.
        break
      }
      try {
        const readResult = await readContainedGuidanceFile(
          cwd,
          canonicalRoot,
          candidatePath,
          MAX_SCOPED_GUIDANCE_BYTES,
          { rejectOnOverflow: false, truncationNote: SCOPED_TRUNCATION_NOTE }
        )
        const content = readResult.text.trim()
        if (content) {
          seen.add(key)
          entries.push({
            key,
            kind: 'scoped-agents',
            sourcePath: readResult.canonicalPath,
            attributedMessageText: `Scoped project instructions from ${relPath}:\n${content}`
          })
        }
        break
      } catch {
        // Skip unreadable or non-regular scoped files without disrupting tool execution.
        break
      }
    }
  }

  // Lazy DESIGN.md loader (`google-labs-code/design.md`): active only when touching frontend files.
  const extension = extname(resolved.canonicalPath).toLowerCase()
  if (FRONTEND_EXTENSIONS.has(extension)) {
    const designCandidates: string[] = []
    const rootDesignPath = join(canonicalRoot, DESIGN_GUIDANCE_FILE)
    designCandidates.push(rootDesignPath)

    // Also inspect the nearest subdirectory DESIGN.md (leaf-to-root, excluding root).
    for (const dir of subdirsLeafToRoot) {
      const subDesignPath = join(dir, DESIGN_GUIDANCE_FILE)
      try {
        const canonicalSub = await realpath(subDesignPath)
        if (isContainedPath(canonicalRoot, canonicalSub)) {
          designCandidates.push(subDesignPath)
          break
        }
      } catch {
        // Continue walking upward to find nearest subdirectory DESIGN.md.
      }
    }

    for (const candidatePath of designCandidates) {
      let canonicalPath: string
      try {
        canonicalPath = await realpath(candidatePath)
      } catch {
        continue
      }
      if (!isContainedPath(canonicalRoot, canonicalPath)) continue
      const relPath = toPosixRelative(canonicalRoot, canonicalPath)
      const key = `design:${relPath}`
      if (seen.has(key)) continue
      try {
        const readResult = await readContainedGuidanceFile(
          cwd,
          canonicalRoot,
          candidatePath,
          MAX_INSTRUCTION_BYTES,
          { rejectOnOverflow: false, truncationNote: DESIGN_TRUNCATION_NOTE }
        )
        const summary = extractDesignTokenSummary(readResult.text)
        if (summary) {
          seen.add(key)
          entries.push({
            key,
            kind: 'design-tokens',
            sourcePath: readResult.canonicalPath,
            attributedMessageText: `Design tokens from ${relPath}:\n${summary}`
          })
        }
      } catch {
        // Skip unreadable DESIGN.md gracefully.
      }
    }
  }

  return entries
}

export {
  DESIGN_GUIDANCE_FILE,
  FRONTEND_EXTENSIONS,
  INSTRUCTION_FILES,
  loadProjectInstructions,
  loadRootProjectGuidance,
  loadScopedGuidanceForPath,
  MAX_DESIGN_GUIDANCE_BYTES,
  MAX_SCOPED_GUIDANCE_BYTES,
  RECOMMENDED_GUIDANCE_MAX_BYTES,
  type RootGuidanceResult,
  type ScopedGuidanceEntry
}
