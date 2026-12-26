import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import { IpcError, ipcErr, ipcOk, isIpcError, unwrapIpcResult } from '../ipc-result'
import { createIpcResultSchema, SerializedIpcErrorSchema } from './ipc-result'

describe('IpcResult and IpcError', () => {
  it('user receives an IPC error when serialized across processes, then code, message, and details round-trip', () => {
    const original = new IpcError('CONFLICT', 'Session revision mismatch.', {
      expected: 2,
      actual: 3
    })
    const wire = SerializedIpcErrorSchema.parse(JSON.parse(JSON.stringify(original.toSerialized())))
    const restored = IpcError.fromSerialized(wire)

    expect(isIpcError(restored)).toBe(true)
    expect(isIpcError(new Error('plain'))).toBe(false)
    expect(restored.name).toBe('IpcError')
    expect(restored.code).toBe('CONFLICT')
    expect(restored.message).toBe('Session revision mismatch.')
    expect(restored.details).toEqual({ expected: 2, actual: 3 })
  })

  it('user unwraps an IPC envelope when the channel succeeds or fails, then data returns or IpcError throws', () => {
    const schema = createIpcResultSchema(z.object({ count: z.number().int() }))

    const okEnvelope = schema.parse(ipcOk({ count: 4 }))
    expect(unwrapIpcResult(okEnvelope)).toEqual({ count: 4 })

    const errEnvelope = schema.parse(ipcErr('NOT_FOUND', 'Session missing.'))
    let thrown: IpcError | undefined
    try {
      unwrapIpcResult(errEnvelope)
    } catch (cause) {
      if (isIpcError(cause)) thrown = cause
    }
    expect(thrown).toBeInstanceOf(IpcError)
    expect(thrown?.code).toBe('NOT_FOUND')
    expect(thrown?.message).toBe('Session missing.')
    expect(thrown?.details).toBeUndefined()
  })

  it('user sends malformed IPC error payloads when validated, then extra keys and blank codes are rejected', () => {
    expect(SerializedIpcErrorSchema.safeParse({ code: '  ', message: 'fail' }).success).toBe(false)
    expect(SerializedIpcErrorSchema.safeParse({ code: 'INTERNAL', message: '' }).success).toBe(
      false
    )
    expect(
      SerializedIpcErrorSchema.safeParse({
        code: 'INTERNAL',
        message: 'fail',
        extraField: true
      }).success
    ).toBe(false)
  })
})
