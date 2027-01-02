import { CodeDocumentsMaxTextBytes, utf8ByteLength } from '@mico/protocol'
import { ChatDocumentPartSchema } from '@mico/protocol/schemas'
import * as z from 'zod'

const CodeDocumentPartsSchema = z
  .array(ChatDocumentPartSchema)
  .refine(
    (documents) =>
      documents.reduce((total, document) => total + utf8ByteLength(document.text), 0) <=
      CodeDocumentsMaxTextBytes,
    { message: 'Attached documents must not exceed 1 MiB in total.' }
  )

export { CodeDocumentPartsSchema }
