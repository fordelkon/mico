import { describe, expect, it } from 'vitest'

import { type ChatProviderMessage, safeParseJsonObject, transformMessages } from '../../index'
import {
  normalizeAnthropicToolCallId,
  normalizeOpenAIResponsesToolCallId,
  normalizeOpenAIToolCallId
} from '../../replay/tool-call-ids'
import { clampPromptCacheKey } from '../../transport/request-context'

describe('transformMessages', () => {
  it('user gets untouched input arrays when messages are transformed, then nothing mutates', () => {
    const input: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Rules.' }] },
      {
        role: 'assistant',
        provider: 'anthropic-compatible',
        modelId: 'claude-3',
        replay: { provider: 'anthropic-compatible', reasoningSignatures: { '0': 'sig_1' } },
        parts: [
          { type: 'reasoning', text: 'Think.', signature: 'sig_1' },
          { type: 'tool-call', toolCallId: 'call:1', toolName: 'read', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call:1',
            toolName: 'read',
            output: 'ok',
            isError: false
          }
        ]
      }
    ]
    const snapshot = structuredClone(input)

    const result = transformMessages(input, {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude-3',
      normalizeToolCallId: normalizeAnthropicToolCallId
    })

    expect(input).toEqual(snapshot)
    expect(result).not.toBe(input)
    expect(result[1]?.parts).not.toBe(input[1]?.parts)
  })

  it('user loses incompatible reasoning and replay when switching providers, then plain text survives', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        provider: 'anthropic-compatible',
        modelId: 'claude-sonnet',
        providerMetadata: { anthropic: { tag: 'x' } },
        replay: { provider: 'anthropic-compatible', reasoningSignatures: { '0': 'sig' } },
        parts: [
          { type: 'reasoning', text: 'Private thought.', signature: 'sig' },
          { type: 'text', text: 'Answer.' }
        ]
      },
      {
        role: 'assistant',
        provider: 'anthropic-compatible',
        modelId: 'claude-sonnet',
        parts: [{ type: 'reasoning', text: 'Only reasoning.' }]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'openai-responses',
      targetModelId: 'gpt-5.2'
    })

    expect(result).toEqual([
      {
        role: 'assistant',
        provider: 'anthropic-compatible',
        modelId: 'claude-sonnet',
        parts: [{ type: 'text', text: 'Answer.' }]
      }
    ])
  })

  it('user loses stale reasoning and replay when switching models on the same provider, then history stays clean', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        provider: 'openai-responses',
        modelId: 'gpt-4.1',
        replay: { provider: 'openai-responses', responseId: 'resp_old' },
        parts: [
          { type: 'reasoning', text: 'Old thought.' },
          { type: 'text', text: 'Old answer.' }
        ]
      },
      {
        role: 'assistant',
        replay: { provider: 'anthropic-compatible', reasoningSignatures: { '0': 'sig' } },
        parts: [
          { type: 'reasoning', text: 'Foreign replay thought.' },
          { type: 'text', text: 'Foreign answer.' }
        ]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'openai-responses',
      targetModelId: 'gpt-5.2'
    })

    expect(result).toEqual([
      {
        role: 'assistant',
        provider: 'openai-responses',
        modelId: 'gpt-4.1',
        parts: [{ type: 'text', text: 'Old answer.' }]
      },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Foreign answer.' }]
      }
    ])
  })

  it('user keeps reasoning and replay when provider and model match or provenance is omitted, then metadata survives', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        provider: 'anthropic-compatible',
        modelId: 'claude',
        providerMetadata: { anthropic: { kept: true } },
        replay: { provider: 'anthropic-compatible', reasoningSignatures: { '0': 'sig' } },
        parts: [
          {
            type: 'reasoning',
            text: 'Inspect.',
            redacted: false,
            signature: 'sig',
            providerMetadata: { anthropic: { signature: 'sig' } }
          },
          { type: 'text', text: 'Done.' }
        ]
      },
      {
        role: 'user',
        providerMetadata: { custom: { id: 'u1' } },
        parts: [{ type: 'text', text: 'Next.' }]
      },
      {
        role: 'assistant',
        replay: { provider: 'anthropic-compatible', reasoningSignatures: { '1': 'sig2' } },
        parts: [{ type: 'reasoning', text: 'Fallback same-model.' }]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude'
    })

    expect(result).toEqual(messages)
  })

  it('user gets tool-call IDs normalized without collisions when targets restrict syntax, then results match calls', () => {
    const longId = `call_${'x'.repeat(80)}`
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'a_b', toolName: 'read', argumentsJson: '{}' },
          { type: 'tool-call', toolCallId: 'a:b', toolName: 'read', argumentsJson: '{}' },
          { type: 'tool-call', toolCallId: 'a/b', toolName: 'read', argumentsJson: '{}' },
          { type: 'tool-call', toolCallId: longId, toolName: 'read', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        providerMetadata: { custom: { batch: 1 } },
        parts: [
          { type: 'tool-result', toolCallId: 'a_b', toolName: 'read', output: '1', isError: false },
          { type: 'tool-result', toolCallId: 'a:b', toolName: 'read', output: '2', isError: false },
          { type: 'tool-result', toolCallId: 'a/b', toolName: 'read', output: '3', isError: false },
          {
            type: 'tool-result',
            toolCallId: longId,
            toolName: 'read',
            output: '4',
            isError: false
          }
        ]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude',
      normalizeToolCallId: normalizeAnthropicToolCallId
    })

    const assistantParts = result[0]?.parts ?? []
    const toolParts = result[1]?.parts ?? []
    const callIds = assistantParts.map((part) => (part.type === 'tool-call' ? part.toolCallId : ''))
    const resultIds = toolParts.map((part) => (part.type === 'tool-result' ? part.toolCallId : ''))

    expect(callIds).toEqual(resultIds)
    expect(new Set(callIds).size).toBe(4)
    expect(callIds[0]).toBe('a_b')
    expect(callIds[1]).toBe('a_b_2')
    expect(callIds[2]).toBe('a_b_3')
    expect(callIds[3]?.length).toBe(64)
    expect(callIds[3]).toMatch(/^[a-zA-Z0-9_-]+$/)
  })

  it('user gets deterministic disambiguation when a length-clamping normalizer collides, then every ID stays unique', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: '12345678a', toolName: 'read', argumentsJson: '{}' },
          { type: 'tool-call', toolCallId: '12345678b', toolName: 'read', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: '12345678a',
            toolName: 'read',
            output: 'a',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: '12345678b',
            toolName: 'read',
            output: 'b',
            isError: false
          }
        ]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'openai-compatible',
      targetModelId: 'gpt',
      normalizeToolCallId: (id) => id.slice(0, 8)
    })

    expect(result[0]?.parts).toEqual([
      { type: 'tool-call', toolCallId: '12345678', toolName: 'read', argumentsJson: '{}' },
      { type: 'tool-call', toolCallId: '123456_2', toolName: 'read', argumentsJson: '{}' }
    ])
    expect(result[1]?.parts).toEqual([
      {
        type: 'tool-result',
        toolCallId: '12345678',
        toolName: 'read',
        output: 'a',
        isError: false
      },
      {
        type: 'tool-result',
        toolCallId: '123456_2',
        toolName: 'read',
        output: 'b',
        isError: false
      }
    ])
  })

  it('user gets synthetic error results when tool calls are left open before user, assistant, or end, then every call closes', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'read', argumentsJson: '{}' },
          { type: 'tool-call', toolCallId: 'call_2', toolName: 'write', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'read',
            output: 'ok',
            isError: false
          }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Cancel the write.' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call_3', toolName: 'run', argumentsJson: '{}' }]
      },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call_4', toolName: 'grep', argumentsJson: '{}' }]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'openai-compatible',
      targetModelId: 'model'
    })

    expect(result).toEqual([
      messages[0],
      messages[1],
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_2',
            toolName: 'write',
            output: 'No result provided.',
            isError: true
          }
        ]
      },
      messages[2],
      messages[3],
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_3',
            toolName: 'run',
            output: 'No result provided.',
            isError: true
          }
        ]
      },
      messages[4],
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_4',
            toolName: 'grep',
            output: 'No result provided.',
            isError: true
          }
        ]
      }
    ])
  })

  it('user gets intervening system messages held until tool results complete when pairing tools, then pairing stays intact', () => {
    const messages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Initial rules.' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'read', argumentsJson: '{}' }]
      },
      { role: 'system', parts: [{ type: 'text', text: 'Mid-turn reminder.' }] },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'read',
            output: 'data',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call_2', toolName: 'read', argumentsJson: '{}' }]
      },
      { role: 'system', parts: [{ type: 'text', text: 'Interrupted reminder.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Stop.' }] }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'openai-compatible',
      targetModelId: 'model'
    })

    expect(result.map((message) => message.role)).toEqual([
      'system',
      'assistant',
      'tool',
      'system',
      'assistant',
      'tool',
      'system',
      'user'
    ])
    expect(result[3]?.parts).toEqual([{ type: 'text', text: 'Mid-turn reminder.' }])
    expect(result[5]?.parts).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'call_2',
        toolName: 'read',
        output: 'No result provided.',
        isError: true
      }
    ])
    expect(result[6]?.parts).toEqual([{ type: 'text', text: 'Interrupted reminder.' }])
  })

  it('user gets protocol-specific ID defaults when IDs are empty or oversized, then helpers clamp deterministically', () => {
    const oversized = `call_${'a'.repeat(80)}`

    expect(normalizeAnthropicToolCallId('')).toBe('tool')
    expect(normalizeOpenAIToolCallId('')).toBe('call')
    expect(normalizeOpenAIResponsesToolCallId('')).toBe('call')
    expect(normalizeOpenAIToolCallId('short_id')).toBe('short_id')
    expect(normalizeOpenAIToolCallId(oversized).length).toBe(40)
    expect(normalizeOpenAIToolCallId(oversized)).toBe(normalizeOpenAIToolCallId(oversized))
    expect(normalizeOpenAIResponsesToolCallId(oversized).length).toBe(64)
  })

  it('user gets prompt cache keys clamped with a deterministic hash when sessions are long or emoji, then prefixes never collide', () => {
    const shortId = 'session-123'
    const longEmojiId = '😀'.repeat(70)
    const sharedPrefix = 'workspace/organization/repository/long-shared-prefix-segment/'.repeat(2)
    const firstLongId = `${sharedPrefix}session-a`
    const secondLongId = `${sharedPrefix}session-b`

    expect(clampPromptCacheKey(shortId)).toBe(shortId)

    const clampedEmoji = clampPromptCacheKey(longEmojiId)
    expect(Array.from(clampedEmoji)).toHaveLength(64)
    expect(clampedEmoji.startsWith('😀'.repeat(55))).toBe(true)
    expect(clampedEmoji.slice('😀'.repeat(55).length)).toMatch(/^_[0-9a-f]{8}$/)

    const firstClamped = clampPromptCacheKey(firstLongId)
    const secondClamped = clampPromptCacheKey(secondLongId)
    expect(Array.from(firstClamped)).toHaveLength(64)
    expect(Array.from(secondClamped)).toHaveLength(64)
    expect(firstClamped).toBe(clampPromptCacheKey(firstLongId))
    expect(firstClamped).not.toBe(secondClamped)
    expect(firstClamped).toMatch(/_[0-9a-f]{8}$/)
    expect(secondClamped).toMatch(/_[0-9a-f]{8}$/)
  })

  it('user gets orphaned and duplicate tool results stripped when history is truncated or malformed, then valid pairs remain', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_before_any_assistant',
            toolName: 'read',
            output: 'stale',
            isError: false
          }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'call_valid', toolName: 'read', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        providerMetadata: { custom: { batch: 1 } },
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_valid',
            toolName: 'read',
            output: 'ok',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'call_valid',
            toolName: 'read',
            output: 'duplicate',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'call_ghost',
            toolName: 'read',
            output: 'orphan',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'call_aborted', toolName: 'run', argumentsJson: '{}' }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Stop.' }] },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_aborted',
            toolName: 'run',
            output: 'late',
            isError: false
          }
        ]
      }
    ]

    const result = transformMessages(messages, {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude'
    })

    expect(result).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'call_valid', toolName: 'read', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        providerMetadata: { custom: { batch: 1 } },
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_valid',
            toolName: 'read',
            output: 'ok',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'call_aborted', toolName: 'run', argumentsJson: '{}' }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_aborted',
            toolName: 'run',
            output: 'No result provided.',
            isError: true
          }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Stop.' }] }
    ])
  })

  it('user gets safe empty objects when tool JSON is malformed or non-object, then valid objects still parse', () => {
    expect(safeParseJsonObject('{"path":"a.ts","nested":[1,true,null]}')).toEqual({
      path: 'a.ts',
      nested: [1, true, null]
    })
    expect(safeParseJsonObject('{')).toEqual({})
    expect(safeParseJsonObject('')).toEqual({})
    expect(safeParseJsonObject('[1,2,3]')).toEqual({})
    expect(safeParseJsonObject('"hello"')).toEqual({})
    expect(safeParseJsonObject('null')).toEqual({})
  })
})
