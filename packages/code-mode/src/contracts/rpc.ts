import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { CodeModeNamespace } from '@mico/protocol'

const AGENT_OPS = ['spawn', 'send', 'wait', 'stop', 'list'] as const
const STORE_OPS = ['get', 'set', 'delete', 'keys'] as const
const DISCOVERY_OPS = ['api', 'searchTools', 'describe'] as const

type CodeModeAgentOp = (typeof AGENT_OPS)[number]
type CodeModeStoreOp = (typeof STORE_OPS)[number]
type CodeModeDiscoverOp = (typeof DISCOVERY_OPS)[number]

type CodeModeUnifiedRpcRequest =
  | {
      readonly kind: 'tool'
      readonly toolName: string
      readonly args: JsonObject
      readonly namespace?: CodeModeNamespace
      readonly method?: string
    }
  | {
      readonly kind: 'agent'
      readonly op: CodeModeAgentOp
      readonly args: JsonObject
    }
  | {
      readonly kind: 'discover'
      readonly op: CodeModeDiscoverOp
      readonly args: JsonObject
    }
  | {
      readonly kind: 'store'
      readonly op: CodeModeStoreOp
      readonly key?: string
      readonly value?: JsonValue
      readonly prefix?: string
    }

function formatRpcRequestLabel(request: CodeModeUnifiedRpcRequest): string {
  if (request.kind === 'tool') return `tool:${request.toolName}`
  if (request.kind === 'agent') return `agents.${request.op}`
  if (request.kind === 'discover') return `discover.${request.op}`
  return `store.${request.op}`
}

export {
  AGENT_OPS,
  type CodeModeAgentOp,
  type CodeModeDiscoverOp,
  type CodeModeStoreOp,
  type CodeModeUnifiedRpcRequest,
  DISCOVERY_OPS,
  formatRpcRequestLabel,
  STORE_OPS
}
