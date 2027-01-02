import { describe, expect, it } from 'vitest'
import { IpcError, ipcErr, ipcOk, isIpcError, unwrapIpcResult } from './ipc-result'

describe('IpcResult and IpcError', () => {
  it('user receives an IPC error when serialized across processes, then code, message, and details round-trip', () => {
    const original = new IpcError('CONFLICT', 'Session revision mismatch.', {
      expected: 2,
      actual: 3
    })
    const serialized = original.toSerialized()
    expect(JSON.parse(JSON.stringify(serialized))).toEqual(serialized)

    const restored = IpcError.fromSerialized(structuredClone(serialized))
    expect(isIpcError(restored)).toBe(true)
    expect(isIpcError(new Error('plain'))).toBe(false)
    expect(restored.name).toBe('IpcError')
    expect(restored.code).toBe('CONFLICT')
    expect(restored.message).toBe('Session revision mismatch.')
    expect(restored.details).toEqual({ expected: 2, actual: 3 })

    const minimal = new IpcError('NOT_FOUND', 'Session missing.')
    const minimalSerialized = minimal.toSerialized()
    expect(minimalSerialized).toEqual({ code: 'NOT_FOUND', message: 'Session missing.' })
    expect('details' in minimalSerialized).toBe(false)
    expect(IpcError.fromSerialized(minimalSerialized).details).toBeUndefined()
  })

  it('user unwraps an IPC envelope when the channel succeeds or fails, then data returns or IpcError throws', () => {
    const okEnvelope = ipcOk({ count: 4 })
    expect(okEnvelope).toEqual({ ok: true, data: { count: 4 } })
    expect(unwrapIpcResult(okEnvelope)).toEqual({ count: 4 })

    const errEnvelope = ipcErr('NOT_FOUND', 'Session missing.')
    expect(errEnvelope).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Session missing.' }
    })
    if (errEnvelope.ok) {
      throw new Error('Expected error envelope')
    }
    expect('details' in errEnvelope.error).toBe(false)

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

    const detailedEnvelope = ipcErr('CONFLICT', 'Revision mismatch.', { expected: 2, actual: 3 })
    let detailedThrown: IpcError | undefined
    try {
      unwrapIpcResult(detailedEnvelope)
    } catch (cause) {
      if (isIpcError(cause)) detailedThrown = cause
    }
    expect(detailedThrown).toBeInstanceOf(IpcError)
    expect(detailedThrown?.code).toBe('CONFLICT')
    expect(detailedThrown?.message).toBe('Revision mismatch.')
    expect(detailedThrown?.details).toEqual({ expected: 2, actual: 3 })
  })
})
