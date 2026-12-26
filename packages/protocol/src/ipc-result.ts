import type { JsonValue } from './types/json'

const IPC_ERROR_CODES = [
  'INVALID_REQUEST',
  'INVALID_RESPONSE',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'TIMEOUT',
  'CANCELLED',
  'UNAVAILABLE',
  'INTERNAL'
] as const

type StandardIpcErrorCode = (typeof IPC_ERROR_CODES)[number]

/** Structured, wire-safe IPC error payload preserved across process boundaries. */
type SerializedIpcError = {
  code: string
  message: string
  details?: JsonValue
}

/** Discriminated transport envelope returned across IPC invoke boundaries. */
type IpcResult<T> = { ok: true; data: T } | { ok: false; error: SerializedIpcError }

/** Pure Error subclass carrying structured IPC error metadata across process boundaries. */
class IpcError extends Error {
  readonly code: string
  readonly details?: JsonValue

  constructor(code: string, message: string, details?: JsonValue) {
    super(message)
    this.name = 'IpcError'
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
  }

  toSerialized(): SerializedIpcError {
    if (this.details !== undefined) {
      return { code: this.code, message: this.message, details: this.details }
    }
    return { code: this.code, message: this.message }
  }

  static fromSerialized(error: SerializedIpcError): IpcError {
    return new IpcError(error.code, error.message, error.details)
  }
}

function isIpcError(cause: unknown): cause is IpcError {
  return cause instanceof IpcError
}

function ipcOk<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function ipcErr(code: string, message: string, details?: JsonValue): IpcResult<never> {
  const error: SerializedIpcError =
    details !== undefined ? { code, message, details } : { code, message }
  return { ok: false, error }
}

function unwrapIpcResult<T>(result: IpcResult<T>): T {
  if (result.ok) return result.data
  throw IpcError.fromSerialized(result.error)
}

export {
  IPC_ERROR_CODES,
  IpcError,
  type IpcResult,
  ipcErr,
  ipcOk,
  isIpcError,
  type SerializedIpcError,
  type StandardIpcErrorCode,
  unwrapIpcResult
}
