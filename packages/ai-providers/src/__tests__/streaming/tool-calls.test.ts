import { describe, expect, it } from 'vitest'

import { createToolCallAssembler, repairJsonString } from '../../streaming/tool-calls'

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

  it('user sees a tool-input-error when arguments fail to parse, then the raw text is preserved', () => {
    const assembler = createToolCallAssembler('The provider returned invalid tool arguments.')

    expect(assembler.completeJson('call-1', 'read', '{broken')).toEqual([
      {
        type: 'tool-input-error',
        toolCallId: 'call-1',
        toolName: 'read',
        input: '{broken',
        errorText: 'The provider returned invalid tool arguments.'
      }
    ])
  })

  it.each(['null', '42', '[]', '"text"'])(
    'user receives %s tool arguments when parsing, then they are not executable',
    (argumentsJson) => {
      const assembler = createToolCallAssembler('invalid arguments.')
      expect(assembler.completeJson('call-1', 'read', argumentsJson)).toEqual([
        {
          type: 'tool-input-error',
          toolCallId: 'call-1',
          toolName: 'read',
          input: argumentsJson,
          errorText: 'invalid arguments.'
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

  it.each(['{"path":"a.ts"', '{"path":"unterminated\\', '["a\nb"]', '"line1\nline2"'])(
    'user receives truncated or non-object JSON %s when repairing, then a tool-input-error preserves raw text',
    (raw) => {
      const assembler = createToolCallAssembler('invalid arguments.')

      expect(assembler.completeJson('call-1', 'read', raw)).toEqual([
        {
          type: 'tool-input-error',
          toolCallId: 'call-1',
          toolName: 'read',
          input: raw,
          errorText: 'invalid arguments.'
        }
      ])
    }
  )

  it('user repairs raw JSON strings when formatting whitespace exists outside strings, then outer layout stays unchanged', () => {
    const raw = '{\n  "text": "a\nb\tc\r\u0007\\p"\n}'

    expect(repairJsonString(raw)).toBe('{\n  "text": "a\\nb\\tc\\r\\u0007\\\\p"\n}')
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
