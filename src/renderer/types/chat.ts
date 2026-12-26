import type {
  ChatDocumentPart,
  ChatSkillInvocationPart,
  SteeringReceipt,
  ToolOutputDeltaData,
  ToolPermissionData,
  TurnFailureCode
} from '@mico/protocol'
import type { ProviderMetadata, UIMessage } from 'ai'

type AssistantCompletionState = 'complete' | 'streaming' | 'stopped'

type MicoMessageMetadata = {
  completionState?: AssistantCompletionState
  providerMetadata?: ProviderMetadata
}

type MicoUIMessage = UIMessage<
  MicoMessageMetadata,
  {
    document: ChatDocumentPart
    'skill-invocation': ChatSkillInvocationPart['data']
    'tool-output-delta': ToolOutputDeltaData
    'tool-permission': ToolPermissionData
    steering: SteeringReceipt
  }
>

type ChatRetryState = {
  attempt: number
  maxAttempts: number
  retryDelayMs: number
  startedAt: number
}

type Conversation = {
  id: string
  branchId?: string
  branchName?: string
  title: string
  projectId?: string | null
  cwd?: string | null
  lastActivityAt?: number
}

type ActiveChatResponse =
  | { status: 'submitted'; conversationId: string }
  | { status: 'streaming'; conversationId: string }
  | { status: 'settling'; conversationId: string }
  | ({ status: 'retrying'; conversationId: string } & ChatRetryState)

type ChatResponseState =
  | { status: 'idle' }
  | ActiveChatResponse
  // `failureCode` is present only when the outcome comes from persisted
  // recovery; transport-level errors keep the heading neutral.
  | {
      status: 'error'
      conversationId: string
      message: string
      canRetry?: boolean
      stopFailed?: boolean
      needsToolReview?: boolean
      failureCode?: TurnFailureCode
    }

function isActiveChatResponse(response: ChatResponseState): response is ActiveChatResponse {
  return (
    response.status === 'submitted' ||
    response.status === 'streaming' ||
    response.status === 'retrying' ||
    response.status === 'settling'
  )
}

const IDLE_CHAT_RESPONSE = { status: 'idle' } as const satisfies ChatResponseState

export {
  type ActiveChatResponse,
  type AssistantCompletionState,
  type ChatResponseState,
  type ChatRetryState,
  type Conversation,
  IDLE_CHAT_RESPONSE,
  isActiveChatResponse,
  type MicoMessageMetadata,
  type MicoUIMessage
}
