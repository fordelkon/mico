import * as React from 'react'
import * as z from 'zod'

import { ChatCodeBlock } from '../../../markdown/chat-code-block'

type FormattedToolPayload = { language: 'json' | 'text'; text: string }
const GenericToolPayloadValueSchema = z.union([z.json(), z.undefined()])
type GenericToolPayload = z.infer<typeof GenericToolPayloadValueSchema>

const GenericToolPayloadSchema = z.union([
  z
    .string()
    .transform((text): FormattedToolPayload | null =>
      text.length > 0 ? { language: 'text', text } : null
    ),
  z.json().transform((value): FormattedToolPayload | null => {
    if (value === null) return null
    const text = JSON.stringify(value, null, 2)
    return text ? { language: 'json', text } : null
  }),
  z.undefined().transform((): FormattedToolPayload | null => null)
])

function formatGenericToolPayload(payload: GenericToolPayload): FormattedToolPayload | null {
  return GenericToolPayloadSchema.parse(payload)
}

function GenericToolTrace({
  input,
  output
}: {
  input: FormattedToolPayload | null
  output: FormattedToolPayload | null
}): React.JSX.Element {
  if (!input && !output) {
    return <div className="tool-trace__detail px-3 py-2 text-xs text-text-tertiary">No output</div>
  }

  return (
    <div className="tool-trace__detail overflow-hidden">
      {input ? (
        <div
          className="border-b border-border-hairline last:border-b-0"
          role="log"
          aria-label="Tool input"
        >
          <ChatCodeBlock
            bodyClassName="tool-trace__content overflow-auto"
            code={input.text}
            isStreaming={false}
            language={input.language}
            outputLabel="Input"
            showLineNumbers={false}
          />
        </div>
      ) : null}
      {output ? (
        <div role="log" aria-label="Tool output">
          <ChatCodeBlock
            bodyClassName="tool-trace__content overflow-auto"
            code={output.text}
            isStreaming={false}
            language={output.language}
            outputLabel="Output"
            showLineNumbers={false}
          />
        </div>
      ) : null}
    </div>
  )
}

export { formatGenericToolPayload, GenericToolPayloadValueSchema, GenericToolTrace }
