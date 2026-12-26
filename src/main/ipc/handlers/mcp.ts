import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcDependencies, IpcServices } from './types'

type McpChannel =
  | IpcChannel.Mcp_List
  | IpcChannel.Mcp_Discover
  | IpcChannel.Mcp_Save
  | IpcChannel.Mcp_Remove
  | IpcChannel.Mcp_Marketplace
  | IpcChannel.Mcp_Disconnect

function createMcpHandlers(
  { mcp, preferences }: Pick<IpcServices, 'mcp' | 'preferences'>,
  dependencies: Pick<IpcDependencies, 'confirmMcpProgram'>
): DomainHandlers<McpChannel> {
  return {
    [IpcChannel.Mcp_List]: () => mcp.list(),
    [IpcChannel.Mcp_Discover]: async (server, { window }) => {
      if (
        server.transport === 'stdio' &&
        !(await dependencies.confirmMcpProgram(window, server.command, server.args))
      ) {
        return null
      }
      return mcp.discover(server)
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
