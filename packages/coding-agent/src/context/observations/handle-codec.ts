/** @internal */
const OBSERVATION_HANDLE_HEX_RE = /^[a-f0-9]{24}$/i

const OBSERVATION_HANDLE_EXTRACT_RE =
  /ReadToolResult\s+handles=([^\s,.)\]}>;]+(?:\s*,\s*[^\s,.)\]}>;]+)*)|ReadToolResult\s+handle=([a-f0-9]{24})(?![a-z0-9])|ReadToolResult\s*\(\s*handle\s*=\s*["']([a-f0-9]{24})["']\s*\)|ReadToolResult\s+with\s+handle\s+["']([a-f0-9]{24})["']|\[handle=([a-f0-9]{24})\]/gi

/** Formats a canonical inline reference pointing to a CAS observation handle. */
function formatObservationHandleRef(handle: string): string {
  return `ReadToolResult handle=${handle}`
}

/** Formats a canonical eviction-landmark handle tag. */
function formatLandmarkHandleTag(handle: string): string {
  return `[handle=${handle}]`
}

/**
 * Extracts deduplicated lowercase 24-hex CAS observation handles across all
 * canonical spill, fold, and landmark reference formats:
 * 1. `ReadToolResult handle=<hex>`
 * 2. `ReadToolResult handles=<hex1>,<hex2>,...`
 * 3. `ReadToolResult(handle="<hex>")`
 * 4. `ReadToolResult with handle "<hex>"`
 * 5. `[handle=<hex>]`
 */
function extractObservationHandles(text: string): string[] {
  const handles: string[] = []
  const seen = new Set<string>()
  const record = (candidate: string): void => {
    const normalized = candidate.toLowerCase()
    if (!seen.has(normalized)) {
      seen.add(normalized)
      handles.push(normalized)
    }
  }

  for (const match of text.matchAll(OBSERVATION_HANDLE_EXTRACT_RE)) {
    const multi = match[1]
    if (multi !== undefined) {
      for (const raw of multi.split(',')) {
        const candidate = raw.trim()
        if (OBSERVATION_HANDLE_HEX_RE.test(candidate)) {
          record(candidate)
        }
      }
      continue
    }
    const single = match[2] ?? match[3] ?? match[4] ?? match[5]
    if (single !== undefined) {
      record(single)
    }
  }

  return handles
}

export {
  OBSERVATION_HANDLE_HEX_RE,
  extractObservationHandles,
  formatLandmarkHandleTag,
  formatObservationHandleRef
}
