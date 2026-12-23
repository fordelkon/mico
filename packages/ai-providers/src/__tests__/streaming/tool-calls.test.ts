import { describe, expect, it } from 'vitest'

import { createToolCallAssembler } from '../../streaming/tool-calls'

describe('tool call assembler', () => {
  it('user sees one start per call when the adapter starts it twice, then no duplicate opens', () => {
    const assembler = createToolCallAssembler('invalid arguments.')

    expect(assembler.start('call-1', 'read')).toEqual([
      { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'read' }
    ])
    expect(assembler.start('call-1', 'read')).toEqual([])
  })

  it('user sees completed arguments when the call finishes, then the parsed input arrives', () => {
    const assembler = createToolCallAssembler('invalid arguments.')

    expect(assembler.completeJson('call-1', 'read', '{"path":"a.ts"}')).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'read',
        input: { path: 'a.ts' }
      }
    ])
  })

  it.each([
    '{broken',
    'null',
    '42',
    '[]',
    '"text"',
    '{"path":"a.ts"',
    '{"path":"unterminated\\',
    '["a\nb"]',
    '"line1\nline2"'
  ])(
    'user receives malformed, truncated, or non-object JSON %s when parsing, then a tool-input-error preserves raw text',
    (raw) => {
      const assembler = createToolCallAssembler('The provider returned invalid tool arguments.')

      expect(assembler.completeJson('call-1', 'read', raw)).toEqual([
        {
          type: 'tool-input-error',
          toolCallId: 'call-1',
          toolName: 'read',
          input: raw,
          errorText: 'The provider returned invalid tool arguments.'
        }
      ])
    }
  )

  it('user receives tool arguments with raw control chars when parsing, then they are repaired into valid input', () => {
    const assembler = createToolCallAssembler('invalid arguments.')
    const raw = '{\n  "content": "line1\nline2\r\n\tindented\u0000\u001bend"\n}'

    expect(assembler.completeJson('call-1', 'write', raw)).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'write',
        input: { content: 'line1\nline2\r\n\tindented\u0000\u001bend' }
      }
    ])
  })

  it('user receives tool arguments with invalid backslash escapes when parsing, then valid escapes remain intact', () => {
    const assembler = createToolCallAssembler('invalid arguments.')
    const raw =
      '{"path":"C:\\projects\\app\\src\\users","note":"say \\"hi\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u0041 \\u12"}'

    expect(assembler.completeJson('call-1', 'read', raw)).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'read',
        input: {
          path: 'C:\\projects\\app\\src\\users',
          note: 'say "hi" \\ / \b \f \n \r \t A \\u12'
        }
      }
    ])
  })

  it('user sees the protocol error chunk when a pre-parsed argument fails its shape check, then the raw value is preserved', () => {
    const assembler = createToolCallAssembler('invalid arguments.')

    expect(assembler.completeValue('call-1', 'read', { isValid: false, invalidInput: 42 })).toEqual(
      [
        {
          type: 'tool-input-error',
          toolCallId: 'call-1',
          toolName: 'read',
          input: 42,
          errorText: 'invalid arguments.'
        }
      ]
    )
    expect(
      assembler.completeValue('call-1', 'read', { isValid: true, input: { path: 'a.ts' } })
    ).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'read',
        input: { path: 'a.ts' }
      }
    ])
  })
})
