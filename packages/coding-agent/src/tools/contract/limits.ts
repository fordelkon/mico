const MAX_READ_BYTES = 256 * 1024
const MAX_READ_LINES = 2_000
const MAX_WRITE_BYTES = 1024 * 1024
const MAX_BASH_OUTPUT_BYTES = 256 * 1024
const DEFAULT_BASH_TIMEOUT_MS = 120_000

class EditSizeLimitError extends Error {}

function assertEditSize(
  bytes: number,
  subject: 'File' | 'Edited content',
  operation: 'Edit' | 'inspection' = 'Edit'
): void {
  if (bytes > MAX_WRITE_BYTES) {
    throw new EditSizeLimitError(
      `${subject} exceeds the ${MAX_WRITE_BYTES / 1024} KiB ${operation} size limit. Use a smaller file or a targeted script.`
    )
  }
}

export {
  assertEditSize,
  DEFAULT_BASH_TIMEOUT_MS,
  EditSizeLimitError,
  MAX_BASH_OUTPUT_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_WRITE_BYTES
}
