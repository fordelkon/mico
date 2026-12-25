import { MAX_WRITE_BYTES } from '../contract'

class EditSizeLimitError extends Error {}

function assertEditSize(
  bytes: number,
  subject: 'File' | 'Edited content',
  operation: 'Edit' | 'HashlineEdit' | 'inspection' = 'Edit'
): void {
  if (bytes > MAX_WRITE_BYTES) {
    throw new EditSizeLimitError(
      `${subject} exceeds the ${MAX_WRITE_BYTES / 1024} KiB ${operation} size limit. Use a smaller file or a targeted script.`
    )
  }
}

export { assertEditSize, EditSizeLimitError }
