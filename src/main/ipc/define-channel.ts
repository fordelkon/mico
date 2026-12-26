import { type IpcResult, ipcErr, ipcOk, isIpcError } from '@mico/protocol'
import {
  type InvokeChannel,
  inputSchema,
  invalidMessageFor,
  invokeContracts,
  type IpcInput,
  type IpcOutput,
  outputSchema
} from '@shared/ipc/contracts'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import * as z from 'zod'

type ChannelContext = { event: IpcMainInvokeEvent; window: BrowserWindow }
type ChannelHandler<C extends InvokeChannel> = (
  input: NoInfer<IpcInput<C>>,
  context: ChannelContext
) => NoInfer<IpcOutput<C>> | Promise<NoInfer<IpcOutput<C>>>
type InvokeHandlers = { [C in InvokeChannel]: ChannelHandler<C> }

function toIpcErrorResult(
  cause: unknown,
  fallbackCode: string,
  fallbackMessage: string
): IpcResult<never> {
  if (isIpcError(cause)) {
    return ipcErr(cause.code, cause.message, cause.details)
  }
  if (cause instanceof Error && cause.message) {
    return ipcErr(fallbackCode, cause.message)
  }
  return ipcErr(fallbackCode, fallbackMessage)
}

/**
 * Registers every IPC invoke channel from the shared contract table behind the
 * single trust, validation, and structured-envelope template: the calling
 * window is resolved and trusted first, then raw renderer input and handler
 * output are parsed through the channel's shared contract, returning an
 * `IpcResult<T>` envelope instead of throwing raw Errors across Electron IPC.
 */
function registerInvokeChannels(
  registrar: Pick<IpcMain, 'handle'>,
  windowOf: (event: IpcMainInvokeEvent) => BrowserWindow,
  handlers: InvokeHandlers
): void {
  // SAFETY: Object.keys iterates the exact InvokeChannel keys statically enforced by invokeContracts.
  for (const channel of Object.keys(invokeContracts) as InvokeChannel[]) {
    const invalidMessage = invalidMessageFor(channel)
    const input = inputSchema(channel)
    const output = outputSchema(channel)
    // SAFETY: channel indexes both handlers and invokeContracts with the same runtime key.
    const handle = handlers[channel] as (
      parsedInput: IpcInput<InvokeChannel>,
      context: ChannelContext
    ) => IpcOutput<InvokeChannel> | Promise<IpcOutput<InvokeChannel>>

    registrar.handle(
      channel,
      (
        event,
        rawInput
      ): IpcResult<IpcOutput<InvokeChannel>> | Promise<IpcResult<IpcOutput<InvokeChannel>>> => {
        let window: BrowserWindow
        try {
          window = windowOf(event)
        } catch (cause) {
          return toIpcErrorResult(cause, 'UNTRUSTED_SENDER', 'Untrusted IPC sender')
        }

        const parsed = z.safeParse(input, rawInput)
        if (!parsed.success) {
          return ipcErr('INVALID_INPUT', invalidMessage ?? `Invalid request for ${channel}`)
        }

        const wrapResult = (
          result: IpcOutput<InvokeChannel>
        ): IpcResult<IpcOutput<InvokeChannel>> => {
          const validated = z.safeParse(output, result)
          if (!validated.success) {
            return ipcErr(
              'INVALID_OUTPUT',
              `Invalid response for ${channel}. Restart the application and try again.`
            )
          }
          return ipcOk(validated.data)
        }

        try {
          const result = handle(parsed.data, { event, window })
          if (result instanceof Promise) {
            return result.then(wrapResult, (cause: unknown) =>
              toIpcErrorResult(cause, 'INTERNAL', `Request failed for ${channel}.`)
            )
          }
          return wrapResult(result)
        } catch (cause) {
          return toIpcErrorResult(cause, 'INTERNAL', `Request failed for ${channel}.`)
        }
      }
    )
  }
}

export { registerInvokeChannels }
export type { ChannelContext, ChannelHandler, InvokeHandlers }
