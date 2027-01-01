import { defineExtension, type Extension } from '../types'
import { resolveSessionKey } from './session-key'
import { FilePathArgumentSchema, canonicalizeTrackedPath } from '../../workspace/fs/tracked-path'
import * as z from 'zod'

const EditResultDetailsSchema = z.object({
  diff: z.string().optional(),
  matchMode: z.enum(['exact', 'fuzzy']).optional(),
  firstChangedLine: z.number().optional()
})

export interface EditFeedbackAndBreakerOptions {
  readonly includeWindowedDiff?: boolean
  readonly maxDiffChars?: number
  readonly maxConsecutiveFailures?: number
}

/**
 * Surfaces Edit's windowed diff and fuzzy-match indicator directly in tool output and enforces
 * a per-session, canonical-path 2-strike edit circuit breaker to stop blind edit-mismatch loops
 * without penalizing denied/validation errors.
 */
export function createEditFeedbackAndBreakerExtension(
  options: EditFeedbackAndBreakerOptions = {}
): Extension {
  const includeWindowedDiff = options.includeWindowedDiff ?? true
  const maxDiffChars = options.maxDiffChars ?? 1_800
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 2
  const failuresBySession = new Map<string, Map<string, number>>()

  const getFailureMap = (sessionId?: string): Map<string, number> => {
    const key = resolveSessionKey(sessionId)
    let map = failuresBySession.get(key)
    if (!map) {
      map = new Map<string, number>()
      failuresBySession.set(key, map)
    }
    return map
  }

  return defineExtension({
    name: 'edit-feedback-and-breaker',
    setup(api) {
      api.onBeforeTurn((event) => {
        failuresBySession.set(resolveSessionKey(event.sessionId), new Map())
      })

      api.onAfterTurn((event) => {
        failuresBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolCall((event) => {
        if (event.toolName !== 'Edit') return { action: 'allow' }
        const parsed = FilePathArgumentSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        const key = canonicalizeTrackedPath(event.cwd, parsed.data.file_path)
        const failures = getFailureMap(event.sessionId).get(key) ?? 0
        if (failures >= maxConsecutiveFailures) {
          return {
            action: 'block',
            reason: `Edit circuit breaker: "${parsed.data.file_path}" failed ${failures} consecutive edits. Call Read on "${parsed.data.file_path}" to inspect exact current lines before retrying Edit, or use Write for a clean file update.`
          }
        }
        return { action: 'allow' }
      })

      api.onToolResult((event) => {
        const parsedInput = FilePathArgumentSchema.safeParse(event.input)
        const pathKey = parsedInput.success
          ? canonicalizeTrackedPath(event.cwd, parsedInput.data.file_path)
          : null
        const failureMap = getFailureMap(event.sessionId)

        if (event.toolName === 'Read' || event.toolName === 'Write') {
          if (!event.isError && pathKey) {
            failureMap.delete(pathKey)
          }
          return
        }

        if (event.toolName !== 'Edit') return

        if (event.isError) {
          const isContentFailure =
            event.errorKind !== 'blocked' &&
            event.errorKind !== 'denied' &&
            event.errorKind !== 'validation'
          if (pathKey && isContentFailure) {
            failureMap.set(pathKey, (failureMap.get(pathKey) ?? 0) + 1)
          }
          return
        }

        if (pathKey) failureMap.delete(pathKey)
        if (!includeWindowedDiff || event.details === undefined) return

        const details = EditResultDetailsSchema.safeParse(event.details)
        if (!details.success || !details.data.diff) return

        const modeNote =
          details.data.matchMode === 'fuzzy'
            ? ' (matched via fuzzy whitespace/punctuation normalization)'
            : ''
        const diffBody =
          details.data.diff.length > maxDiffChars
            ? `${details.data.diff.slice(0, maxDiffChars)}\n[diff truncated]`
            : details.data.diff
        return {
          output: `${event.output}${modeNote}\n\n${diffBody}`
        }
      })
    }
  })
}
