import { describe, expect, it } from 'vitest'

import { ChatMessageSchema, ChatUserMessageSchema } from '../conversation/chat.schema'
import { ChatSkillInvocationPartSchema } from './skills.schema'

const invocation = {
  type: 'data-skill-invocation',
  data: { skillId: 'project-agents:review', name: 'review', arguments: 'Review Unicode 文件 😀' }
}

describe('skill invocation persistence', () => {
  it('user submits a skill when messages round-trip, then identity and arguments remain durable', () => {
    const message = { role: 'user', parts: [invocation] }
    const accepted = ChatUserMessageSchema.parse(message)
    expect(ChatMessageSchema.parse(JSON.parse(JSON.stringify(accepted)))).toEqual(message)
  })

  it('user supplies repeated or assistant invocations when validated, then invalid attribution is rejected', () => {
    expect(
      ChatUserMessageSchema.safeParse({ role: 'user', parts: [invocation, invocation] }).success
    ).toBe(false)
    expect(ChatMessageSchema.safeParse({ role: 'assistant', parts: [invocation] }).success).toBe(
      false
    )
  })

  it('user submits a relaxed skill name when validated, then dots and underscores are accepted', () => {
    const relaxed = {
      type: 'data-skill-invocation',
      data: { skillId: 'project-agents:review.v2', name: 'review.v2', arguments: 'Review' }
    }
    expect(ChatUserMessageSchema.parse({ role: 'user', parts: [relaxed] }).parts[0]).toEqual(
      relaxed
    )
  })

  it('user submits skill arguments near 64 KiB when validated, then UTF-8 byte length is enforced', () => {
    const exactEmoji = {
      ...invocation,
      data: { ...invocation.data, arguments: '😀'.repeat(16_384) }
    }
    expect(ChatSkillInvocationPartSchema.safeParse(exactEmoji).success).toBe(true)

    const overflowEmoji = {
      ...invocation,
      data: { ...invocation.data, arguments: `${'😀'.repeat(16_384)}a` }
    }
    const result = ChatSkillInvocationPartSchema.safeParse(overflowEmoji)
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toBe('Skill arguments must not exceed 64 KiB.')
  })

  it.each([
    { ...invocation, data: { ...invocation.data, skillId: '' } },
    { ...invocation, data: { ...invocation.data, name: '../review' } },
    { ...invocation, data: { ...invocation.data, name: 'Review' } },
    { ...invocation, data: { ...invocation.data, arguments: null } },
    { ...invocation, data: { ...invocation.data, arguments: 'x'.repeat(65537) } },
    { ...invocation, data: { ...invocation.data, path: '/private' } }
  ])('user submits invalid skill data when validated, then the request is rejected', (part) => {
    expect(ChatSkillInvocationPartSchema.safeParse(part).success).toBe(false)
    expect(ChatUserMessageSchema.safeParse({ role: 'user', parts: [part] }).success).toBe(false)
  })
})
