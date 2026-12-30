import * as z from 'zod'
import type { ProviderMetadata } from '../types/json'
import {
  CHAT_MESSAGE_ROLES,
  type ChatDocumentPart,
  type ChatMessage,
  type ChatReasoningPart,
  type ChatToolTraceInput,
  type ChatToolTracePart,
  type ChatToolTracePresentation,
  type ChatUserMessage,
  CodeDocumentExtensions,
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes,
  type ModelReasoningCapabilities,
  type SteeringMarkerPart,
  THINKING_SELECTIONS,
  TOOL_TRACE_PRESENTATION_MAX_BYTES
} from '../types/chat'
import { MAX_CODE_PROGRAM_CHARS } from '../types/code-mode'
import { mcpTraceFields } from './mcp'
import { ChatSkillInvocationPartSchema } from './skills'
import { ToolProgramStepsSchema } from './tool-program'

const SteeringMarkerSchema = z.object({
  type: z.literal('data-steering'),
  data: z.string().min(1).max(128)
}) satisfies z.ZodType<SteeringMarkerPart>

const ThinkingSelectionSchema = z.enum(THINKING_SELECTIONS)

const ModelReasoningCapabilitiesSchema = z.object({
  availability: z.enum(['supported', 'unknown']).optional(),
  selectableEfforts: z.array(ThinkingSelectionSchema).min(2),
  defaultEffort: ThinkingSelectionSchema
}) satisfies z.ZodType<ModelReasoningCapabilities>

const ChatMessageRoleSchema = z.enum(CHAT_MESSAGE_ROLES)

const ChatTextPartSchema = z.object({ type: z.literal('text'), text: z.string().trim().min(1) })

const textEncoder = new TextEncoder()

const ChatDocumentPartSchema: z.ZodType<ChatDocumentPart> = z.object({
  type: z.literal('document'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(CodeDocumentMaxNameLength)
    .refine((name) => CodeDocumentExtensions.some((extension) => name.endsWith(extension)), {
      message: 'Document name must use a supported code or text extension.'
    }),
  text: z
    .string()
    .refine((text) => textEncoder.encode(text).byteLength <= CodeDocumentMaxTextBytes, {
      message: 'Document text must not exceed 256 KiB.'
    })
})

// Keep the exported schema's declaration on the public `ai` types instead of
// allowing Zod inference to expose pnpm's private @ai-sdk/provider path.
const ChatReasoningPartSchema: z.ZodType<ChatReasoningPart> = z.object({
  type: z.literal('reasoning'),
  text: z.string().min(1),
  providerMetadata: z.custom<ProviderMetadata>().optional()
})

const ChatToolTraceInputSchema: z.ZodType<ChatToolTraceInput> = z.object({
  ...mcpTraceFields,
  steps: ToolProgramStepsSchema.refine(
    (steps) => textEncoder.encode(JSON.stringify(steps)).byteLength <= 16 * 1024
  ).optional(),
  query: z.string().min(1).max(512).optional(),
  mode: z.enum(['files', 'content']).optional(),
  glob: z.string().min(1).max(512).optional(),
  command: z.string().trim().min(1).max(240).optional(),
  code: z.string().min(1).max(MAX_CODE_PROGRAM_CHARS).optional(),
  editCount: z.number().int().positive().max(100).optional(),
  path: z.string().trim().min(1).max(4_096).optional()
})

const isBoundedToolPresentationText = (text: string): boolean =>
  textEncoder.encode(text).byteLength <= TOOL_TRACE_PRESENTATION_MAX_BYTES

const ChatToolTracePresentationSchema: z.ZodType<ChatToolTracePresentation> = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.enum(['bash', 'read', 'search', 'code-program']),
      content: z.string().refine(isBoundedToolPresentationText),
      isTruncated: z.boolean()
    }),
    z.object({
      type: z.literal('write'),
      content: z.string().refine(isBoundedToolPresentationText),
      isTruncated: z.boolean(),
      operation: z.enum(['created', 'replaced', 'unknown'])
    }),
    z.object({
      type: z.literal('edit'),
      edits: z
        .array(
          z.object({ oldText: z.string(), newText: z.string(), replaceAll: z.boolean().optional() })
        )
        .max(100),
      isTruncated: z.boolean()
    })
  ]
)

const ChatToolTracePartSchema = z.union([
  z.object({
    type: z.literal('tool-trace'),
    toolCallId: z.string().trim().min(1).max(200),
    toolName: z.string().trim().min(1).max(64),
    input: ChatToolTraceInputSchema,
    presentation: ChatToolTracePresentationSchema.optional(),
    state: z.literal('output-available'),
    output: z.string().trim().min(1).max(500)
  }),
  z.object({
    type: z.literal('tool-trace'),
    toolCallId: z.string().trim().min(1).max(200),
    toolName: z.string().trim().min(1).max(64),
    input: ChatToolTraceInputSchema,
    presentation: ChatToolTracePresentationSchema.optional(),
    state: z.literal('output-error'),
    errorText: z.string().trim().min(1).max(500)
  })
]) satisfies z.ZodType<ChatToolTracePart>

const ChatMessagePartsSchema = z
  .array(
    z.union([
      ChatTextPartSchema,
      ChatDocumentPartSchema,
      ChatReasoningPartSchema,
      ChatToolTracePartSchema,
      SteeringMarkerSchema,
      ChatSkillInvocationPartSchema
    ])
  )
  .min(1)
  .refine((parts) => parts.filter((part) => part.type === 'data-skill-invocation').length <= 1, {
    message: 'A user message may invoke only one skill.'
  })
  .refine(
    (parts) =>
      parts.reduce(
        (total, part) =>
          total + (part.type === 'document' ? textEncoder.encode(part.text).byteLength : 0),
        0
      ) <= CodeDocumentsMaxTextBytes,
    { message: 'Attached documents must not exceed 1 MiB in total.' }
  )

const ChatMessageObjectSchema = z.object({
  role: ChatMessageRoleSchema,
  parts: ChatMessagePartsSchema,
  metadata: z.object({ completionState: z.enum(['complete', 'stopped']).optional() }).optional(),
  providerMetadata: z.custom<ProviderMetadata>().optional()
})

const ChatMessageSchema = ChatMessageObjectSchema.refine(
  (message) =>
    message.role === 'assistant' || message.parts.every((part) => part.type !== 'data-steering'),
  { message: 'Only assistant output can contain steering markers.' }
).refine(
  (message) =>
    message.role === 'user' || message.parts.every((part) => part.type !== 'data-skill-invocation'),
  { message: 'Only user messages may invoke skills.' }
) satisfies z.ZodType<ChatMessage>

const ChatUserMessageSchema: z.ZodType<ChatUserMessage> = ChatMessageObjectSchema.extend({
  role: z.literal('user')
}).refine((message) => message.parts.every((part) => part.type !== 'data-steering'))

export {
  ChatDocumentPartSchema,
  ChatMessageRoleSchema,
  ChatMessageSchema,
  ChatReasoningPartSchema,
  ChatToolTraceInputSchema,
  ChatToolTracePartSchema,
  ChatToolTracePresentationSchema,
  ChatUserMessageSchema,
  ModelReasoningCapabilitiesSchema,
  SteeringMarkerSchema,
  ThinkingSelectionSchema
}
