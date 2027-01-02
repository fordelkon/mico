import * as z from 'zod'
import { ChatSkillInvocationPartSchema } from '../knowledge/skills.schema'
import type { ProviderMetadata } from '../primitives/json'
import { utf8ByteLength } from '../primitives/text'
import { ChatToolTracePartSchema } from '../tools/trace.schema'
import {
  CHAT_MESSAGE_ROLES,
  type ChatDocumentPart,
  type ChatMessage,
  type ChatReasoningPart,
  type ChatUserMessage,
  CodeDocumentExtensions,
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes,
  type SteeringMarkerPart
} from './chat'

const SteeringMarkerSchema = z.object({
  type: z.literal('data-steering'),
  data: z.string().min(1).max(128)
}) satisfies z.ZodType<SteeringMarkerPart>

const ChatMessageRoleSchema = z.enum(CHAT_MESSAGE_ROLES)

const ChatTextPartSchema = z.object({ type: z.literal('text'), text: z.string().trim().min(1) })

const ChatDocumentPartSchema = z.object({
  type: z.literal('document'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(CodeDocumentMaxNameLength)
    .refine((name) => CodeDocumentExtensions.some((extension) => name.endsWith(extension)), {
      message: 'Document name must use a supported code or text extension.'
    }),
  text: z.string().refine((text) => utf8ByteLength(text) <= CodeDocumentMaxTextBytes, {
    message: 'Document text must not exceed 256 KiB.'
  })
}) satisfies z.ZodType<ChatDocumentPart>

const ChatReasoningPartSchema = z.object({
  type: z.literal('reasoning'),
  text: z.string().min(1),
  providerMetadata: z.custom<ProviderMetadata>().optional()
}) satisfies z.ZodType<ChatReasoningPart>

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
        (total, part) => total + (part.type === 'document' ? utf8ByteLength(part.text) : 0),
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

const ChatUserMessageSchema = ChatMessageObjectSchema.extend({
  role: z.literal('user')
}).refine((message) =>
  message.parts.every((part) => part.type !== 'data-steering')
) satisfies z.ZodType<ChatUserMessage>

export {
  ChatDocumentPartSchema,
  ChatMessageRoleSchema,
  ChatMessageSchema,
  ChatReasoningPartSchema,
  ChatUserMessageSchema,
  SteeringMarkerSchema
}
