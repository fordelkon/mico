import { IpcChannel } from '@shared/IpcChannel'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'

import { type InvokeHandlers, registerInvokeChannels } from './define-channel'

declare const registrar: Pick<IpcMain, 'handle'>
declare const windowOf: (event: IpcMainInvokeEvent) => BrowserWindow
declare const validHandlers: InvokeHandlers

registerInvokeChannels(registrar, windowOf, {
  ...validHandlers,
  // @ts-expect-error This task must return a boolean, even when another task returns text.
  [IpcChannel.WindowControls_IsFocused]: () => 'focused'
})

registerInvokeChannels(registrar, windowOf, {
  ...validHandlers,
  // @ts-expect-error The channel selects the request contract, not the handler parameter.
  [IpcChannel.Sessions_Rename]: (input: { projectId: string; name: string }) => input
})

const { [IpcChannel.WindowControls_IsFocused]: _omitted, ...incompleteHandlers } = validHandlers
// @ts-expect-error Every invoke channel in the shared manifest must have a handler.
registerInvokeChannels(registrar, windowOf, incompleteHandlers)
