import { isIpcError } from '@mico/protocol'

/**
 * Strips Electron's IPC invocation prefix from thrown error causes so settings
 * views surface concise, user-readable messages without internal channel names.
 */
function cleanIpcMessage(cause: unknown, fallback: string): string {
  const raw = isIpcError(cause)
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : Object.prototype.toString.call(cause) === '[object String]'
        ? String(cause)
        : ''
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
  return cleaned.trim() || fallback
}

export { cleanIpcMessage }
