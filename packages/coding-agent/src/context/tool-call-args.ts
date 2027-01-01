import { safeParseJsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { normalizeRelativePath } from '../workspace/fs/tracked-path'

const OptionalTrimmedStringSchema = z.string().trim().min(1).optional().catch(undefined)
const OptionalNonBlankStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0)
  .optional()
  .catch(undefined)

const ToolCallTargetArgsSchema = z.object({
  file_path: OptionalTrimmedStringSchema,
  path: OptionalTrimmedStringSchema,
  command: OptionalNonBlankStringSchema,
  pattern: OptionalNonBlankStringSchema,
  query: OptionalNonBlankStringSchema,
  handle: OptionalTrimmedStringSchema,
  archivedArguments: OptionalTrimmedStringSchema
})

const ReadSliceArgsSchema = z.object({
  offset: z.number().int().optional(),
  limit: z.number().int().optional()
})

interface ToolCallTargetArgs {
  readonly filePath?: string
  readonly path?: string
  readonly command?: string
  readonly pattern?: string
  readonly query?: string
  readonly handle?: string
  readonly archivedArguments?: string
}

interface ReadSliceArgs {
  readonly filePath: string
  readonly offset?: number
  readonly limit?: number
  readonly isFullRead: boolean
}

const EMPTY_TOOL_CALL_TARGET_ARGS: ToolCallTargetArgs = Object.freeze({})

/**
 * Parses common target fields (`file_path`, `path`, `command`, `pattern`,
 * `query`, `handle`, `archivedArguments`) from a tool call's JSON arguments in
 * one tolerant pass so malformed sibling fields fall back cleanly.
 */
function parseToolCallTargetArgs(argumentsJson: string): ToolCallTargetArgs {
  const raw = safeParseJsonObject(argumentsJson)
  if (!raw) return EMPTY_TOOL_CALL_TARGET_ARGS
  const parsed = ToolCallTargetArgsSchema.safeParse(raw)
  if (!parsed.success) return EMPTY_TOOL_CALL_TARGET_ARGS
  const { file_path, path, command, pattern, query, handle, archivedArguments } = parsed.data
  if (
    file_path === undefined &&
    path === undefined &&
    command === undefined &&
    pattern === undefined &&
    query === undefined &&
    handle === undefined &&
    archivedArguments === undefined
  ) {
    return EMPTY_TOOL_CALL_TARGET_ARGS
  }
  return {
    filePath: file_path,
    path,
    command,
    pattern,
    query,
    handle,
    archivedArguments
  }
}

/**
 * Parses `Read` tool arguments into a normalized path plus optional integer slice
 * bounds (`offset`, `limit`), rejecting malformed slice fields conservatively so
 * partial reads are never mistaken for full-file reads.
 */
function parseReadSliceArgs(argumentsJson: string): ReadSliceArgs | undefined {
  const raw = safeParseJsonObject(argumentsJson)
  if (!raw) return undefined
  const filePath = OptionalTrimmedStringSchema.parse(raw.file_path)
  if (!filePath) return undefined
  const slice = ReadSliceArgsSchema.safeParse(raw)
  if (!slice.success) return undefined
  const { offset, limit } = slice.data
  return {
    filePath: normalizeRelativePath(filePath),
    offset,
    limit,
    isFullRead: offset === undefined && limit === undefined
  }
}

export type { ReadSliceArgs, ToolCallTargetArgs }
export { parseReadSliceArgs, parseToolCallTargetArgs }
