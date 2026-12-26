import { ChatDocumentPartSchema, CodeDocumentsMaxTextBytes } from '@mico/protocol/schemas'
import * as z from 'zod'

const CodeDocumentPartsSchema = z
  .array(ChatDocumentPartSchema)
  .refine(
    (documents) =>
      documents.reduce(
        (total, document) => total + new TextEncoder().encode(document.text).byteLength,
        0
      ) <= CodeDocumentsMaxTextBytes,
    { message: 'Attached documents must not exceed 1 MiB in total.' }
  )

export { CodeDocumentPartsSchema }
