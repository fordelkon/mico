import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'

import type { RendererSenderGate } from '../renderer-sender-gate'
import type { DomainHandlers, IpcDependencies, IpcServices } from './types'

type McpChannel =
  | IpcChannel.Mcp_List
  | IpcChannel.Mcp_Discover
  | IpcChannel.Mcp_CancelDiscovery
  | IpcChannel.Mcp_Save
  | IpcChannel.Mcp_Remove
  | IpcChannel.Mcp_Marketplace
  | IpcChannel.Mcp_Disconnect

function createMcpHandlers(
  {
    mcp,
    preferences,
    senderGate
  }: Pick<IpcServices, 'mcp' | 'preferences'> & { senderGate: RendererSenderGate },
  dependencies: Pick<IpcDependencies, 'confirmMcpProgram'>
): DomainHandlers<McpChannel> {
  const discoveries = new Map<string, AbortController>()
  return {
    [IpcChannel.Mcp_List]: () => mcp.list(),
    [IpcChannel.Mcp_Discover]: async (server, { event, window }) => {
      const key = `${event.sender.id}:${server.requestId ?? server.id}`
      const controller = new AbortController()
      const unregister = senderGate.registerCleanup(event.sender, `mcp:${key}`, () =>
        controller.abort()
      )
      discoveries.set(key, controller)
      try {
        if (
          server.transport === 'stdio' &&
          !(await dependencies.confirmMcpProgram(window, server.command, server.args))
        ) {
          return null
        }
        if (controller.signal.aborted) return null
        const catalog = await mcp.discover(server, controller.signal)
        return controller.signal.aborted ? null : catalog
      } catch (error) {
        if (controller.signal.aborted) return null
        throw error
      } finally {
        unregister()
        if (discoveries.get(key) === controller) discoveries.delete(key)
      }
    },
    [IpcChannel.Mcp_CancelDiscovery]: (requestId, { event }) => {
      discoveries.get(`${event.sender.id}:${requestId}`)?.abort()
      return undefined
    },
    [IpcChannel.Mcp_Save]: (server) => mcp.save(server),
    [IpcChannel.Mcp_Remove]: (id) => mcp.remove(id),
    [IpcChannel.Mcp_Marketplace]: async (request) => {
      if (!mcp.marketplace) {
        throw new IpcError('UNAVAILABLE', 'MCP marketplace is unavailable.')
      }
      return mcp.marketplace(
        preferences.get().agents.mcp.includeOnline ? request : { ...request, includeOnline: false }
      )
    },
    [IpcChannel.Mcp_Disconnect]: async (id) => {
      if (!mcp.disconnect) {
        throw new IpcError('UNAVAILABLE', 'MCP disconnect is unavailable.')
      }
      return mcp.disconnect(id)
    }
  }
}

export { createMcpHandlers }
