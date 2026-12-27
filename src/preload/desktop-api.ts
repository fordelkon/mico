import { type IpcResult, unwrapIpcResult } from '@mico/protocol'
import { ipcManifest } from '@shared/IpcChannel'
import type {
  DesktopApi,
  EventChannel,
  InvokeChannel,
  IpcEventMethod,
  IpcEventPayload,
  IpcMethod,
  IpcOutput,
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

type InvokeWireValue<T> = IpcResult<T> | T
type MultiplexedListener = (payload: IpcEventPayload<EventChannel>) => void
type ChannelSubscription = {
  readonly listener: MultiplexedListener
}
type ChannelMultiplexer = {
  readonly subscriptions: Set<ChannelSubscription>
  single: ChannelSubscription | undefined
  snapshot: readonly ChannelSubscription[]
  readonly handler: (event: IpcRendererEvent, payload: IpcEventPayload<EventChannel>) => void
}

const EMPTY_SUBSCRIPTION_SNAPSHOT: readonly ChannelSubscription[] = Object.freeze([])

function syncMultiplexerSnapshot(multiplexer: ChannelMultiplexer): void {
  const { subscriptions } = multiplexer
  if (subscriptions.size === 1) {
    multiplexer.single = subscriptions.values().next().value
    multiplexer.snapshot = EMPTY_SUBSCRIPTION_SNAPSHOT
  } else {
    multiplexer.single = undefined
    multiplexer.snapshot =
      subscriptions.size === 0 ? EMPTY_SUBSCRIPTION_SNAPSHOT : Array.from(subscriptions)
  }
}

function normalizePlatform(platform: NodeJS.Platform): WindowControlsAPI['platform'] {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

function isIpcResultEnvelope<T>(value: InvokeWireValue<T>): value is IpcResult<T> {
  if (Object.prototype.toString.call(value) !== '[object Object]') return false
  // SAFETY: Object.prototype.toString confirmed a non-null plain object across realms.
  const candidate = value as Partial<IpcResult<T>>
  if (candidate.ok === true && Object.hasOwn(candidate, 'data')) return true
  if (
    candidate.ok === false &&
    candidate.error !== undefined &&
    Object.prototype.toString.call(candidate.error) === '[object Object]'
  ) {
    return Object.hasOwn(candidate.error, 'code') && Object.hasOwn(candidate.error, 'message')
  }
  return false
}

/**
 * Builds the renderer-facing `window.api` directly from the shared pure-JS IPC
 * manifest. Validation lives once at the main-process IPC boundary, keeping
 * preload free of Zod and schema duplication while unwrapping structured
 * `IpcResult<T>` envelopes and multiplexing push events over one listener per
 * channel.
 */
function createDesktopApi(transport: PreloadTransport, platform: NodeJS.Platform): DesktopApi {
  const eventChannels = new Map<EventChannel, ChannelMultiplexer>()

  function subscribeEvent<C extends EventChannel>(
    channel: C,
    listener: (payload: IpcEventPayload<C>) => void
  ): () => void {
    let multiplexer = eventChannels.get(channel)
    if (!multiplexer) {
      const subscriptions = new Set<ChannelSubscription>()
      const created: ChannelMultiplexer = {
        subscriptions,
        single: undefined,
        snapshot: EMPTY_SUBSCRIPTION_SNAPSHOT,
        handler: (_event: IpcRendererEvent, payload: IpcEventPayload<EventChannel>): void => {
          const sole = created.single
          if (sole !== undefined) {
            sole.listener(payload)
            return
          }
          const entries = created.snapshot
          for (let index = 0; index < entries.length; index += 1) {
            const currentEntry = entries[index]
            if (subscriptions.has(currentEntry)) {
              currentEntry.listener(payload)
            }
          }
        }
      }
      multiplexer = created
      eventChannels.set(channel, multiplexer)
      transport.on(channel, multiplexer.handler)
    }

    const entry: ChannelSubscription = {
      // SAFETY: Electron delivers payloads validated against the contract for this exact event channel.
      listener: listener as MultiplexedListener
    }
    multiplexer.subscriptions.add(entry)
    syncMultiplexerSnapshot(multiplexer)

    let active = true
    return () => {
      if (!active) return
      active = false
      const current = eventChannels.get(channel)
      if (!current) return
      current.subscriptions.delete(entry)
      if (current.subscriptions.size === 0) {
        current.single = undefined
        current.snapshot = EMPTY_SUBSCRIPTION_SNAPSHOT
        eventChannels.delete(channel)
        transport.removeListener(channel, current.handler)
      } else {
        syncMultiplexerSnapshot(current)
      }
    }
  }

  function mapInvoke<T extends Record<string, InvokeChannel>>(channels: T) {
    // SAFETY: every key of T is populated below from the statically typed ipcManifest domain map.
    const domain = {} as InvokeDomainMethods<T>
    // SAFETY: Object.keys iterates the exact keys of T.
    for (const key of Object.keys(channels) as (keyof T)[]) {
      const channel = channels[key]
      domain[key] = async (...args) => {
        // SAFETY: main-process invoke handlers return IpcResult<IpcOutput<C>> (or legacy unwrapped IpcOutput<C>).
        const raw = (await transport.invoke(channel, ...args)) as InvokeWireValue<
          IpcOutput<T[typeof key]>
        >
        return isIpcResultEnvelope(raw) ? unwrapIpcResult(raw) : raw
      }
    }
    return domain
  }

  function mapEvents<T extends Record<string, EventChannel>>(channels: T) {
    // SAFETY: every key of T is populated below from the statically typed ipcManifest domain map.
    const domain = {} as EventDomainMethods<T>
    // SAFETY: Object.keys iterates the exact keys of T.
    for (const key of Object.keys(channels) as (keyof T)[]) {
      const channel = channels[key]
      domain[key] = (listener) => subscribeEvent(channel, listener)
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
    approvals: {
      ...mapInvoke(ipcManifest.invoke.approvals),
      ...mapEvents(ipcManifest.events.approvals)
    },
    agents: {
      ...mapInvoke(ipcManifest.invoke.agents),
      ...mapEvents(ipcManifest.events.agents)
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
