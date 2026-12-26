import * as z from 'zod'
import { IPC_ERROR_CODES, type SerializedIpcError } from '../ipc-result'

const StandardIpcErrorCodeSchema = z.enum(IPC_ERROR_CODES)

const SerializedIpcErrorSchema = z.strictObject({
  code: z.string().trim().min(1).max(128),
  message: z.string().min(1).max(4_096),
  details: z.json().optional()
}) satisfies z.ZodType<SerializedIpcError>

function createIpcResultSchema<T extends z.ZodType>(dataSchema: T) {
  return z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), data: dataSchema }),
    z.strictObject({ ok: z.literal(false), error: SerializedIpcErrorSchema })
  ])
}

export { createIpcResultSchema, SerializedIpcErrorSchema, StandardIpcErrorCodeSchema }
