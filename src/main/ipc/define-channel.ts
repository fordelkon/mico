import {
  type EventChannel,
  eventSchema,
  type InvokeChannel,
  inputSchema,
  invalidMessageFor,
  invokeContracts,
  type IpcEventPayload,
  type IpcInput,
  type IpcOutput,
  outputSchema
} from '@shared/ipc/contracts'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import * as z from 'zod'

type ChannelContext = { event: IpcMainInvokeEvent; window: BrowserWindow }
type ChannelHandler<C extends InvokeChannel> = (
  input: NoInfer<IpcInput<C>>,
  context: ChannelContext
) => NoInfer<IpcOutput<C>> | Promise<NoInfer<IpcOutput<C>>>
type InvokeHandlers = { [C in InvokeChannel]: ChannelHandler<C> }
type EventSender = Pick<WebContents, 'isDestroyed' | 'send'>

/**
 * Registers every IPC invoke channel from the shared contract table behind the
 * single trust and validation template: the calling window is resolved and
 * trusted first, then raw renderer input and handler output are parsed through
 * the channel's shared contract. Domain execution remains in the owning module.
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
    registrar.handle(channel, (event, rawInput) => {
      const window = windowOf(event)
      const parsed = z.safeParse(input, rawInput)
      if (!parsed.success) throw new Error(invalidMessage ?? `Invalid request for ${channel}`)
      const parseResult = (result: IpcOutput<InvokeChannel>): IpcOutput<InvokeChannel> => {
        const validated = z.safeParse(output, result)
        if (!validated.success)
          throw new Error(`Invalid response for ${channel}. Restart the application and try again.`)
        return validated.data
      }
      const result = handle(parsed.data, { event, window })
      return result instanceof Promise ? result.then(parseResult) : parseResult(result)
    })
  }
}

/**
 * Validates and sends one main->renderer push event through its shared contract.
 * Ignores destroyed senders and drops malformed payloads rather than throwing into
 * native Electron event listeners.
 */
function sendIpcEvent<C extends EventChannel>(
  sender: EventSender,
  channel: C,
  payload: NoInfer<IpcEventPayload<C>>
): boolean {
  if (sender.isDestroyed()) return false
  const parsed = z.safeParse(eventSchema(channel), payload)
  if (!parsed.success) {
    console.error(`Refusing to send invalid IPC event payload for ${channel}.`, parsed.error)
    return false
  }
  sender.send(channel, parsed.data)
  return true
}

export { registerInvokeChannels, sendIpcEvent }
export type { ChannelContext, ChannelHandler, EventSender, InvokeHandlers }
