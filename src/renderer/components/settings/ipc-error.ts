import * as z from 'zod'

const stringSchema = z.string()

/**
 * Strips Electron's IPC invocation prefix from thrown error causes so settings
 * views surface concise, user-readable messages without internal channel names.
 */
function cleanIpcMessage(cause: unknown, fallback: string): string {
  const parsedString = stringSchema.safeParse(cause)
  const raw = parsedString.success ? parsedString.data : cause instanceof Error ? cause.message : ''
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
  return cleaned.trim() || fallback
}

export { cleanIpcMessage }
