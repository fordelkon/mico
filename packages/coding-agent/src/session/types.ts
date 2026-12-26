import type { ChatProviderMessage, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import { type ChatMessage, ChatMessageSchema } from '@mico/protocol/schemas'

interface SessionTreeHeader {
  type: 'session'
  version: 1
  id: string
  cwd: string | null
  createdAt: number
  title?: string
}

interface SessionTreeEntryBase {
  id: string
  parentId: string | null
  timestamp: number
}

interface MessageTreeEntry extends SessionTreeEntryBase {
  type: 'message'
  message: ChatProviderMessage
  displayMessage?: ChatMessage
  requestId?: string
}

interface CompactionTreeEntry extends SessionTreeEntryBase {
  type: 'compaction'
  summary: string
  firstKeptEntryId: string | null
  tokensBefore: number
  trigger: 'manual' | 'auto'
  readFiles?: string[]
  modifiedFiles?: string[]
  pinnedConstraints?: string[]
}

interface BranchSummaryTreeEntry extends SessionTreeEntryBase {
  type: 'branch_summary'
  fromId: string
  summary: string
  readFiles?: string[]
  modifiedFiles?: string[]
}

interface ContextEditTreeEntry extends SessionTreeEntryBase {
  type: 'context_edit'
  targetId: string
  replacement: ChatProviderMessage | null
}

interface LabelTreeEntry extends SessionTreeEntryBase {
  type: 'label'
  targetId: string
  label: string
}

interface MetadataTreeEntry extends SessionTreeEntryBase {
  type: 'metadata'
  key: string
  value: JsonValue
}

type SessionTreeEntry =
  | MessageTreeEntry
  | CompactionTreeEntry
  | BranchSummaryTreeEntry
  | ContextEditTreeEntry
  | LabelTreeEntry
  | MetadataTreeEntry

interface SessionTreeOptions {
  id?: string
  cwd?: string | null
  title?: string
  createdAt?: number
  createId?: () => string
  now?: () => number
}

const ProviderMetadataSchema = z.record(z.string(), z.record(z.string(), z.json()))

const ChatProviderTextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string()
})

const ChatProviderReasoningPartSchema = z.object({
  type: z.literal('reasoning'),
  text: z.string(),
  redacted: z.boolean().optional(),
  signature: z.string().optional(),
  providerMetadata: ProviderMetadataSchema.optional()
})

const ChatProviderToolCallPartSchema = z.object({
  type: z.literal('tool-call'),
  toolCallId: z.string(),
  toolName: z.string(),
  argumentsJson: z.string()
})

const ChatProviderToolResultPartSchema = z.object({
  type: z.literal('tool-result'),
  toolCallId: z.string(),
  toolName: z.string(),
  output: z.string(),
  isError: z.boolean()
})

const DiscoverableProviderIdSchema = z.enum([
  'openai-responses',
  'openai-compatible',
  'anthropic-compatible',
  'ollama'
])

const ProviderContinuationSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('anthropic-compatible'),
    reasoningSignatures: z.record(z.string(), z.string())
  }),
  z.object({ provider: z.literal('ollama') }),
  z.object({ provider: z.literal('openai-compatible') }),
  z.object({ provider: z.literal('openai-responses'), responseId: z.string() })
])

const SystemOrUserPartsSchema = z.array(
  z.discriminatedUnion('type', [ChatProviderTextPartSchema, ChatProviderReasoningPartSchema])
)

const ChatProviderMessageSchema: z.ZodType<ChatProviderMessage> = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('assistant'),
    parts: z.array(
      z.discriminatedUnion('type', [
        ChatProviderTextPartSchema,
        ChatProviderReasoningPartSchema,
        ChatProviderToolCallPartSchema
      ])
    ),
    provider: DiscoverableProviderIdSchema.optional(),
    modelId: z.string().optional(),
    providerMetadata: ProviderMetadataSchema.optional(),
    replay: ProviderContinuationSchema.optional()
  }),
  z.object({
    role: z.literal('user'),
    parts: SystemOrUserPartsSchema,
    providerMetadata: ProviderMetadataSchema.optional()
  }),
  z.object({
    role: z.literal('system'),
    parts: SystemOrUserPartsSchema,
    providerMetadata: ProviderMetadataSchema.optional()
  }),
  z.object({
    role: z.literal('tool'),
    parts: z.array(ChatProviderToolResultPartSchema),
    providerMetadata: ProviderMetadataSchema.optional()
  })
])

const SessionTreeHeaderSchema: z.ZodType<SessionTreeHeader> = z.strictObject({
  type: z.literal('session'),
  version: z.literal(1),
  id: z.string().min(1),
  cwd: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  title: z.string().optional()
})

const entryBaseFields = {
  id: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  timestamp: z.number().int().nonnegative()
}

const MessageTreeEntrySchema: z.ZodType<MessageTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('message'),
  message: ChatProviderMessageSchema,
  displayMessage: ChatMessageSchema.optional(),
  requestId: z.string().optional()
})

const CompactionTreeEntrySchema: z.ZodType<CompactionTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('compaction'),
  summary: z.string(),
  firstKeptEntryId: z.string().min(1).nullable(),
  tokensBefore: z.number().int().nonnegative(),
  trigger: z.enum(['manual', 'auto']),
  readFiles: z.array(z.string()).optional(),
  modifiedFiles: z.array(z.string()).optional(),
  pinnedConstraints: z.array(z.string()).optional()
})

const BranchSummaryTreeEntrySchema: z.ZodType<BranchSummaryTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('branch_summary'),
  fromId: z.string().min(1),
  summary: z.string(),
  readFiles: z.array(z.string()).optional(),
  modifiedFiles: z.array(z.string()).optional()
})

const ContextEditTreeEntrySchema: z.ZodType<ContextEditTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('context_edit'),
  targetId: z.string().min(1),
  replacement: ChatProviderMessageSchema.nullable()
})

const LabelTreeEntrySchema: z.ZodType<LabelTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('label'),
  targetId: z.string().min(1),
  label: z.string()
})

const MetadataTreeEntrySchema: z.ZodType<MetadataTreeEntry> = z.strictObject({
  ...entryBaseFields,
  type: z.literal('metadata'),
  key: z.string().min(1),
  value: z.json()
})

const SessionTreeEntrySchema: z.ZodType<SessionTreeEntry> = z.union([
  MessageTreeEntrySchema,
  CompactionTreeEntrySchema,
  BranchSummaryTreeEntrySchema,
  ContextEditTreeEntrySchema,
  LabelTreeEntrySchema,
  MetadataTreeEntrySchema
])

export type {
  BranchSummaryTreeEntry,
  CompactionTreeEntry,
  ContextEditTreeEntry,
  LabelTreeEntry,
  MessageTreeEntry,
  MetadataTreeEntry,
  SessionTreeEntry,
  SessionTreeEntryBase,
  SessionTreeHeader,
  SessionTreeOptions
}
export {
  BranchSummaryTreeEntrySchema,
  ChatProviderMessageSchema,
  CompactionTreeEntrySchema,
  ContextEditTreeEntrySchema,
  LabelTreeEntrySchema,
  MessageTreeEntrySchema,
  MetadataTreeEntrySchema,
  SessionTreeEntrySchema,
  SessionTreeHeaderSchema
}
