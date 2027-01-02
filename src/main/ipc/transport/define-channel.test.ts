import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { type InvokeChannel, invokeContracts } from '@shared/ipc/contracts'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { type InvokeHandlers, registerInvokeChannels } from './define-channel'

type RegisteredHandler = Parameters<IpcMain['handle']>[1]

function createChannelHarness(
  overrides: Partial<InvokeHandlers> = {},
  windowOf?: (event: IpcMainInvokeEvent) => BrowserWindow
) {
  const registered = new Map<string, RegisteredHandler>()
  // SAFETY: unit tests only verify invoke channel registration, envelope wrapping, and windowOf delegation.
  const fakeWindow = Object.create(null) as BrowserWindow
  // SAFETY: invoke handlers only forward the opaque Electron event object into windowOf and the handler.
  const fakeEvent = Object.create(null) as IpcMainInvokeEvent

  // SAFETY: every key of invokeContracts is populated below before overrides are applied.
  const handlers = {} as InvokeHandlers
  // SAFETY: Object.keys iterates the exact InvokeChannel keys statically enforced by invokeContracts.
  for (const channel of Object.keys(invokeContracts) as InvokeChannel[]) {
    const placeholder = () => {
      throw new Error(`Unhandled test channel ${channel}`)
    }
    // SAFETY: placeholder is only installed on channels not overridden by the test scenario.
    Object.defineProperty(handlers, channel, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: placeholder
    })
  }
  Object.assign(handlers, overrides)

  registerInvokeChannels(
    { handle: (channel, handler) => registered.set(channel, handler) },
    windowOf ?? (() => fakeWindow),
    handlers
  )

  return {
    event: fakeEvent,
    invoke: (channel: InvokeChannel, rawInput?: Parameters<RegisteredHandler>[1]) =>
      registered.get(channel)!(fakeEvent, rawInput)
  }
}

describe('registerInvokeChannels', () => {
  it('user invokes sync and async channels when inputs and outputs are valid, then success IpcResult envelopes return', async () => {
    const { invoke } = createChannelHarness({
      [IpcChannel.WindowControls_IsFocused]: () => true,
      [IpcChannel.WindowControls_Minimize]: () => undefined,
      [IpcChannel.Sessions_Rename]: async ({ sessionId, title }) => ({
        id: sessionId,
        title,
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2
      })
    })

    expect(invoke(IpcChannel.WindowControls_IsFocused)).toEqual({ ok: true, data: true })
    expect(invoke(IpcChannel.WindowControls_Minimize)).toEqual({ ok: true, data: undefined })
    await expect(
      invoke(IpcChannel.Sessions_Rename, { sessionId: 'session-1', title: 'Renamed' })
    ).resolves.toEqual({
      ok: true,
      data: {
        id: 'session-1',
        title: 'Renamed',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2
      }
    })
  })

  it('user sends malformed input when invoking a channel, then an INVALID_INPUT envelope returns without running the handler', () => {
    const renameSpy = vi.fn<InvokeHandlers[IpcChannel.Sessions_Rename]>()
    const memorySpy = vi.fn<InvokeHandlers[IpcChannel.Memory_Source]>()
    const { invoke } = createChannelHarness({
      [IpcChannel.Sessions_Rename]: renameSpy,
      [IpcChannel.Memory_Source]: memorySpy
    })

    expect(invoke(IpcChannel.Sessions_Rename, { sessionId: '', title: '' })).toEqual({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Invalid session rename'
      }
    })
    expect(invoke(IpcChannel.Memory_Source, { invalid: true })).toEqual({
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Invalid request for ${IpcChannel.Memory_Source}`
      }
    })
    expect(renameSpy).not.toHaveBeenCalled()
    expect(memorySpy).not.toHaveBeenCalled()
  })

  it('user invokes a channel when the handler returns malformed output, then an INVALID_OUTPUT envelope returns', async () => {
    const { invoke } = createChannelHarness({
      [IpcChannel.WindowControls_IsFocused]: () => JSON.parse('"not-a-boolean"'),
      [IpcChannel.Chat_GetCapabilities]: async () => JSON.parse('{"invalid":true}')
    })

    expect(invoke(IpcChannel.WindowControls_IsFocused)).toEqual({
      ok: false,
      error: {
        code: 'INVALID_OUTPUT',
        message: `Invalid response for ${IpcChannel.WindowControls_IsFocused}. Restart the application and try again.`
      }
    })
    await expect(invoke(IpcChannel.Chat_GetCapabilities)).resolves.toEqual({
      ok: false,
      error: {
        code: 'INVALID_OUTPUT',
        message: `Invalid response for ${IpcChannel.Chat_GetCapabilities}. Restart the application and try again.`
      }
    })
  })

  it('user calls from an untrusted sender when window authorization fails, then UNTRUSTED_SENDER returns without invoking the handler', () => {
    const focusSpy = vi.fn<InvokeHandlers[IpcChannel.WindowControls_IsFocused]>(() => true)
    const plainHarness = createChannelHarness(
      { [IpcChannel.WindowControls_IsFocused]: focusSpy },
      () => {
        throw new Error('Untrusted IPC sender')
      }
    )

    expect(plainHarness.invoke(IpcChannel.WindowControls_IsFocused)).toEqual({
      ok: false,
      error: {
        code: 'UNTRUSTED_SENDER',
        message: 'Untrusted IPC sender'
      }
    })
    expect(focusSpy).not.toHaveBeenCalled()

    const customCodeHarness = createChannelHarness(
      { [IpcChannel.WindowControls_IsFocused]: focusSpy },
      () => {
        throw new IpcError('FORBIDDEN', 'Origin blocked', { origin: 'https://evil.example' })
      }
    )
    expect(customCodeHarness.invoke(IpcChannel.WindowControls_IsFocused)).toEqual({
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Origin blocked',
        details: { origin: 'https://evil.example' }
      }
    })
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('user triggers a domain IpcError when invoking a channel, then code, message, and details survive in the envelope', async () => {
    const { invoke } = createChannelHarness({
      [IpcChannel.WindowControls_IsFocused]: () => {
        throw new IpcError('CONFLICT', 'Resource locked', { resourceId: 'r-1', retryable: true })
      },
      [IpcChannel.Sessions_List]: async () => {
        throw new IpcError('RATE_LIMITED', 'Slow down', { retryAfterMs: 500 })
      }
    })

    expect(invoke(IpcChannel.WindowControls_IsFocused)).toEqual({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Resource locked',
        details: { resourceId: 'r-1', retryable: true }
      }
    })
    await expect(invoke(IpcChannel.Sessions_List)).resolves.toEqual({
      ok: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Slow down',
        details: { retryAfterMs: 500 }
      }
    })
  })

  it('user hits an unexpected failure when invoking a channel, then an INTERNAL envelope returns instead of throwing', async () => {
    const { invoke } = createChannelHarness({
      [IpcChannel.WindowControls_IsFocused]: () => {
        throw new Error('Unexpected sync failure')
      },
      [IpcChannel.Sessions_List]: async () => {
        throw new Error('Unexpected async failure')
      },
      [IpcChannel.WindowControls_Maximize]: () => {
        throw 'non-error-value'
      }
    })

    expect(invoke(IpcChannel.WindowControls_IsFocused)).toEqual({
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'Unexpected sync failure'
      }
    })
    await expect(invoke(IpcChannel.Sessions_List)).resolves.toEqual({
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'Unexpected async failure'
      }
    })
    expect(invoke(IpcChannel.WindowControls_Maximize)).toEqual({
      ok: false,
      error: {
        code: 'INTERNAL',
        message: `Request failed for ${IpcChannel.WindowControls_Maximize}.`
      }
    })
  })
})
