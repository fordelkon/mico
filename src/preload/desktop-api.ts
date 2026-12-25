import { ipcManifest } from '@shared/IpcChannel'
import type {
  DesktopApi,
  EventChannel,
  InvokeChannel,
  IpcEventMethod,
  IpcEventPayload,
  IpcMethod,
  WindowControlsAPI
} from '@shared/ipc/contracts'
import type { IpcRenderer, IpcRendererEvent } from 'electron'

type PreloadTransport = {
  invoke: IpcRenderer['invoke']
  on: (...args: Parameters<IpcRenderer['on']>) => void
  removeListener: (...args: Parameters<IpcRenderer['removeListener']>) => void
  send: IpcRenderer['send']
}

type InvokeDomainMethods<T extends Record<string, InvokeChannel>> = {
  [K in keyof T]: IpcMethod<T[K]>
}
type EventDomainMethods<T extends Record<string, EventChannel>> = {
  [K in keyof T]: IpcEventMethod<T[K]>
}
type AckEventDomainMethods<
  T extends Record<string, { readonly request: string; readonly ack: string }>
> = {
  [K in keyof T]: (listener: () => Promise<void>) => () => void
}

function normalizePlatform(platform: NodeJS.Platform): WindowControlsAPI['platform'] {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * Builds the renderer-facing `window.api` directly from the shared pure-JS IPC
 * manifest. Validation lives once at the main-process IPC boundary, keeping
 * preload free of Zod and schema duplication.
 */
function createDesktopApi(transport: PreloadTransport, platform: NodeJS.Platform): DesktopApi {
  function mapInvoke<T extends Record<string, InvokeChannel>>(channels: T) {
    // SAFETY: every key of T is populated below from the statically typed ipcManifest domain map.
    const domain = {} as InvokeDomainMethods<T>
    // SAFETY: Object.keys iterates the exact keys of T.
    for (const key of Object.keys(channels) as (keyof T)[]) {
      const channel = channels[key]
      domain[key] = (...args) => transport.invoke(channel, ...args)
    }
    return domain
  }

  function mapEvents<T extends Record<string, EventChannel>>(channels: T) {
    // SAFETY: every key of T is populated below from the statically typed ipcManifest domain map.
    const domain = {} as EventDomainMethods<T>
    // SAFETY: Object.keys iterates the exact keys of T.
    for (const key of Object.keys(channels) as (keyof T)[]) {
      const channel = channels[key]
      domain[key] = (listener) => {
        const wrapped = (
          _event: IpcRendererEvent,
          payload: IpcEventPayload<T[typeof key]>
        ): void => {
          listener(payload)
        }
        transport.on(channel, wrapped)
        return () => {
          transport.removeListener(channel, wrapped)
        }
      }
    }
    return domain
  }

  function mapAckEvents<
    T extends Record<string, { readonly request: string; readonly ack: string }>
  >(channels: T) {
    // SAFETY: every key of T is populated below from the statically typed ipcManifest domain map.
    const domain = {} as AckEventDomainMethods<T>
    // SAFETY: Object.keys iterates the exact keys of T.
    for (const key of Object.keys(channels) as (keyof T)[]) {
      const { request, ack } = channels[key]
      domain[key] = (listener) => {
        const sendAck = (): void => {
          transport.send(ack)
        }
        const wrapped = (): void => {
          // The main process keeps the window alive until this acknowledgement arrives.
          try {
            void listener().then(sendAck, sendAck)
          } catch {
            sendAck()
          }
        }
        transport.on(request, wrapped)
        return () => {
          transport.removeListener(request, wrapped)
        }
      }
    }
    return domain
  }

  return {
    appearance: {
      ...mapInvoke(ipcManifest.invoke.appearance),
      ...mapEvents(ipcManifest.events.appearance)
    },
    attachments: mapInvoke(ipcManifest.invoke.attachments),
    chat: {
      ...mapInvoke(ipcManifest.invoke.chat),
      ...mapEvents(ipcManifest.events.chat)
    },
    preferences: {
      ...mapInvoke(ipcManifest.invoke.preferences),
      ...mapEvents(ipcManifest.events.preferences)
    },
    tasks: {
      ...mapInvoke(ipcManifest.invoke.tasks),
      ...mapEvents(ipcManifest.events.tasks)
    },
    secrets: mapInvoke(ipcManifest.invoke.secrets),
    memory: mapInvoke(ipcManifest.invoke.memory),
    systemSettings: mapInvoke(ipcManifest.invoke.systemSettings),
    mcp: mapInvoke(ipcManifest.invoke.mcp),
    providers: mapInvoke(ipcManifest.invoke.providers),
    sessions: {
      ...mapInvoke(ipcManifest.invoke.sessions),
      ...mapEvents(ipcManifest.events.sessions)
    },
    skills: mapInvoke(ipcManifest.invoke.skills),
    terminal: {
      ...mapInvoke(ipcManifest.invoke.terminal),
      ...mapEvents(ipcManifest.events.terminal)
    },
    windowControls: {
      platform: normalizePlatform(platform),
      ...mapInvoke(ipcManifest.invoke.windowControls),
      ...mapEvents(ipcManifest.events.windowControls),
      ...mapAckEvents(ipcManifest.ackEvents.windowControls)
    },
    workspaces: mapInvoke(ipcManifest.invoke.workspaces)
  }
}

export { createDesktopApi, type PreloadTransport }
